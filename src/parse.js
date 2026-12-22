/** @import { ParseOperations, ParseOptions, ReaderOptions, Reviver, StringValueTag, ViewTag } from './types.js' */
import { decode64 } from './base64.js';
import {
	COLON,
	DOLLAR,
	HASH,
	MIN_SHARED_STRING,
	TEMPORAL_TYPES,
	VIEW_TYPES,
	ZERO
} from './constants.js';
import { default_parse_operations as defaults, merge_operations } from './operations.js';
import { digits } from './utils.js';

// see stringify.js for a description of the output

const PROTO = 'Cannot parse an object with a `__proto__` property';
const REPEATED = 'Cannot parse a repeated reference when `allowReferences` is `false`';

// holds the number of a value that is still being read, such as a custom value
// whose reviver hasn't returned yet. a reference to it is a cycle with nothing
// to refer to yet, which is an error. a two-stage reviver puts its value in
// the slot before its payload is read, so it never leaves this there
const PENDING = {};

/** @returns {never} */
function invalid() {
	throw new Error('Invalid input');
}

/**
 * Revive a value serialized with `devalue.stringify`
 * @param {string} serialized
 * @param {Record<string, Reviver>} [revivers]
 * @param {ParseOptions} [options]
 */
export function parse(serialized, revivers, options) {
	return revive(JSON.parse(serialized), revivers, options, false);
}

/**
 * Revive a value that was serialized with `devalue.stringify` and has
 * already been through `JSON.parse`.
 * @param {any} parsed
 * @param {Record<string, Reviver>} [revivers]
 * @param {ParseOptions} [options]
 */
export function unflatten(parsed, revivers, options) {
	return revive(parsed, revivers, options, true);
}

/**
 * @typedef {{
 *   values: any[] | null;
 *   ops: ParseOperations;
 *   on_promise: (id: number) => PromiseEntry;
 *   build?: (v: any) => any;
 *   set_copy?: (next: boolean) => void;
 * }} StreamHooks
 */

/**
 * @typedef {{
 *   promise: any;
 *   resolve: (value: any) => void;
 *   reject: (reason: any) => void;
 *   placed: boolean;
 *   settled: boolean;
 * }} PromiseEntry
 */

/**
 * Reads a devalue stream chunk by chunk, keeping the reference table and
 * pending promises across chunks until the stream ends.
 */
export class Reader {
	/** @type {StreamHooks} */
	#stream;

	/** @type {Map<number, PromiseEntry>} */
	#promises;

	/** @type {((value: any) => void) | undefined} */
	#receive;

	/** @type {(() => void) | undefined} */
	#done;

	#strict;
	#pending = 0;
	#max_promise = 0;
	#ended = false;
	#reading = false;

	/**
	 * @param {Record<string, Reviver>} [revivers]
	 * @param {ReaderOptions} [options]
	 */
	constructor(revivers, options) {
		const strict = (options?.allowReferences ?? true) === false;
		const ops = merge_operations(defaults, options?.operations);
		/** @type {any[] | null} */
		const values = strict ? null : [];
		/** @type {Map<number, PromiseEntry>} */
		const promises = new Map();

		this.#strict = strict;
		this.#promises = promises;
		this.#receive = options?.receive;
		this.#done = options?.done;

		/** @type {StreamHooks} */
		const stream = {
			values,
			ops,
			on_promise: (id) => {
				if (strict) {
					if (promises.has(id)) throw new Error(REPEATED);
					if (id <= this.#max_promise) invalid();
					this.#max_promise = id;
				}

				let entry = promises.get(id);
				if (entry === undefined) {
					entry = { ...ops.createPromise(), placed: false, settled: false };
					promises.set(id, entry);
					this.#pending += 1;
				}
				return entry;
			}
		};

		this.#stream = stream;
		create_decoder(revivers, options, false, true, stream);
	}

	/** Whether the stream has ended. */
	get done() {
		return this.#ended;
	}

	/** Number of promises in the stream that have not yet settled. */
	get pending() {
		return this.#pending;
	}

	/**
	 * Read one chunk of the stream, either as JSON text or as an already-parsed
	 * array. Applies every root and settlement in order synchronously, calling
	 * `receive` for each root, and returns the last root read (or `undefined`
	 * if the chunk had only settlements).
	 *
	 * An invalid chunk throws and ends the stream. If `receive` throws, the rest
	 * of the chunk is still applied and the stream stays open, and then the first
	 * such error is thrown.
	 * @param {string | unknown[]} chunk
	 * @returns {unknown}
	 */
	read(chunk) {
		if (this.#ended) throw new Error('Stream has ended');

		// a nested read would number values in the wrong order
		if (this.#reading) throw new Error('Cannot read a chunk while another is being read');

		const from_text = typeof chunk === 'string';
		/** @type {any} */
		let root;

		/** @type {{ error: unknown } | null} */
		let failure = null;

		this.#reading = true;

		try {
			const data = from_text ? JSON.parse(chunk) : chunk;
			if (!Array.isArray(data) || data.length === 0) invalid();

			const start = data[0];
			if (!Number.isInteger(start) || start < 0) invalid();
			const expected = this.#stream.values === null ? 0 : this.#stream.values.length;
			if (start !== expected) invalid();

			const has_end = data.length % 2 === 0;
			const end_marker = has_end ? data[data.length - 1] : null;
			if (has_end && end_marker !== '$.' && end_marker !== '$!') invalid();

			const limit = has_end ? data.length - 1 : data.length;
			const set_copy = /** @type {(next: boolean) => void} */ (this.#stream.set_copy);
			const build = /** @type {(v: any) => any} */ (this.#stream.build);
			const ops = this.#stream.ops;
			set_copy(!from_text);

			for (let i = 1; i < limit; i += 2) {
				if (this.#ended) break;

				const id = data[i];
				if (!Number.isInteger(id)) invalid();

				if (id === 0) {
					root = build(data[i + 1]);

					try {
						this.#receive?.(root);
					} catch (error) {
						failure ??= { error };
					}
				} else if (id < 0) {
					const pid = -id;
					const entry = this.#promises.get(pid);
					if (entry === undefined || entry.settled) invalid();

					const raw = data[i + 1];
					const reason = raw === '$E' ? ops.createError('Promise rejected') : build(raw);

					entry.settled = true;
					this.#pending -= 1;
					if (this.#strict) this.#promises.delete(pid);
					entry.reject(reason);
				} else {
					const entry = this.#promises.get(id);
					if (entry === undefined || entry.settled) invalid();

					const value = build(data[i + 1]);
					if (
						((typeof value === 'object' && value !== null) || typeof value === 'function') &&
						ops.isThenable(value)
					) {
						invalid();
					}

					entry.settled = true;
					this.#pending -= 1;
					if (this.#strict) this.#promises.delete(id);
					entry.resolve(value);
				}
			}

			if (!this.#ended && has_end) {
				if (end_marker === '$.') {
					if (this.#pending > 0) invalid();
					this.#finish(false);
				} else {
					this.#finish(true);
				}
			}
		} catch (error) {
			this.#finish(true);
			throw error;
		} finally {
			this.#reading = false;
		}

		if (failure !== null) throw failure.error;

		return root;
	}

	/**
	 * End the stream locally, rejecting any promises still pending and freeing
	 * internal tables. Safe to call more than once.
	 * @param {unknown} [reason]
	 */
	end(reason) {
		this.#finish(true, reason);
	}

	/**
	 * @param {boolean} abort
	 * @param {unknown} [reason]
	 */
	#finish(abort, reason) {
		if (this.#ended) return;
		this.#ended = true;

		if (abort) {
			const err = reason !== undefined ? reason : this.#stream.ops.createError('Stream aborted');
			for (const entry of this.#promises.values()) {
				if (!entry.settled) {
					entry.settled = true;
					entry.reject(err);
				}
			}
		}

		this.#pending = 0;
		if (this.#stream.values !== null) this.#stream.values.length = 0;
		this.#promises.clear();

		const done = this.#done;
		this.#receive = undefined;
		this.#done = undefined;
		done?.();
	}
}

/**
 * @param {any} payload
 * @param {Record<string, Reviver> | undefined} revivers
 * @param {ParseOptions | undefined} options
 * @param {boolean} copy whether to copy containers. If `false`, `revive` may modify `payload` or any of its children
 */
function revive(payload, revivers, options, copy) {
	// a value with promises in it is ["$A", root, 2, result, 1, result, ...],
	// where each result follows the number of the promise it belongs to
	const sections = Array.isArray(payload) && payload[0] === '$A' ? payload : null;
	if (sections !== null && sections.length % 2 !== 0) invalid();

	return create_decoder(revivers, options, copy, sections !== null, null, payload, sections);
}

/**
 * @param {Record<string, Reviver> | undefined} revivers
 * @param {ParseOptions | undefined} options
 * @param {boolean} initial_copy
 * @param {boolean} allow_promises
 * @param {StreamHooks | null} stream
 * @param {any} [payload]
 * @param {any[] | null} [sections]
 */
function create_decoder(
	revivers,
	options,
	initial_copy,
	allow_promises,
	stream,
	payload,
	sections = null
) {
	const strict = (options?.allowReferences ?? true) === false;
	let copy = initial_copy;

	/** @type {ParseOperations} */
	const ops = stream !== null ? stream.ops : merge_operations(defaults, options?.operations);

	/*
	 * if the operations for plain arrays and objects are the defaults, revive
	 * them in place (or a copy of them, if `copy`) instead of rebuilding them
	 */
	const in_place =
		ops.createArray === defaults.createArray &&
		ops.createObject === defaults.createObject &&
		ops.set === defaults.set &&
		ops.fromPrimitive === defaults.fromPrimitive;

	// every value given a number so far, so `values[3]` is what "$R3" means:
	// the fourth value that was given a number. Which values get one is
	// described at the top of stringify.js. They are counted across the whole
	// output, so what a promise resolved to can refer to a value in the main
	// root, or in a result that comes before it. null when `allowReferences` is
	// `false`, since nothing can then be referred to
	/** @type {any[] | null} */
	const values = stream !== null ? stream.values : strict ? null : [];

	// one entry for each promise, by its number in "$P3". `placed` is whether
	// the promise has been put into the value, and `settled` whether it has
	// been resolved with its result. one that never settles is an error, since
	// whoever awaits it would wait forever. created when the first one is met
	let promises = /** @type {Map<number, PromiseEntry> | null} */ (null);

	// `for in` is faster than `Object.keys`, but it also visits enumerable keys
	// that someone added to Object.prototype, so it is only used if there are none.
	// Object.prototype pollution is the only way this could happen, as all
	// objects we walk are either created by JSON.parse or our own object creation
	// hooks.
	let own_keys = false;
	for (const _ in Object.prototype) {
		own_keys = true;
		break;
	}

	/**
	 * @template T
	 * @param {T} value
	 */
	function register(value) {
		if (values !== null) values.push(value);
		return value;
	}

	/** @param {string} s a string as the user wrote it */
	function user_string(s) {
		const value = ops.fromPrimitive(s);

		if (values !== null && s.length >= MIN_SHARED_STRING) values.push(value);

		return value;
	}

	/**
	 * @param {string} s
	 * @returns {any}
	 */
	function reference(s) {
		if (values === null) throw new Error(REPEATED);

		const n = digits(s, 2, s.length);
		if (n === -1 || n >= values.length) invalid();

		const value = values[n];
		if (value === PENDING) throw new Error('Invalid circular reference');

		return value;
	}

	/** @param {number} id */
	function promise_entry(id) {
		promises ??= new Map();
		let entry = promises.get(id);

		if (entry === undefined) {
			entry = { ...ops.createPromise(), placed: false, settled: false };
			promises.set(id, entry);
		}

		return entry;
	}

	/**
	 * `"$P3"`, the promise numbered 3
	 * @param {string} s
	 */
	function promise(s) {
		const id = digits(s, 2, s.length);
		if (!allow_promises || id < 1) invalid();

		const entry = stream !== null ? stream.on_promise(id) : promise_entry(id);

		// the same promise in two places is the same value in two places
		if (entry.placed && strict) throw new Error(REPEATED);
		entry.placed = true;

		return entry.promise;
	}

	/**
	 * `"$u"` and the like, which are two characters and no more
	 * @param {string} s
	 * @param {any} value
	 */
	function constant(s, value) {
		if (s.length !== 2) invalid();
		return ops.fromPrimitive(value);
	}

	/**
	 * @param {string} s
	 * @returns {any}
	 */
	function string(s) {
		if (s.charCodeAt(0) !== DOLLAR) return user_string(s);

		switch (s.charCodeAt(1)) {
			// $
			case DOLLAR:
				return user_string(s.slice(1));

			// u N I i z
			case 117:
				return constant(s, undefined);
			case 78:
				return constant(s, NaN);
			case 73:
				return constant(s, Infinity);
			case 105:
				return constant(s, -Infinity);
			case 122:
				return constant(s, -0);

			// n
			case 110:
				return ops.fromPrimitive(BigInt(s.slice(2)));

			// R
			case 82:
				return reference(s);

			// P
			case 80:
				return promise(s);

			// D
			case 68: {
				// the time in milliseconds, or nothing for an invalid date
				const negative = s.charCodeAt(2) === 45;
				const n = digits(s, negative ? 3 : 2, s.length);
				const time = n === -1 ? NaN : negative ? -n : n;
				return register(ops.fromTime(time));
			}

			// B
			case 66:
				return register(ops.fromArrayBuffer(decode64(s.slice(2))));

			// U
			case 85:
				return register(ops.fromStringValue('URL', s.slice(2)));

			// Q
			case 81:
				return register(ops.fromStringValue('URLSearchParams', s.slice(2)));

			// T
			case 84: {
				const tag = TEMPORAL_TYPES[s.charCodeAt(2) - ZERO];
				if (tag === undefined) invalid();
				return register(ops.fromStringValue(/** @type {StringValueTag} */ (tag), s.slice(3)));
			}
		}

		invalid();
	}

	/**
	 * @param {any} v
	 * @returns {any}
	 */
	function build(v) {
		if (typeof v === 'string') return string(v);
		if (v === null || typeof v !== 'object') return ops.fromPrimitive(v);
		return Array.isArray(v) ? array(v) : object(v);
	}

	/**
	 * @param {any[]} v
	 * @returns {any}
	 */
	function array(v) {
		const first = v[0];

		if (typeof first === 'string' && first.charCodeAt(0) === DOLLAR) {
			if (first.charCodeAt(1) === COLON) return custom(v, first.slice(2));
			if (first.charCodeAt(1) === HASH) return builtin(v, first.slice(2));
		}

		if (in_place) {
			if (copy) v = v.slice();
			if (values !== null) values.push(v);

			// this is `field` written out for arrays: calling `field` for every
			// element is measurably slower, by up to a third on Bun
			for (let i = 0; i < v.length; i += 1) {
				const child = v[i];

				if (typeof child === 'string') {
					if (child.charCodeAt(0) === DOLLAR) {
						v[i] = string(child);
					} else if (values !== null && child.length >= MIN_SHARED_STRING) {
						values.push(child);
					}
				} else if (child !== null && typeof child === 'object') {
					const revived = Array.isArray(child) ? array(child) : object(child);
					if (revived !== child) v[i] = revived;
				}
			}

			return v;
		}

		const out = register(ops.createArray(v.length));

		for (let i = 0; i < v.length; i += 1) ops.set(out, i, build(v[i]));

		return out;
	}

	/**
	 * @param {Record<string, any>} v
	 * @returns {any}
	 */
	function object(v) {
		if (in_place) {
			// own enumerable properties only, whatever the prototype was
			if (copy) v = { ...v };
			if (values !== null) values.push(v);

			if (own_keys) {
				const names = Object.keys(v);
				for (let i = 0; i < names.length; i += 1) field(v, names[i]);
			} else {
				for (const key in v) field(v, key);
			}

			return v;
		}

		return properties(register(ops.createObject()), v);
	}

	/**
	 * Sets the properties of an object that is built through the operations
	 * @param {any} out
	 * @param {Record<string, any>} v
	 */
	function properties(out, v) {
		for (const key of Object.keys(v)) {
			if (key === '__proto__') throw new Error(PROTO);
			ops.set(out, key, build(v[key]));
		}

		return out;
	}

	/**
	 * Revives one property of an object, in place
	 * @param {Record<string, any>} v
	 * @param {string} key
	 */
	function field(v, key) {
		if (key === '__proto__') throw new Error(PROTO);

		const child = v[key];

		if (typeof child === 'string') {
			if (child.charCodeAt(0) === DOLLAR) {
				v[key] = string(child);
			} else if (values !== null && child.length >= MIN_SHARED_STRING) {
				values.push(child);
			}
		} else if (child !== null && typeof child === 'object') {
			const revived = Array.isArray(child) ? array(child) : object(child);
			if (revived !== child) v[key] = revived;
		}
	}

	/**
	 * `["$#Name", ...]`, a built-in type
	 * @param {any[]} v
	 * @param {string} name
	 */
	function builtin(v, name) {
		switch (name) {
			case 'Map': {
				// [key, value, key, value, ...]
				const entries = v[1];
				if (v.length !== 2 || !Array.isArray(entries) || entries.length % 2 !== 0) invalid();

				const map = register(ops.createMap());

				for (let i = 0; i < entries.length; i += 2) {
					ops.addEntry(map, build(entries[i]), build(entries[i + 1]));
				}

				return map;
			}

			case 'Set': {
				const members = v[1];
				if (v.length !== 2 || !Array.isArray(members)) invalid();

				const set = register(ops.createSet());

				for (let i = 0; i < members.length; i += 1) ops.addValue(set, build(members[i]));

				return set;
			}

			case 'Object': {
				if (v.length !== 2) invalid();

				// the box is numbered before the primitive inside it
				const n = values === null ? -1 : values.push(PENDING) - 1;
				const boxed = ops.box(build(v[1]));
				if (values !== null) values[n] = boxed;

				return boxed;
			}

			case 'null': {
				const raw = v[1];

				if (v.length !== 2 || raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
					invalid();
				}

				return properties(register(ops.createNullPrototypeObject()), raw);
			}
		}

		if (VIEW_TYPES.has(name)) {
			// the buffer, or [buffer, byteOffset, length] for a view of part of it
			const raw = v[1];
			const part = Array.isArray(raw);

			// `fromViewInfo` checks that the buffer really is one, since anything
			// else could make the constructor allocate a buffer of its own
			if (v.length !== 2 || (part && raw.length !== 3)) invalid();

			// the view takes a number, and the buffer is numbered after it, when it
			// is built
			const n = values === null ? -1 : values.push(PENDING) - 1;

			const view = ops.fromViewInfo(
				/** @type {ViewTag} */ (name),
				build(part ? raw[0] : raw),
				part ? raw[1] : undefined,
				part ? raw[2] : undefined
			);

			if (values !== null) values[n] = view;

			return view;
		}

		invalid();
	}

	/**
	 * `["$:Name", ...]`, a custom type
	 * @param {any[]} v
	 * @param {string} name
	 */
	function custom(v, name) {
		if (revivers && Object.hasOwn(revivers, name)) {
			if (v.length !== 2) invalid();

			const reviver = revivers[name];

			// `{ create, fill }`: the value exists before its payload is read, so
			// the payload can refer to it
			if (typeof reviver !== 'function') {
				const value = register(reviver.create());
				reviver.fill(value, build(v[1]));
				return value;
			}

			if (values === null) return reviver(build(v[1]));

			const n = values.push(PENDING) - 1;
			const value = reviver(build(v[1]));
			values[n] = value;

			return value;
		}

		throw new Error(`Unknown type ${name}`);
	}

	if (stream !== null) {
		stream.build = build;
		stream.set_copy = (next) => {
			copy = next;
		};
		return;
	}

	if (sections === null) return build(payload);

	const result = build(sections[1]);

	for (let i = 2; i < sections.length; i += 2) {
		const id = sections[i];

		// promises are numbered from 1, so no result can be for promise 0, or
		// be named by something that isn't a number
		if (!Number.isInteger(id) || id < 1) invalid();

		const value = build(sections[i + 1]);
		const entry = promise_entry(id);

		// a promise never resolves to a promise, or anything else with a `then`
		// method: resolving it with one waits for that one instead. so one
		// resolved with itself would reject with nobody watching, and two
		// resolved with each other would never settle, however they were
		// written, bare or through a box or a reviver that makes promises
		if (
			((typeof value === 'object' && value !== null) || typeof value === 'function') &&
			ops.isThenable(value)
		) {
			invalid();
		}

		if (!entry.settled) {
			entry.settled = true;
			entry.resolve(value);
		}
	}

	// a promise with nothing to resolve it would never settle
	if (promises !== null) for (const entry of promises.values()) if (!entry.settled) invalid();

	return result;
}
