/** @import { StreamOptions, StreamResult, StringifyOptions, WriterError, WriterFlushResult, WriterOptions } from './types.js' */
import {
	DevalueError,
	MAP_KEY,
	digits,
	escape_json,
	format_path,
	stringify_string
} from './utils.js';
import { DOLLAR, MIN_SHARED_STRING, TEMPORAL_TYPES, VIEW_TYPES } from './constants.js';
import { encode64 } from './base64.js';
import { default_stringify_operations as defaults, merge_operations } from './operations.js';

// The output is JSON. Plain data is written as itself, so a value with
// nothing special in it is its own output. Everything else starts with `$`:
//   "$$..."            a string that starts with `$`
//   "$u" "$N" "$I" "$i" "$z"   undefined, NaN, Infinity, -Infinity, -0
//   "$n123"            BigInt
//   "$D1700000000000"  Date, as milliseconds. "$D" is an invalid date
//   "$B<base64>"       ArrayBuffer
//   "$U..." "$Q..."    URL, URLSearchParams
//   "$T<0-7>..."       Temporal, see TEMPORAL_TYPES
//   "$R12"             the value numbered 12
//   "$P3"              promise 3
//   ["$:Name", payload]         a custom type, named after its reducer
//   ["$#Map", [key, value, ...]]  ["$#Set", [value, ...]]
//   ["$#Object", primitive]     a boxed primitive
//   ["$#null", {...}]           an object with a null prototype
//   ["$#Uint8Array", buffer]    or [buffer, byteOffset, length] for part of one
//
// The reader numbers values as it meets them, starting with the value itself
// at 0: every object (arrays, dates and so on included), every custom value
// and every string of MIN_SHARED_STRING characters or more. `$R` refers to
// one of those numbers.
//
// Every tagged array is its tag and exactly one payload, and takes one number,
// for the value it stands for. A custom type's payload is numbered like any
// other value, since a reducer can return a value that is used elsewhere too.
// A built-in type's payload is made fresh by the writer, so it isn't numbered,
// though what is inside it is: the buffer of a typed array, say.
//
// A value with promises in it is written by `stringifyAsync` as
//   ["$A", root, 2, result, 1, result, ...]
// The root and each result are roots of their own: the main root with "$P1",
// "$P2" and so on where the promises were, then for each result the number
// of a promise followed by what it resolved to. Promises are numbered from 1
// as they are found, and results come in the order the promises settled.
// Values are numbered across the whole output, in the order they are written,
// so a result can refer to a value in the main root or in an earlier result.
//
// Without promises, the output is just the main root.

const CIRCULAR = 'Cannot stringify a circular reference when `allowReferences` is `false`';
const THENABLE = 'Cannot stringify a Promise or thenable — use stringifyAsync instead';
const PROTO = 'Cannot stringify objects with __proto__ keys';
const SPARSE = 'Cannot stringify a sparse array';

function noop() {}

function deferred() {
	/** @type {() => void} */
	let resolve = noop;
	/** @type {Promise<void>} */
	const promise = new Promise((f) => {
		resolve = () => f();
	});
	return { promise, resolve };
}

/**
 * top level so callbacks only hold delivery, not the writer
 * @param {{ current: ((number: number, thing: any, ok: boolean, value: any, ancestors: any[] | null) => void) | null }} delivery
 * @param {Promise<any>} p
 * @param {number} number
 * @param {any} thing
 * @param {any[] | null} ancestors
 */
function subscribe(delivery, p, number, thing, ancestors) {
	p.then(
		(resolved) => delivery.current?.(number, thing, true, resolved, ancestors),
		(reason) => delivery.current?.(number, thing, false, reason, ancestors)
	);
}

/**
 * @param {{ current: ((number: number, thing: any, value: any, ancestors: any[] | null) => void) | null }} delivery
 * @param {Promise<any>} p
 * @param {number} number
 * @param {any} thing
 * @param {any[] | null} ancestors
 */
function subscribe_transform(delivery, p, number, thing, ancestors) {
	p.then(
		(transformed) => delivery.current?.(number, thing, transformed, ancestors),
		() => delivery.current?.(number, thing, undefined, ancestors)
	);
}

/**
 * Stateful streaming writer that emits JSON chunks (`[start, id, value, ...]`).
 * Supports multiple roots (`write`) sharing one reference table and promise
 * sequence, with caller-controlled chunk boundaries (`flush` / `end`).
 */
export class Writer {
	/** @type {ReturnType<typeof create_stream_writer>} */
	#core;

	/**
	 * @param {Record<string, (value: any) => any>} [reducers]
	 * @param {WriterOptions} [options]
	 */
	constructor(reducers, options) {
		this.#core = create_stream_writer(reducers, options, false);
	}

	/** Number of promises sent that have not yet finished settling. */
	get pending() {
		return this.#core.pending();
	}

	/** Whether `end()` has been called. */
	get done() {
		return this.#core.ended();
	}

	/**
	 * Walks and serializes `value` synchronously into the pending buffer.
	 * Throws `DevalueError` if `value` cannot be serialized, rolling back any
	 * partial state so the writer can continue.
	 * @param {any} value
	 */
	write(value) {
		this.#core.write(value);
	}

	/**
	 * Resolves immediately if there is buffered data to flush or the writer has
	 * ended; otherwise resolves the next time data is written, a promise settles,
	 * or `end()` is called. Does not flush anything itself.
	 * @returns {Promise<void>}
	 */
	changed() {
		return this.#core.changed();
	}

	/**
	 * Resolves immediately if `pending === 0` or the writer has ended; otherwise
	 * resolves once every currently pending promise (and any promises discovered
	 * inside their results, plus async `transformError` calls) has settled.
	 * @returns {Promise<void>}
	 */
	settled() {
		return this.#core.settled();
	}

	/**
	 * Returns one chunk containing everything written or settled since the last
	 * flush (or `''` if nothing was buffered), plus any serialization errors from
	 * settled promises.
	 * @returns {WriterFlushResult}
	 */
	flush() {
		return /** @type {WriterFlushResult} */ (this.#core.flush());
	}

	/**
	 * Emits the final chunk (including any buffered entries plus `"$."` when
	 * `pending === 0` or `"$!"` when promises remain pending), detaches pending
	 * promise handlers, and frees internal tables.
	 * @returns {WriterFlushResult}
	 */
	end() {
		return /** @type {WriterFlushResult} */ (this.#core.end());
	}
}

/**
 * Stream a value as JSON text chunks that can be read with `devalue.Reader`.
 * `head` is produced synchronously; `tail` yields subsequent chunks as promises
 * settle and is empty when `value` contains no promises.
 * @param {any} value
 * @param {Record<string, (value: any) => any>} [reducers]
 * @param {StreamOptions} [options]
 * @returns {StreamResult<string>}
 */
export function stringifyStream(value, reducers, options) {
	return /** @type {StreamResult<string>} */ (create_stream(value, reducers, options, false));
}

/**
 * Stream a value as JSON-ready arrays (like `flatten`) that can be read with
 * `devalue.Reader`. `head` is produced synchronously; `tail` yields subsequent
 * chunks as promises settle and is empty when `value` contains no promises.
 * @param {any} value
 * @param {Record<string, (value: any) => any>} [reducers]
 * @param {StreamOptions} [options]
 * @returns {StreamResult<unknown[]>}
 */
export function flattenStream(value, reducers, options) {
	return /** @type {StreamResult<unknown[]>} */ (create_stream(value, reducers, options, true));
}

/**
 * @param {any} value
 * @param {Record<string, (value: any) => any> | undefined} reducers
 * @param {StreamOptions | undefined} options
 * @param {boolean} flat
 * @returns {StreamResult<any>}
 */
function create_stream(value, reducers, options, flat) {
	const signal = options?.signal;
	if (signal?.aborted) throw signal.reason;

	const core = create_stream_writer(reducers, options, flat);

	try {
		core.write(value);
	} catch (error) {
		core.end();
		throw error;
	}

	if (signal?.aborted) {
		core.end();
		throw signal.reason;
	}

	if (core.pending() === 0) {
		const { chunk: head } = core.end();
		const empty = /** @type {AsyncIterable<any>} */ ({
			[Symbol.asyncIterator]() {
				return {
					next: () => Promise.resolve({ value: undefined, done: true }),
					return: () => Promise.resolve({ value: undefined, done: true }),
					[Symbol.asyncIterator]() {
						return this;
					}
				};
			}
		});
		return { head, tail: empty };
	}

	const { chunk: head } = core.flush();
	let aborted = false;
	/** @type {any} */
	let aborted_chunk = null;

	const on_abort = () => {
		if (aborted || core.ended()) return;
		aborted = true;
		aborted_chunk = core.end().chunk;
	};

	signal?.addEventListener('abort', on_abort, { once: true });

	const cleanup = () => {
		signal?.removeEventListener('abort', on_abort);
		if (!core.ended()) core.end();
	};

	/** @type {AsyncIterableIterator<any> | null} */
	let iterator = null;

	const tail = /** @type {AsyncIterable<any>} */ ({
		[Symbol.asyncIterator]() {
			if (iterator !== null) return iterator;

			async function* generate() {
				try {
					while (true) {
						if (aborted) {
							if (aborted_chunk !== null) {
								const chunk = aborted_chunk;
								aborted_chunk = null;
								yield chunk;
							}
							return;
						}

						if (core.pending() === 0) {
							if (!core.ended()) yield core.end().chunk;
							return;
						}

						if (core.has_buffered()) {
							yield core.flush().chunk;
							continue;
						}

						await core.changed();
					}
				} finally {
					cleanup();
				}
			}

			const gen = generate();
			iterator = {
				next: () => gen.next(),
				return: async () => {
					cleanup();
					return gen.return(undefined);
				},
				[Symbol.asyncIterator]() {
					return /** @type {AsyncIterableIterator<any>} */ (iterator);
				}
			};
			return iterator;
		}
	});

	return { head, tail };
}

/**
 * @typedef {{
 *   write: (thing: any) => void;
 *   flush: () => { chunk: any, errors: WriterError[] };
 *   end: () => { chunk: any, errors: WriterError[] };
 *   changed: () => Promise<void>;
 *   settled: () => Promise<void>;
 *   pending: () => number;
 *   ended: () => boolean;
 *   has_buffered: () => boolean;
 * }} StreamCore
 */

/**
 * @typedef {{
 *   write: (thing: any, id: number, ancestors: any[] | null) => void;
 *   settled: () => Promise<void> | undefined;
 *   finish: () => any;
 * }} BatchCore
 */

/**
 * @typedef {{
 *   seen: Map<any, number>;
 *   seen_strings: Map<string, number>;
 *   promise_ids: Map<any, number>;
 *   added_seen: any[];
 *   added_strings: string[];
 *   added_promise_ids: any[];
 *   staged_promises: Array<{ number: number, thing: any, ancestors: any[] | null }>;
 *   run?: (thing: any, ancestors: any[] | null) => any;
 *   get_count?: () => number;
 *   get_promises?: () => number;
 *   restore?: (c: number, p: number) => void;
 *   to_promise?: (thing: any) => Promise<any>;
 * }} StreamStage
 */

/**
 * @param {Record<string, (value: any) => any> | undefined} reducers
 * @param {WriterOptions | undefined} options
 * @param {boolean} flat
 * @returns {StreamCore}
 */
function create_stream_writer(reducers, options, flat) {
	const references = options?.allowReferences ?? true;
	const transform_error = options?.transformError;

	/** @type {StreamStage} */
	const stage = {
		seen: new Map(),
		seen_strings: new Map(),
		promise_ids: new Map(),
		added_seen: [],
		added_strings: [],
		added_promise_ids: [],
		staged_promises: []
	};

	writer(undefined, reducers, options, true, flat, stage);

	const run = /** @type {(thing: any, ancestors: any[] | null) => any} */ (stage.run);
	const get_count = /** @type {() => number} */ (stage.get_count);
	const get_promises = /** @type {() => number} */ (stage.get_promises);
	const restore = /** @type {(c: number, p: number) => void} */ (stage.restore);
	const to_promise = /** @type {(thing: any) => Promise<any>} */ (stage.to_promise);

	/** @type {any[]} */
	const buffer = [];
	/** @type {WriterError[]} */
	const stream_errors = [];
	let chunk_start = 0;
	let outstanding = 0;
	let stream_ended = false;
	/** @type {ReturnType<typeof deferred> | null} */
	let change_deferred = null;
	/** @type {ReturnType<typeof deferred> | null} */
	let settled_deferred = null;

	/** @type {{ current: ((number: number, thing: any, ok: boolean, value: any, ancestors: any[] | null) => void) | null }} */
	const delivery = { current: null };
	/** @type {{ current: ((number: number, thing: any, value: any, ancestors: any[] | null) => void) | null }} */
	const transform_delivery = { current: null };

	function notify_change() {
		if (change_deferred !== null) {
			const d = change_deferred;
			change_deferred = null;
			d.resolve();
		}
	}

	function notify_settled() {
		if (settled_deferred !== null) {
			const d = settled_deferred;
			settled_deferred = null;
			d.resolve();
		}
	}

	function decrement_outstanding() {
		if ((outstanding -= 1) === 0) notify_settled();
	}

	/**
	 * @param {any} thing
	 * @param {number} id
	 * @param {any[] | null} ancestors
	 */
	function write_entry(thing, id, ancestors) {
		const saved_count = get_count();
		const saved_promises = get_promises();
		stage.added_seen.length = 0;
		stage.added_strings.length = 0;
		stage.added_promise_ids.length = 0;
		stage.staged_promises.length = 0;

		/** @type {any} */
		let out;

		try {
			out = run(thing, ancestors);
		} catch (e) {
			restore(saved_count, saved_promises);
			for (let i = 0; i < stage.added_seen.length; i += 1) stage.seen.delete(stage.added_seen[i]);
			for (let i = 0; i < stage.added_strings.length; i += 1) {
				stage.seen_strings.delete(stage.added_strings[i]);
			}
			for (let i = 0; i < stage.added_promise_ids.length; i += 1) {
				stage.promise_ids.delete(stage.added_promise_ids[i]);
			}
			stage.added_seen.length = 0;
			stage.added_strings.length = 0;
			stage.added_promise_ids.length = 0;
			stage.staged_promises.length = 0;
			throw e;
		}

		stage.added_seen.length = 0;
		stage.added_strings.length = 0;
		stage.added_promise_ids.length = 0;

		if (stream_ended) {
			stage.staged_promises.length = 0;
			return;
		}

		buffer.push(id, out);

		if (stage.staged_promises.length > 0) {
			const to_subscribe = stage.staged_promises.slice();
			stage.staged_promises.length = 0;
			for (let i = 0; i < to_subscribe.length; i += 1) {
				const entry = to_subscribe[i];
				outstanding += 1;
				subscribe(delivery, to_promise(entry.thing), entry.number, entry.thing, entry.ancestors);
			}
		}
	}

	/**
	 * @param {number} number
	 * @param {any} thing
	 * @param {any} transformed
	 * @param {any[] | null} ancestors
	 */
	function handle_transformed(number, thing, transformed, ancestors) {
		if (stream_ended) return;

		if (transformed === undefined) {
			buffer.push(-number, flat ? '$E' : '"$E"');
		} else {
			try {
				write_entry(transformed, -number, ancestors);
			} catch (err) {
				stream_errors.push({ promise: thing, error: err });
				buffer.push(-number, flat ? '$E' : '"$E"');
			}
		}

		decrement_outstanding();
		notify_change();
	}

	/**
	 * @param {number} number
	 * @param {any} thing
	 * @param {boolean} ok
	 * @param {any} settled_value
	 * @param {any[] | null} ancestors
	 */
	function handle_settlement(number, thing, ok, settled_value, ancestors) {
		if (stream_ended) return;

		if (ok) {
			try {
				write_entry(settled_value, number, ancestors);
			} catch (err) {
				stream_errors.push({ promise: thing, error: err });
				buffer.push(-number, flat ? '$E' : '"$E"');
			}

			decrement_outstanding();
			notify_change();
			return;
		}

		if (transform_error === undefined) {
			buffer.push(-number, flat ? '$E' : '"$E"');
			decrement_outstanding();
			notify_change();
			return;
		}

		let transformed;
		try {
			transformed = transform_error(settled_value);
		} catch {
			buffer.push(-number, flat ? '$E' : '"$E"');
			decrement_outstanding();
			notify_change();
			return;
		}

		if (transformed instanceof Promise) {
			subscribe_transform(transform_delivery, transformed, number, thing, ancestors);
		} else {
			handle_transformed(number, thing, transformed, ancestors);
		}
	}

	delivery.current = handle_settlement;
	transform_delivery.current = handle_transformed;

	/** @param {string | null} end_marker */
	function build_chunk(end_marker) {
		if (flat) {
			/** @type {any[]} */
			const out = [chunk_start];
			for (let i = 0; i < buffer.length; i += 2) out.push(buffer[i], buffer[i + 1]);
			if (end_marker !== null) out.push(end_marker);
			return out;
		}

		let out = '[' + chunk_start;
		for (let i = 0; i < buffer.length; i += 2) out += ',' + buffer[i] + ',' + buffer[i + 1];
		if (end_marker !== null) out += ',"' + end_marker + '"';
		return out + ']';
	}

	return {
		write(thing) {
			if (stream_ended) throw new Error('Stream has ended');
			write_entry(thing, 0, null);
			notify_change();
		},
		flush() {
			const drained = stream_errors.length > 0 ? stream_errors.splice(0) : [];
			if (buffer.length === 0) return { chunk: flat ? null : '', errors: drained };

			const chunk = build_chunk(null);
			buffer.length = 0;
			chunk_start = references ? get_count() : 0;
			return { chunk, errors: drained };
		},
		end() {
			if (stream_ended) throw new Error('Stream has ended');
			stream_ended = true;
			delivery.current = null;
			transform_delivery.current = null;

			const marker = outstanding > 0 ? '$!' : '$.';
			const chunk = build_chunk(marker);
			const drained = stream_errors.length > 0 ? stream_errors.splice(0) : [];

			buffer.length = 0;
			stage.seen.clear();
			stage.seen_strings.clear();
			stage.promise_ids.clear();
			outstanding = 0;

			notify_settled();
			notify_change();

			return { chunk, errors: drained };
		},
		changed() {
			if (buffer.length > 0 || stream_ended) return Promise.resolve();
			change_deferred ??= deferred();
			return change_deferred.promise;
		},
		settled() {
			if (outstanding === 0 || stream_ended) return Promise.resolve();
			settled_deferred ??= deferred();
			return settled_deferred.promise;
		},
		pending: () => outstanding,
		ended: () => stream_ended,
		has_buffered: () => buffer.length > 0
	};
}

/**
 * @param {any} value
 * @param {Record<string, (value: any) => any> | undefined} reducers
 * @param {StringifyOptions | undefined} options
 * @param {boolean} async
 * @param {boolean} [flat]
 * @returns {BatchCore}
 */
function create_batch_writer(value, reducers, options, async, flat = false) {
	return /** @type {BatchCore} */ (writer(value, reducers, options, async, flat, null));
}

/**
 * Turn a value into a JSON string that can be parsed with `devalue.parse`
 * @param {any} value
 * @param {Record<string, (value: any) => any>} [reducers]
 * @param {StringifyOptions} [options]
 */
export function stringify(value, reducers, options) {
	const w = create_batch_writer(value, reducers, options, false);
	w.write(value, 0, null);

	return w.finish();
}

/**
 * Turn a value into a JSON string that can be parsed with `devalue.parse`.
 * Where the value holds a promise, the parsed value holds a promise for what
 * it resolved to
 * @param {any} value
 * @param {Record<string, (value: any) => any>} [reducers]
 * @param {StringifyOptions} [options]
 */
export async function stringifyAsync(value, reducers, options) {
	const w = create_batch_writer(value, reducers, options, true);
	w.write(value, 0, null);

	await w.settled();

	return w.finish();
}

/**
 * Flatten a value into a JSON-compatible value, which can be put inside
 * something larger and passed to `JSON.stringify`. Pass it to `unflatten` to
 * recreate the value. Parts that need no change are not copied, so don't
 * change `value` until the result has been serialized
 * @param {any} value
 * @param {Record<string, (value: any) => any>} [reducers]
 * @param {StringifyOptions} [options]
 * @returns {unknown}
 */
export function flatten(value, reducers, options) {
	const w = create_batch_writer(value, reducers, options, false, true);
	w.write(value, 0, null);

	return w.finish();
}

/**
 * Flatten a value that may hold promises into a JSON-compatible value, which
 * can be put inside something larger and passed to `JSON.stringify`. Pass it
 * to `unflatten` to recreate the value, with a promise wherever it had one.
 * Parts that need no change are not copied, so don't change `value` until the
 * returned promise resolves and the result has been serialized
 * @param {any} value
 * @param {Record<string, (value: any) => any>} [reducers]
 * @param {StringifyOptions} [options]
 * @returns {Promise<unknown>}
 */
export async function flattenAsync(value, reducers, options) {
	const w = create_batch_writer(value, reducers, options, true, true);
	w.write(value, 0, null);

	await w.settled();

	return w.finish();
}

/**
 * Walks a value and builds what `JSON.stringify` will be given: the value
 * itself where nothing has to change, and otherwise a copy with marked
 * values swapped in.
 * @param {any} value
 * @param {Record<string, (value: any) => any> | undefined} reducers
 * @param {WriterOptions | undefined} options
 * @param {boolean} async whether a promise is written, rather than an error
 * @param {boolean} [flat] whether the result is the value itself, rather than text
 * @param {StreamStage | null} [stage] rollback/staging state when used by a streaming writer
 */
function writer(value, reducers, options, async, flat = false, stage = null) {
	const ops = merge_operations(defaults, options?.operations);
	const references = options?.allowReferences ?? true;

	// with the default operations the value can be read directly
	const fast = !options?.operations;

	/** @type {Array<{ tag: string, fn: (value: any) => any }>} */
	const custom = Object.entries(reducers ?? {}).map(([key, fn]) => ({ tag: `$:${key}`, fn }));

	/** @type {Map<any, number>} */
	const seen = stage !== null ? stage.seen : new Map();

	/** @type {Map<string, number>} */
	const seen_strings = stage !== null ? stage.seen_strings : new Map();

	// the values on the way to the one being written, when `allowReferences` is `false`
	/** @type {any[]} */
	const stack = [];

	// how many numbered values have been written, in every root so far. the
	// reader counts the same way, so this is also the number `$R` refers to
	let count = 0;

	// one entry for each root that has been written, in the order they were:
	// the main root, then what each promise resolved to. for each, its text (or
	// for `flatten`, what `JSON.stringify` would be given) and the number of its
	// promise (0 for the main root)
	/** @type {Array<{ out: any, id: number }>} */
	const roots = [];

	// the promises found so far, and how many have yet to settle
	let promises = 0;
	let outstanding = 0;

	/** @type {Map<any, number> | undefined} */
	let promise_ids = stage !== null ? stage.promise_ids : undefined;

	/** @type {Promise<void> | undefined} */
	let done;

	/** @type {() => void} */
	let finished = noop;

	/** @type {(error: any) => void} */
	let failed = noop;

	let root_value = value;

	// The path to a value that can't be written, such as `.a[3].b`, is only
	// worked out once one is found: `error` sets `failing`, and each array,
	// object and Map that the error passes through on its way out adds the
	// key it was at to `trail`. Innermost first, and a Map key is added as the
	// key followed by MAP_KEY. Nothing is recorded while nothing fails
	let failing = false;

	/** @type {any[]} */
	const trail = [];

	// for each root, the value it was written from, and for each promise, the
	// promise and the number of the root it was found in. a value that fails
	// inside what a promise resolved to is then given the whole path, by
	// finding where the promise was
	/** @type {any[]} */
	const root_values = [];

	/** @type {any[]} */
	const promise_values = [];

	/** @type {number[]} */
	const promise_roots = [];

	// the number of the root being written
	let current = 0;

	// the base64 text of each ArrayBuffer in the root being written. passed to
	// JSON.stringify, it would be scanned for characters to escape, which costs
	// more than encoding it and never finds any. so the root is written with a
	// placeholder for each, "$B-0", "$B-1" and so on, which `splice` replaces
	/** @type {string[]} */
	const base64 = [];

	/**
	 * @param {string} message
	 * @param {any} thing
	 * @returns {never}
	 */
	function error(message, thing) {
		failing = true;
		trail.length = 0;
		throw new DevalueError(message, [], thing, root_value);
	}

	/**
	 * Finishes an error raised by `error`: gives it the path to the value that
	 * failed, from the main root
	 * @param {any} e
	 */
	function fail(e) {
		if (failing) {
			failing = false;

			const inner = trail.slice();
			const keys = stage !== null ? [] : path_to_root(current);
			for (let i = inner.length - 1; i >= 0; i -= 1) keys.push(inner[i]);

			e.path = format_path(keys, (key) => {
				const type = ops.typeOf(key);
				if (type === 'object' || type === 'function' || type === 'symbol') return '...';
				const primitive = ops.toPrimitive(key);
				return typeof primitive === 'string' ? stringify_string(primitive) : String(primitive);
			}).join('');
		}

		return e;
	}

	// the promise `path_to_root` is looking for, while it looks
	/** @type {any} */
	let target;

	/**
	 * The path from the main root to the promise whose result is root `id`.
	 * The root the promise was found in is walked again, up to the promise,
	 * which throws there, so its path is collected as an error's would be
	 * @param {number} id
	 * @returns {any[]}
	 */
	function path_to_root(id) {
		if (id === 0) return [];

		const parent = promise_roots[id];
		const keys = path_to_root(parent);

		// this only runs once the writer has failed, and nothing it has written
		// will be used, so its state can be cleared for a fresh walk
		target = ops.identify(promise_values[id]);
		seen.clear();
		seen_strings.clear();
		stack.length = 0;

		try {
			w(root_values[parent]);
		} catch {
			// the promise was found. the walk can't fail for any other reason,
			// as it already got this far once, unless a getter or a reducer gives
			// something different the second time. the path is then incomplete
		}

		target = undefined;
		failing = false;
		for (let i = trail.length - 1; i >= 0; i -= 1) keys.push(trail[i]);

		return keys;
	}

	/**
	 * Writes a promise as its number. What it resolves to is written when it
	 * settles, as a root of its own
	 * @param {any} thing
	 * @param {any} id
	 */
	function promise(thing, id) {
		if (target !== undefined) {
			if (id !== target) return null;
			failing = true;
			trail.length = 0;
			throw target;
		}

		if (references) {
			const known = promise_ids?.get(id);
			if (known !== undefined) return '$P' + known;
		}

		const number = (promises += 1);
		if (references) {
			(promise_ids ??= new Map()).set(id, number);
			if (stage !== null) stage.added_promise_ids.push(id);
		}

		const ancestors = references ? null : stack.slice();

		if (stage !== null) {
			stage.staged_promises.push({ number, thing, ancestors });
			return '$P' + number;
		}

		if (done === undefined) {
			done = new Promise((fulfil, reject) => {
				finished = fulfil;
				failed = reject;
			});

			// the first failure is reported to whoever is waiting. if nobody
			// is, because the walk itself threw, it is nobody's to handle
			done.then(noop, noop);
		}

		// where the promise is, for the path of an error and for cycles
		promise_values[number] = thing;
		promise_roots[number] = current;

		outstanding += 1;

		ops.toPromise(thing).then((resolved) => {
			try {
				write(resolved, number, ancestors);
			} catch (error) {
				failed(error);
				return;
			}

			if ((outstanding -= 1) === 0) finished();
		}, failed);

		return '$P' + number;
	}

	/**
	 * @param {any} thing
	 * @param {any[] | null} ancestors
	 */
	function run(thing, ancestors) {
		if (stage !== null) root_value = thing;
		base64.length = 0;
		stack.length = 0;
		if (ancestors !== null) for (let i = 0; i < ancestors.length; i += 1) stack.push(ancestors[i]);

		try {
			// turned into text straight away, so that nothing is read again later.
			// `flatten` leaves that to whoever calls `JSON.stringify` on the result
			const raw = flat ? w(thing) : JSON.stringify(w(thing));
			return flat ? raw : splice(raw);
		} catch (e) {
			base64.length = 0;
			throw fail(e);
		}
	}

	/**
	 * Writes one root: the main root, or what a promise resolved to
	 * @param {any} thing
	 * @param {number} id 0 for the main root, and otherwise the number of the promise
	 * @param {any[] | null} ancestors
	 */
	function write(thing, id, ancestors) {
		current = id;
		root_values[id] = thing;
		roots.push({ out: run(thing, ancestors), id });
	}

	/** Resolves when every promise found has settled and been written */
	function settled() {
		return outstanding === 0 ? undefined : done;
	}

	/** @param {string} s */
	function string(s) {
		if (references && s.length >= MIN_SHARED_STRING) {
			const n = seen_strings.get(s);
			if (n !== undefined) return '$R' + n;
			seen_strings.set(s, count++);
			if (stage !== null) stage.added_strings.push(s);
		}

		return s.charCodeAt(0) === DOLLAR ? '$' + s : s;
	}

	/**
	 * Walks a child, with its key on the path
	 * @param {any} key
	 * @param {any} child
	 */
	function at(key, child) {
		try {
			return w(child);
		} catch (e) {
			if (failing) trail.push(key);
			throw e;
		}
	}

	/**
	 * An array whose values need no change is used as it is
	 * @param {any[]} thing
	 * @returns {any}
	 */
	function plain_array(thing) {
		const length = thing.length;
		let out = thing;

		for (let i = 0; i < length; i += 1) {
			const child = thing[i];

			if (child === undefined && !Object.hasOwn(thing, i)) error(SPARSE, thing);

			const replaced = at(i, child);

			if (out !== thing) {
				out.push(replaced);
			} else if (replaced !== child) {
				out = thing.slice(0, i);
				out.push(replaced);
			}
		}

		return out;
	}

	/**
	 * @param {any} thing
	 * @returns {any}
	 */
	function array(thing) {
		if (fast && Object.getPrototypeOf(thing) === Array.prototype) return plain_array(thing);

		const length = ops.lengthOf(thing);

		/** @type {any[]} */
		const out = [];
		for (let i = 0; i < length; i += 1) {
			if (!ops.hasOwn(thing, i)) error(SPARSE, thing);
			out.push(at(i, ops.get(thing, i)));
		}

		return out;
	}

	/**
	 * An object whose values need no change is used as it is
	 * @param {Record<string, any>} thing
	 * @returns {any}
	 */
	function plain_object(thing) {
		const names = Object.keys(thing);
		let out = thing;

		for (let i = 0; i < names.length; i += 1) {
			const key = names[i];
			if (key === '__proto__') error(PROTO, thing);

			const child = thing[key];
			const replaced = at(key, child);

			if (replaced !== child) {
				if (out === thing) out = { ...thing };
				out[key] = replaced;
			}
		}

		return out;
	}

	/**
	 * @param {any} thing
	 * @param {string[]} [names] the keys, when they were asked for through the operations
	 * @returns {any}
	 */
	function object(thing, names) {
		if (fast) return plain_object(thing);

		// integer keys first, as an object lists them. that is the order
		// JSON.stringify writes them in, and so the order the reader numbers values in
		/** @type {Record<string, any>} */
		const order = {};

		for (const key of /** @type {string[]} */ (names)) {
			if (key === '__proto__') error(PROTO, thing);
			order[key] = undefined;
		}

		/** @type {Record<string, any>} */
		const out = {};
		for (const key of Object.keys(order)) out[key] = at(key, ops.get(thing, key));

		return out;
	}

	/**
	 * @param {any} thing
	 * @returns {any}
	 */
	function w(thing) {
		/** @type {string} */
		let type;

		/** @type {number | undefined} */
		let number;

		if (fast) {
			type = typeof thing;

			if (type === 'string') return string(thing);
			if (type === 'boolean') return thing;
			if (thing === null) return null;
		} else {
			type = ops.typeOf(thing);
		}

		if (type === 'undefined') return '$u';

		// `ops.toPrimitive` is the boundary between the value being serialized and
		// plain host JavaScript: everything below operates on the extracted host
		// primitive, so native comparisons and arithmetic are correct there.
		if (type === 'number') {
			number = /** @type {number} */ (fast ? thing : ops.toPrimitive(thing));
			if (number !== number) return '$N';
			if (number === Infinity) return '$I';
			if (number === -Infinity) return '$i';
			if (number === 0 && 1 / number < 0) return '$z';
			if (fast) return number;
		}

		const is_object = type === 'object';

		// reducers are only tried on objects and functions, which are told apart
		// by identity, so a reducer that returns its input is a cycle like any other
		const reducible = is_object || type === 'function';

		/** @type {any} */
		let id;

		if (reducible) {
			id = ops.identify(thing);

			if (references) {
				const n = seen.get(id);
				if (n !== undefined) return '$R' + n;
			} else {
				for (let i = stack.length - 1; i >= 0; i -= 1) {
					if (stack[i] === id) error(CIRCULAR, thing);
				}
			}

			for (let i = 0; i < custom.length; i += 1) {
				const payload = custom[i].fn(thing);

				if (payload) {
					if (references) {
						seen.set(id, count++);
						if (stage !== null) stage.added_seen.push(id);
					} else stack.push(id);

					const written = w(payload);
					if (!references) stack.pop();

					return [custom[i].tag, written];
				}
			}
		}

		if (type === 'function') {
			error(`Cannot stringify a function`, thing);
		} else if (type === 'symbol') {
			error(`Cannot stringify a Symbol primitive`, thing);
		}

		if (!is_object) {
			if (type === 'string') return string(/** @type {string} */ (ops.toPrimitive(thing)));
			if (type === 'number') return number;
			if (type === 'boolean') return ops.toPrimitive(thing);
			if (type === 'bigint') return '$n' + ops.toPrimitive(thing);
			return null;
		}

		if (ops.isThenable(thing)) {
			if (!async) error(THENABLE, thing);
			return promise(thing, id);
		}

		if (references) {
			seen.set(id, count++);
			if (stage !== null) stage.added_seen.push(id);
		} else stack.push(id);

		/** @type {any} */
		let out;

		if (fast && Array.isArray(thing)) {
			out = array(thing);
		} else if (fast && Object.getPrototypeOf(thing) === Object.prototype) {
			out = plain_object(thing);
		} else {
			const tag = ops.tagOf(thing);

			switch (tag) {
				case 'Number':
				case 'String':
				case 'Boolean':
				case 'BigInt':
					out = ['$#Object', w(ops.unbox(thing))];
					break;

				case 'Date': {
					const time = ops.timeOf(thing);
					out = time === time ? '$D' + time : '$D';
					break;
				}

				case 'URL':
					out = '$U' + ops.toStringValue(thing);
					break;

				case 'URLSearchParams':
					out = '$Q' + ops.toStringValue(thing);
					break;

				// `error` throws, so this doesn't fall through
				case 'RegExp':
					error(`Cannot stringify a RegExp`, thing);

				case 'Array':
					out = array(thing);
					break;

				case 'Set': {
					// a Set is its tag and one payload: an array of its values
					const values = [];
					for (const value of ops.valuesOf(thing)) values.push(w(value));

					out = ['$#Set', values];
					break;
				}

				case 'Map': {
					// the payload is [key, value, key, value, ...]
					const entries = [];

					for (const [key, value] of ops.entriesOf(thing)) {
						try {
							entries.push(w(key), w(value));
						} catch (e) {
							if (failing) trail.push(key, MAP_KEY);
							throw e;
						}
					}

					out = ['$#Map', entries];
					break;
				}

				case 'ArrayBuffer':
					// `flatten` has no text to splice into, so it is given the base64 text
					out = flat
						? '$B' + encode64(ops.toArrayBuffer(thing))
						: '$B-' + (base64.push('$B' + encode64(ops.toArrayBuffer(thing))) - 1);
					break;

				default: {
					if (VIEW_TYPES.has(tag)) {
						const info = ops.viewInfo(thing);

						if (info.byteLength === info.bufferByteLength) {
							out = ['$#' + tag, w(info.buffer)];
						} else {
							// a view of part of its buffer has [buffer, byteOffset, length] as
							// its payload
							const length = tag === 'DataView' ? info.byteLength : info.length;
							out = ['$#' + tag, [w(info.buffer), info.byteOffset, length]];
						}

						break;
					}

					const temporal = TEMPORAL_TYPES.indexOf(tag);

					if (temporal !== -1) {
						out = '$T' + temporal + ops.toStringValue(thing);
						break;
					}

					const shape = ops.shapeOf(thing);

					if (shape.kind === 'not-plain') error(`Cannot stringify arbitrary non-POJOs`, thing);

					out = object(thing, shape.keys);

					if (shape.kind === 'null-proto') out = ['$#null', out];
				}
			}
		}

		if (!references) stack.pop();
		return out;
	}

	function finish() {
		if (flat) {
			if (roots.length === 1) return roots[0].out;

			const out = ['$A', roots[0].out];
			for (let i = 1; i < roots.length; i += 1) out.push(roots[i].id, roots[i].out);
			return out;
		}

		let out = roots[0].out;

		if (roots.length > 1) {
			out = '["$A",' + out;
			for (let i = 1; i < roots.length; i += 1) out += ',' + roots[i].id + ',' + roots[i].out;
			out += ']';
		}

		return out;
	}

	/**
	 * Escapes a root's text, then puts the base64 text in place of each
	 * placeholder. Only a whole string value that is exactly `"$B-<digits>"` is
	 * one: it follows `[`, `,` or `:`, or starts the text, and is followed by
	 * `,`, `]` or `}`, or ends it. Nothing in the value can look like that: a
	 * string value starting with `$` is written as `$$...`, a key is followed
	 * by `:`, and a quote inside a string is escaped, so it follows `\`
	 * @param {string} text
	 */
	function splice(text) {
		text = escape_json(text);
		if (base64.length === 0) return text;

		let out = '';
		let last = 0;

		// the search is for `$B-` and not `"$B-`: a search stops at every place its
		// first character is, and JSON is full of quotes
		for (let found = text.indexOf('$B-'); found !== -1; found = text.indexOf('$B-', found + 1)) {
			// where the quote that opens the string has to be
			const i = found - 1;
			if (text.charCodeAt(i) !== 34) continue;

			const before = i === 0 ? 44 : text.charCodeAt(i - 1);
			if (before !== 91 && before !== 44 && before !== 58) continue;

			const end = text.indexOf('"', i + 4);
			const after = end + 1 === text.length ? 44 : text.charCodeAt(end + 1);
			if (after !== 44 && after !== 93 && after !== 125) continue;

			const n = digits(text, i + 4, end);
			if (n === -1 || n >= base64.length) continue;

			out += text.slice(last, i + 1) + base64[n];
			last = end;
		}

		base64.length = 0;
		return out + text.slice(last);
	}

	if (stage !== null) {
		stage.run = run;
		stage.get_count = () => count;
		stage.get_promises = () => promises;
		stage.restore = (c, p) => {
			count = c;
			promises = p;
		};
		stage.to_promise = (thing) => ops.toPromise(thing);
		return;
	}

	return { write, settled, finish };
}
