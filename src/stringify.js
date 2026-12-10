/** @import { StringifyOptions } from './types.js' */
import {
	DevalueError,
	MAP_KEY,
	digits,
	escape_json,
	format_path,
	get_type,
	is_buffer,
	is_plain_object,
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

/**
 * Turn a value into a JSON string that can be parsed with `devalue.parse`
 * @param {any} value
 * @param {Record<string, (value: any) => any>} [reducers]
 * @param {StringifyOptions} [options]
 */
export function stringify(value, reducers, options) {
	const w = writer(value, reducers, options, false);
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
	const w = writer(value, reducers, options, true);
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
	const w = writer(value, reducers, options, false, true);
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
	const w = writer(value, reducers, options, true, true);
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
 * @param {StringifyOptions | undefined} options
 * @param {boolean} async whether a promise is written, rather than an error
 * @param {boolean} [flat] whether the result is the value itself, rather than text
 */
function writer(value, reducers, options, async, flat = false) {
	const ops = merge_operations(defaults, options?.operations);
	const references = options?.allowReferences ?? true;

	// with the default operations the value can be read directly
	const fast = !options?.operations;

	/** @type {Array<{ tag: string, fn: (value: any) => any }> | null} */
	const custom = reducers
		? Object.entries(reducers).map(([key, fn]) => ({ tag: `$:${key}`, fn }))
		: null;

	/** @type {Map<any, number>} */
	const seen = new Map();

	/** @type {Map<string, number> | undefined} */
	let seen_strings;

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
	let promise_ids;

	/** @type {Promise<void> | undefined} */
	let done;

	/** @type {() => void} */
	let finished = noop;

	/** @type {(error: any) => void} */
	let failed = noop;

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
		throw new DevalueError(message, [], thing, value);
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
			const keys = path_to_root(current);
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
		target = fast ? promise_values[id] : ops.identify(promise_values[id]);
		seen.clear();
		seen_strings?.clear();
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
		if (references) (promise_ids ??= new Map()).set(id, number);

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
		const ancestors = references ? null : stack.slice();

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
	 * Writes one root: the main root, or what a promise resolved to
	 * @param {any} thing
	 * @param {number} id 0 for the main root, and otherwise the number of the promise
	 * @param {any[] | null} ancestors
	 */
	function write(thing, id, ancestors) {
		current = id;
		root_values[id] = thing;

		stack.length = 0;
		if (ancestors !== null) for (let i = 0; i < ancestors.length; i += 1) stack.push(ancestors[i]);

		/** @type {any} */
		let out;

		try {
			// turned into text straight away, so that nothing is read again later.
			// `flatten` leaves that to whoever calls `JSON.stringify` on the result
			out = flat ? w(thing) : JSON.stringify(w(thing));
		} catch (e) {
			throw fail(e);
		}

		roots.push({ out: flat ? out : splice(out), id });
	}

	/** Resolves when every promise found has settled and been written */
	function settled() {
		return outstanding === 0 ? undefined : done;
	}

	/** @param {string} s */
	function string(s) {
		if (references && s.length >= MIN_SHARED_STRING) {
			if (seen_strings === undefined) {
				seen_strings = new Map();
			} else {
				const n = seen_strings.get(s);
				if (n !== undefined) return '$R' + n;
			}
			seen_strings.set(s, count++);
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
	 * @param {number} n
	 * @returns {string}
	 */
	function special_number(n) {
		return n !== n ? '$N' : n === Infinity ? '$I' : n === -Infinity ? '$i' : '$z';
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
			const type = typeof child;

			/** @type {any} */
			let replaced;

			if (type === 'string') {
				replaced = string(child);
			} else if (type === 'number') {
				if (
					child === child &&
					child !== Infinity &&
					child !== -Infinity &&
					(child !== 0 || 1 / child > 0)
				) {
					if (out !== thing) out.push(child);
					continue;
				}
				replaced = special_number(child);
			} else if (type === 'boolean' || child === null) {
				if (out !== thing) out.push(child);
				continue;
			} else if (type === 'undefined') {
				if (!Object.hasOwn(thing, i)) error(SPARSE, thing);
				replaced = '$u';
			} else {
				replaced = at(i, child);
			}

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
			const type = typeof child;

			/** @type {any} */
			let replaced;

			if (type === 'string') {
				replaced = string(child);
			} else if (type === 'number') {
				if (
					child === child &&
					child !== Infinity &&
					child !== -Infinity &&
					(child !== 0 || 1 / child > 0)
				) {
					continue;
				}
				replaced = special_number(child);
			} else if (type === 'boolean' || child === null) {
				continue;
			} else if (type === 'undefined') {
				replaced = '$u';
			} else {
				replaced = at(key, child);
			}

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
			if (type === 'bigint') return '$n' + thing;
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
			id = fast ? thing : ops.identify(thing);

			if (references) {
				const n = seen.get(id);
				if (n !== undefined) return '$R' + n;
			} else {
				for (let i = stack.length - 1; i >= 0; i -= 1) {
					if (stack[i] === id) error(CIRCULAR, thing);
				}
			}

			if (custom !== null) {
				for (let i = 0; i < custom.length; i += 1) {
					const payload = custom[i].fn(thing);

					if (payload) {
						if (references) seen.set(id, count++);
						else stack.push(id);

						const written = w(payload);
						if (!references) stack.pop();

						return [custom[i].tag, written];
					}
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

		if (fast ? typeof thing.then === 'function' : ops.isThenable(thing)) {
			if (!async) error(THENABLE, thing);
			return promise(thing, id);
		}

		if (references) seen.set(id, count++);
		else stack.push(id);

		/** @type {any} */
		let out;

		if (fast && Array.isArray(thing)) {
			out = array(thing);
		} else if (fast && Object.getPrototypeOf(thing) === Object.prototype) {
			out = plain_object(thing);
		} else {
			const tag = fast ? get_type(thing) : ops.tagOf(thing);

			switch (tag) {
				case 'Number':
				case 'String':
				case 'Boolean':
				case 'BigInt':
					out = ['$#Object', w(fast ? thing.valueOf() : ops.unbox(thing))];
					break;

				case 'Date': {
					const time = fast ? thing.getTime() : ops.timeOf(thing);
					out = time === time ? '$D' + time : '$D';
					break;
				}

				case 'URL':
					out = '$U' + (fast ? thing.toString() : ops.toStringValue(thing));
					break;

				case 'URLSearchParams':
					out = '$Q' + (fast ? thing.toString() : ops.toStringValue(thing));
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
					for (const value of fast ? thing : ops.valuesOf(thing)) values.push(w(value));

					out = ['$#Set', values];
					break;
				}

				case 'Map': {
					// the payload is [key, value, key, value, ...]
					const entries = [];

					for (const [key, value] of fast ? thing : ops.entriesOf(thing)) {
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

				case 'ArrayBuffer': {
					// `flatten` has no text to splice into, so it is given the base64 text
					const encoded = '$B' + encode64(fast ? thing : ops.toArrayBuffer(thing));
					out = flat ? encoded : '$B-' + (base64.push(encoded) - 1);
					break;
				}

				default: {
					if (VIEW_TYPES.has(tag)) {
						if (fast) {
							const view = is_buffer(thing) ? new Uint8Array(thing) : thing;
							const buffer = view.buffer;

							if (view.byteLength === buffer.byteLength) {
								out = ['$#' + tag, w(buffer)];
							} else {
								const byteOffset = view.byteOffset;
								const length = tag === 'DataView' ? view.byteLength : view.length;
								out = ['$#' + tag, [w(buffer), byteOffset, length]];
							}
						} else {
							const info = ops.viewInfo(thing);

							if (info.byteLength === info.bufferByteLength) {
								out = ['$#' + tag, w(info.buffer)];
							} else {
								// a view of part of its buffer has [buffer, byteOffset, length] as
								// its payload
								const length = tag === 'DataView' ? info.byteLength : info.length;
								out = ['$#' + tag, [w(info.buffer), info.byteOffset, length]];
							}
						}

						break;
					}

					const temporal = TEMPORAL_TYPES.indexOf(tag);

					if (temporal !== -1) {
						out = '$T' + temporal + (fast ? thing.toString() : ops.toStringValue(thing));
						break;
					}

					if (fast) {
						if (!is_plain_object(thing)) error(`Cannot stringify arbitrary non-POJOs`, thing);

						const is_null_proto = Object.getPrototypeOf(thing) === null;
						out = plain_object(thing);

						if (is_null_proto) out = ['$#null', out];
					} else {
						const shape = ops.shapeOf(thing);

						if (shape.kind === 'not-plain') error(`Cannot stringify arbitrary non-POJOs`, thing);

						out = object(thing, shape.keys);

						if (shape.kind === 'null-proto') out = ['$#null', out];
					}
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

	return { write, settled, finish };
}
