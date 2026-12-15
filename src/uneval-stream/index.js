/**
 * @import { SessionFlushResult, SessionOptions, UnevalReplacer, UnevalStreamOptions, UnevalStreamResult } from '../types.js';
 * @import { Replacement } from '../utils.js';
 */
import { js, JavaScriptSource } from '../javascript-source.js';
import { analyze } from '../uneval.js';
import { call_replacer, get_type, stringify_string } from '../utils.js';

const RESERVED = ['s', 'n'];
const FAILED = 's.f()';
// Stands in for an outcome that is sent as FAILED rather than serialized
const FAILURE = Symbol();
const DONE = Object.freeze({ done: /** @type {true} */ (true), value: undefined });
const identifier = /^[_$a-zA-Z][_$a-zA-Z0-9]*$/;
const then = Promise.prototype.then;
const noop = () => {};
// Bounds the length of a path's property/bracket text (at most 3 UTF-8 bytes per unit),
// independently of numeric slot width.
const MAX_PATH_LENGTH = 128;

/**
 * Turn a value containing promises into a statement (`head`) that recreates it with
 * pending promises, and a stream of statements (`tail`) that settle them as they
 * settle on the server. Each one pushes a message onto the queue at `scope`, which
 * `install` from `devalue/uneval-stream/client` handles.
 * @param {any} value
 * @param {UnevalReplacer} [replacer]
 * @param {UnevalStreamOptions} [options]
 * @returns {UnevalStreamResult}
 */
export function unevalStream(value, replacer, options = {}) {
	if (options.signal?.aborted) throw options.signal.reason;
	const session = new Session({
		id: options.id,
		scope: options.scope,
		replacer,
		transformError: options.transformError
	});
	const head = start(session, value, options.signal);
	return { head, tail: new Tail(session), id: session.id };
}

/**
 * Emits the head for `unevalStream`. Assigned inside `Session` so it can reach private state.
 * @type {(session: Session, value: any, signal: AbortSignal | undefined) => string}
 */
let start;

/**
 * Emits `unevalStream`'s next tail block. Assigned inside `Session` so it can reach private state.
 * @type {(session: Session) => Promise<IteratorResult<string, undefined>>}
 */
let step;

/**
 * Ends `unevalStream`'s tail early. Assigned inside `Session` so it can reach private state.
 * @type {(session: Session) => void}
 */
let stop;

/**
 * Serializes any number of values, in order, against everything it has already sent to the
 * client, so later values can refer to objects and promises from earlier ones. Promises
 * become pending promises on the client, and `flush` settles the ones that have settled.
 * Nothing is sent unless you ask for it, so you decide what goes in each payload.
 *
 * Persistent request state is owned here, never by the input-bearing setup scope.
 */
export class Session {
	static {
		start = (session, value, signal) => session.#start(value, signal);
		step = (session) => session.#step();
		stop = (session) => session.#finish();
	}

	/** @param {SessionOptions} [options] */
	constructor(options = {}) {
		this.#replacer = options.replacer;
		this.#transform_error = options.transformError;
		this.#scope = options.scope ?? 'globalThis.__d';
		this.#id = options.id ?? random_id();
		this.#key = stringify_string(this.#id);
		this.#on_abort = this.#abort_stream.bind(this);
	}

	/** @type {UnevalReplacer | undefined} */
	#replacer;
	/** @type {SessionOptions['transformError']} */
	#transform_error;
	/** @type {AbortSignal | undefined} */
	#signal;
	/**
	 * The trusted expression holding the client queue
	 * @type {string}
	 */
	#scope;
	/** @type {string} */
	#id;
	/**
	 * The session key, as a string literal
	 * @type {string}
	 */
	#key;
	/** @type {() => void} */
	#on_abort;

	/** The session key, which the client's `receive` and `done` are called with */
	get id() {
		return this.#id;
	}

	/** The number of promises sent to the client that a `flush` hasn't settled yet */
	get pending() {
		return this.#pending;
	}

	/**
	 * Returns a statement that recreates `value` on the client and passes it to `install`'s
	 * `receive`. It can refer to anything this session has already sent. Promises inside it
	 * become pending promises on the client, which later flushes settle. Throws if `value`
	 * can't be serialized, in which case nothing about it is recorded.
	 * @param {any} value
	 * @returns {string}
	 */
	uneval(value) {
		if (this.#done) throw new Error('devalue: the session has ended');
		return this.#message(`(s,n)=>n(${this.#emit_value(value, false)})`);
	}

	/**
	 * Returns a statement that settles every promise that has settled since the last flush
	 * (or `''` if none have). Settled values are serialized like `uneval`, so promises inside
	 * them become pending too. The errors that kept resolved values from serializing are
	 * returned in `errors`; those promises reject on the client, as `transformError` decides.
	 * @returns {SessionFlushResult}
	 */
	flush() {
		/** @type {SessionFlushResult['errors']} */
		const errors = [];
		const statements = this.#drain(errors);
		const code = statements.length > 0 ? this.#message(`(s)=>{${statements.join(';')}}`) : '';
		return { code, errors };
	}

	/**
	 * Resolves once there's something to flush (immediately, if there already is), or once the
	 * session has ended. Doesn't flush anything itself, so it's safe to race or abandon.
	 * @returns {Promise<void>}
	 */
	changed() {
		if (this.#done || this.#queue.length > 0) return Promise.resolve();
		this.#change ??= deferred();
		return this.#change.promise;
	}

	/**
	 * Returns the session's final statement, which rejects every promise still pending on the
	 * client and tells the client the stream is over, so `install`'s `done` is called. Settlements
	 * that haven't been flushed are dropped, so call `flush` first to send them.
	 * @returns {string}
	 */
	end() {
		if (this.#done) throw new Error('devalue: the session has ended');
		const code = this.#message(`(s)=>{${this.#pending > 0 ? 's.a();' : ''}return 1}`);
		this.#finish();
		return code;
	}

	/**
	 * A statement that pushes a message onto the client queue, creating the queue if this
	 * might be the first payload on the page
	 * @param {string} fn
	 * @param {boolean} [create]
	 */
	#message(fn, create = true) {
		return `${create ? `(${this.#scope}??=[])` : this.#scope}.push([${this.#key},${fn}]);`;
	}

	/**
	 * @param {any} value
	 * @param {AbortSignal | undefined} signal
	 * @returns {string}
	 */
	#start(value, signal) {
		this.#signal = signal;
		this.#signal?.addEventListener('abort', this.#on_abort);

		let head;
		try {
			head = this.#emit_value(value, true);
		} catch (error) {
			this.#finish();
			throw error;
		}

		// Aborted mid-emission: the head is dead on arrival, so fail like a pre-aborted signal
		if (this.#abort) throw this.#abort.reason;

		/**
		 * Every payload pushes one `[id, fn]` message onto the queue at `scope`: an array
		 * until `install` (from `devalue/uneval-stream/client`) replaces it with an object
		 * whose `push` handles messages as they arrive. The head may be the first payload
		 * on the page, so it creates the queue if missing. `fn` is called as `fn(s, n)`:
		 * - `s` is this stream's state, created by the client for the first message of an `id`:
		 *   - `s.o` holds slots for objects and primitives that later tail blocks reference
		 *   - `s.p` holds the `[resolve, reject]` pair for each pending promise
		 *   - `s.d(i)` creates pending promise `i`, saving its resolvers in `s.p`
		 *   - `s.r(i, k, v)` settles promise `i` with `v`, resolving when `k` is 0 and
		 *     rejecting when `k` is 1, then drops its resolvers
		 *   - `s.f()` creates the generic error for a failed settlement
		 *   - `s.a()` rejects every promise still pending, after an abort
		 * - `n` passes the revived value to `install`'s `receive`; only the head calls it
		 * A message that returns 1 is the stream's last.
		 */
		const done = this.#pending === 0;
		if (done) this.#finish();
		return `(${this.#scope}??=[]).push([${this.#key},(s,n)=>${done ? `(n(${head}),1)` : `n(${head})`}]);`;
	}

	/**
	 * Replacer results retained until termination, so each object is seen once
	 * @type {Map<object, Replacement | null>}
	 */
	#replacer_cache = new Map();

	/**
	 * Where each object that already exists on the client lives
	 * @type {Map<object, Location>}
	 */
	#known = new Map();

	/**
	 * Slots for long strings and bigints. We can vastly reduce the wire size of payloads
	 * containing repeated strings or bigints (whose textual length is essentially unbounded) by saving them
	 * in a slot, which lets us reuse them with very short syntax.
	 * @type {Map<string | bigint, number>}
	 */
	#primitives = new Map();

	/**
	 * Promise settlements not yet emitted in a tail block
	 * @type {Array<{ index: number, ok: boolean, value: unknown }>}
	 */
	#queue = [];

	/**
	 * The promises sent to the client that haven't been settled in a block yet, so that `flush`
	 * can say which one failed to serialize
	 * @type {Map<number, Promise<unknown>>}
	 */
	#promises = new Map();

	#next_slot = 0;
	#next_promise = 0;
	/** The number of pending promises that have been sent to the client but not yet resolved */
	#pending = 0;
	#done = false;

	/**
	 * Clearing `current` when the stream ends prevents our pending promises from retaining no-longer-relevant state.
	 * Without this indirection, the callbacks passed to `then`/`enqueue` could strongly-reference our cache data or
	 * other unrelated stuff, which then can't be garbage-collected until the promise resolves. By passing them a pointer,
	 * we enable ourselves to null out that pointer when the stream is aborted or otherwise ends, which allows GC to occur
	 * even if there are latent promises.
	 * @type {{ current: Session | null }}
	 */
	#delivery = { current: this };

	/**
	 * Resolves the promise returned by `changed`, once a settlement is queued or the session finishes
	 * @type {ReturnType<typeof deferred> | null}
	 */
	#change = null;

	/**
	 * Set by an abort and cleared once the final block that rejects the remaining
	 * client promises has been emitted
	 * @type {{ reason: unknown } | null}
	 */
	#abort = null;

	/**
	 * @param {any} value
	 * @param {boolean} head
	 */
	#emit_value(value, head) {
		const known = this.#known;
		const replacer_cache = this.#replacer_cache;
		const primitives = this.#primitives;
		const replacer = this.#replacer;
		const slot_start = this.#next_slot;
		const promise_start = this.#next_promise;

		// A failed head ends the session, so only tails need to stage their locations.
		/** @type {Map<object, Location>} */
		const locations = head ? known : new Map();
		/** @type {Map<object, number>} */
		const retained = new Map();
		/** @type {Map<object, number>} */
		const fresh = new Map();

		/** @type {Map<string | bigint, number>} */
		const staged_primitives = new Map();
		/** @type {Array<{ slot: number, literal: string }>} */
		const primitive_assignments = [];

		try {
			const analysis = analyze(value, {
				known: head ? undefined : (thing) => known.get(thing),
				enter: (thing, parent, key) => {
					if (parent !== undefined && key !== undefined) {
						const up = /** @type {Location} */ (locations.get(parent));
						const length = up.length + segment_length(key);
						if (length <= MAX_PATH_LENGTH) {
							locations.set(thing, { up, key, length });
							return;
						}
					}
					const slot = this.#next_slot++;
					locations.set(thing, { up: null, key: slot, length: 0 });
					// The root is assigned around the whole expression instead.
					if (thing !== value) retained.set(thing, slot);
				},
				replace: (thing) => {
					if (replacer) {
						let source = replacer_cache.get(thing);
						if (source === undefined) {
							source = call_replacer(thing, replacer);
							if (!this.#done) replacer_cache.set(thing, source);
						}
						if (source) return source;
					}
					if (get_type(thing) !== 'Promise' || !is_promise(thing)) return null;
					const index = this.#next_promise++;
					fresh.set(thing, index);
					return JavaScriptSource.from(js`s.d(${index})`);
				},
				reserved: RESERVED
			});

			// a head without promises needs no slots, so it renders like `uneval`
			if (head && fresh.size === 0) return analysis.render();

			let code = analysis.render({
				reference: expression,
				retain: (thing) => {
					const slot = retained.get(thing);
					return slot === undefined ? undefined : `s.o[${slot}]`;
				},
				primitive: (thing, literal) => {
					let slot = primitives.get(thing) ?? staged_primitives.get(thing);
					if (slot === undefined) {
						slot = this.#next_slot++;
						staged_primitives.set(thing, slot);
						primitive_assignments.push({ slot, literal });
					}
					return `s.o[${slot}]`;
				}
			});

			const root = locations.get(value);
			if (root !== undefined) code = `(s.o[${root.key}]=${code})`;
			if (primitive_assignments.length) {
				const initializers = primitive_assignments.map(
					({ slot, literal }) => `s.o[${slot}]=${literal}`
				);
				code = `(${initializers.join(',')},${code})`;
			}
			// Trusted callbacks can cancel synchronously during emission. Never publish
			// request state or attach new delivery after terminal cleanup.
			if (!this.#done) {
				for (const [thing, slot] of staged_primitives) primitives.set(thing, slot);
				if (!head) for (const [thing, location] of locations) known.set(thing, location);
				for (const [promise, index] of fresh) {
					this.#pending += 1;
					this.#promises.set(index, /** @type {Promise<unknown>} */ (promise));
					Session.#subscribe(promise, index, this.#delivery);
				}
			}

			return code;
		} catch (error) {
			this.#next_slot = slot_start;
			this.#next_promise = promise_start;
			throw error;
		}
	}

	/**
	 * @param {number} index
	 * @param {boolean} ok
	 * @param {unknown} value
	 */
	#enqueue(index, ok, value) {
		if (this.#done) return;
		this.#queue.push({ index, ok, value });
		this.#notify();
	}

	#notify() {
		const change = this.#change;
		this.#change = null;
		change?.resolve();
	}

	/**
	 * Turns the queued settlements into statements
	 * @param {SessionFlushResult['errors']} [errors] Receives the errors that kept resolved values from serializing
	 * @returns {string[]}
	 */
	#drain(errors) {
		const statements = [];
		// Synchronously transformed failures are queued behind and join these statements.
		const queue = this.#queue;
		for (let i = 0; i < queue.length; i += 1) {
			const { index, ok, value } = queue[i];
			const statement = this.#settle(index, ok, value, errors);
			if (statement === null) continue;
			this.#pending -= 1;
			this.#promises.delete(index);
			statements.push(statement);
		}
		queue.length = 0;
		return statements;
	}

	/**
	 * @param {number} index
	 * @param {boolean} ok
	 * @param {unknown} value
	 * @param {SessionFlushResult['errors']} [errors]
	 */
	#settle(index, ok, value, errors) {
		if (value === FAILURE) return `s.r(${index},1,${FAILED})`;
		try {
			return `s.r(${index},${ok ? 0 : 1},${this.#emit_value(value, false)})`;
		} catch (error) {
			// A transformed error that can't be serialized is not transformed again.
			if (!ok) return `s.r(${index},1,${FAILED})`;
			errors?.push({ promise: /** @type {Promise<unknown>} */ (this.#promises.get(index)), error });
			this.#fail(index, error);
			return null;
		}
	}

	/**
	 * Queues the rejection of promise `index` with `error` (its rejection reason, or the
	 * error that kept its value from serializing) passed through `transformError`.
	 * Without one, when it fails, or when it opts out like a replacer (`undefined`,
	 * `null` or `false`), the client receives FAILED.
	 * @param {number} index
	 * @param {unknown} error
	 */
	#fail(index, error) {
		let result;
		try {
			result = this.#transform_error?.(error);
		} catch {
			return this.#enqueue(index, false, FAILURE);
		}

		if (result instanceof Promise) {
			// As in #subscribe, the reaction only holds the detachable delivery cell.
			const delivery = this.#delivery;
			then.call(
				result,
				(value) => Session.#deliver(delivery, index, false, or_failure(value)),
				() => Session.#deliver(delivery, index, false, FAILURE)
			);
		} else {
			this.#enqueue(index, false, or_failure(result));
		}
	}

	#finish() {
		if (this.#done) return;
		this.#done = true;
		this.#delivery.current = null;
		this.#signal?.removeEventListener('abort', this.#on_abort);
		this.#known.clear();
		this.#replacer_cache.clear();
		this.#primitives.clear();
		this.#queue.length = 0;
		this.#promises.clear();
		this.#replacer = undefined;
		this.#transform_error = undefined;
		this.#signal = undefined;
		this.#on_abort = noop;
		this.#notify();
	}

	#abort_stream() {
		if (this.#done) return;
		this.#abort = { reason: this.#signal?.reason };
		this.#finish();
	}

	/** @returns {Promise<IteratorResult<string, undefined>>} */
	async #step() {
		for (;;) {
			while (!this.#done && this.#queue.length === 0) {
				await this.changed();
			}

			if (this.#done && !this.#abort) return DONE;

			const statements = this.#drain();

			// Checked after settling, since a replacer can abort while this block is emitted.
			// Rejects everything still pending on the client, including any promises this
			// block itself created after the abort.
			const aborted = this.#abort !== null;
			if (aborted) {
				this.#abort = null;
				statements.push('s.a()');
			} else if (statements.length === 0) {
				// Every outcome is waiting on an asynchronous transformError
				continue;
			}

			const complete = aborted || this.#pending === 0;
			if (complete) statements.push('return 1');

			// The head has created the queue (or `install` has replaced it) by now
			const value = this.#message(`(s)=>{${statements.join(';')}}`, false);
			if (complete) this.#finish();
			return { done: false, value };
		}
	}

	/**
	 * Native reactions own only this detachable cell and the numeric index.
	 * @param {object} promise
	 * @param {number} index
	 * @param {{ current: Session | null }} delivery
	 */
	static #subscribe(promise, index, delivery) {
		then.call(
			promise,
			(value) => Session.#deliver(delivery, index, true, value),
			(error) => {
				const session = delivery.current;
				if (session) session.#fail(index, error);
			}
		);
	}

	/**
	 * @param {{ current: Session | null }} delivery
	 * @param {number} index
	 * @param {boolean} ok
	 * @param {unknown} value
	 */
	static #deliver(delivery, index, ok, value) {
		const session = delivery.current;
		if (session) session.#enqueue(index, ok, value);
	}
}

/** The `tail` of `unevalStream` */
class Tail {
	/** @param {Session} session */
	constructor(session) {
		this.#session = session;
	}

	/** @type {Session} */
	#session;

	/**
	 * In order to fulfill the AsyncIterableIterator contract (and avoid accidentally sending results out of order),
	 * we use a chain of promises to force subsequent calls to `next` to resolve in the original call order.
	 */
	#chain = Promise.resolve();

	/** @returns {Promise<IteratorResult<string, undefined>>} */
	next() {
		const result = this.#chain.then(() => step(this.#session));
		this.#chain = result.then(noop, noop);
		return result;
	}

	/** @returns {Promise<IteratorResult<string, undefined>>} */
	return() {
		stop(this.#session);
		return Promise.resolve(DONE);
	}

	[Symbol.asyncIterator]() {
		return this;
	}
}

function deferred() {
	/** @type {() => void} */
	let resolve = noop;
	/** @type {Promise<void>} */
	const promise = new Promise((fulfil) => (resolve = fulfil));
	return { promise, resolve };
}

/**
 * `transformError` opts out with the same values as a replacer
 * @param {unknown} value
 */
function or_failure(value) {
	return value === undefined || value === null || value === false ? FAILURE : value;
}

/** @param {object} thing */
function is_promise(thing) {
	try {
		then.call(thing, noop, noop);
		return true;
	} catch {
		return false;
	}
}

/**
 * A slot (`up` is null and `key` is its index) or a property `key` of another location.
 * `length` is the length of the path text from the nearest slot.
 * @typedef {{ up: Location | null, key: string | number, length: number }} Location
 */

/**
 * @param {Location} location
 * @returns {string}
 */
function expression(location) {
	const segments = [];
	while (location.up !== null) {
		const key = location.key;
		segments.push(typeof key === 'number' ? `[${key}]` : prop(key));
		location = location.up;
	}
	return `s.o[${location.key}]${segments.reverse().join('')}`;
}

/**
 * Length of the path segment for `key`, or Infinity past the cap
 * @param {string | number} key
 */
function segment_length(key) {
	if (typeof key === 'number') return String(key).length + 2;
	if (key.length > MAX_PATH_LENGTH) return Infinity;
	return identifier.test(key) ? key.length + 1 : prop(key).length;
}

/** @param {string} key */
function prop(key) {
	return identifier.test(key) ? `.${key}` : `[${stringify_string(key)}]`;
}

function random_id() {
	return Math.random().toString(36).slice(2, 10);
}
