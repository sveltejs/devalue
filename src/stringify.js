/** @import { StringifyOptions } from './types.js' */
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
//   "$h"               a hole in an array
//   "$n123"            BigInt
//   "$D1700000000000"  Date, as milliseconds. "$D" is an invalid date
//   "$Xgi/ab+c"        RegExp, flags then source
//   "$B<base64>"       ArrayBuffer
//   "$U..." "$Q..."    URL, URLSearchParams
//   "$T<0-7>..."       Temporal, see TEMPORAL_TYPES
//   "$R12"             the value numbered 12
//   "$R3:12"           the value numbered 12 in what promise 3 resolved to
//   "$P3"              promise 3
//   ["$:Name", payload]         a custom type, or one of these built-in ones:
//   ["$:Map", [key, value, ...]]  ["$:Set", [value, ...]]
//   ["$:Object", primitive]     a boxed primitive
//   ["$:null", {...}]           an object with a null prototype
//   ["$:Uint8Array", buffer]    or [buffer, byteOffset, length] for part of one
//   ["$S", length, index, value, ...]  a sparse array
//
// A root whose values are referred to with `$R` is wrapped as
// ["$G", value]. In such a root the reader numbers values as it meets
// them, starting with `value` at 0: every object (arrays, dates and so on
// included), every custom value and every string of MIN_SHARED_STRING
// characters or more. `$R` refers to one of those numbers.
//
// Every tagged array is its tag and exactly one payload, so a reviver named
// after a built-in type is given that payload, as for a custom type. The
// tagged array takes one number, for the value it stands for, and the payload
// is numbered like any other value. So the array inside ["$:Map", [...]], the
// buffer of a typed array and the object inside ["$:null", {...}] each take
// the number after their owner's.
//
// A value with promises in it is written by `stringifyAsync` as
//   ["$A", root, 2, result, 1, result, ...]
// The root and each result are roots of their own, as above: the main root
// with "$P1", "$P2" and so on where the promises were, then for each result
// the number of a promise followed by what it resolved to. Promises are
// numbered from 1 as they are found, and results come in the order the
// promises settled. Every root numbers its own values from 0. "$R3:12"
// reaches into the result of promise 3, or into the main root as "$R0:12",
// and only ever into a root that comes earlier.
//
// Without promises, the output is just the main root.

const CIRCULAR = 'Cannot stringify a circular reference when `references` is `false`';
const THENABLE = 'Cannot stringify a Promise or thenable — use stringifyAsync instead';
const PROTO = 'Cannot stringify objects with __proto__ keys';

function noop() {}

/**
 * Turn a value into a JSON string that can be parsed with `devalue.parse`
 * @param {any} value
 * @param {Record<string, (value: any) => any>} [reducers]
 * @param {StringifyOptions} [options]
 */
export function stringify(value, reducers, options) {
	return writer(value, reducers, options, false).only();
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
 * Walks a value and builds what `JSON.stringify` will be given: the value
 * itself where nothing has to change, and otherwise a copy with marked
 * values swapped in.
 * @param {any} value
 * @param {Record<string, (value: any) => any> | undefined} reducers
 * @param {StringifyOptions | undefined} options
 * @param {boolean} async whether a promise is written, rather than an error
 */
function writer(value, reducers, options, async) {
	const ops = merge_operations(defaults, options?.operations);
	const references = options?.references ?? true;

	// with the default operations the value can be read directly
	const fast = !options?.operations;

	/** @type {Array<{ tag: string, fn: (value: any) => any }>} */
	const custom = Object.entries(reducers ?? {}).map(([key, fn]) => ({ tag: `$:${key}`, fn }));

	/** @type {Map<any, number>} */
	const seen = new Map();

	/** @type {Map<string, number>} */
	const seen_strings = new Map();

	// the values on the way to the one being written, when `references` is `false`
	/** @type {any[]} */
	const stack = [];

	// how many numbered values have been written, in every root so far
	let count = 0;

	// the root being written: `count` when it began, and whether any of
	// its values is referred to
	let start = 0;
	let is_wrapped = false;

	// one entry for each root that has been written, in the order they were:
	// the main root, then what each promise resolved to. `stringify` writes its
	// one root with `only` and never adds an entry. for each, its text, the
	// number of its promise (0 for the main root), `count` when it began, and
	// whether any of its values is referred to
	/** @type {Array<{ text: string, id: number, start: number, wrapped: boolean }>} */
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

	/** @param {number} n */
	function ref(n) {
		if (n >= start) {
			is_wrapped = true;
			return '$R' + (n - start);
		}

		// `n` counts values across every root written so far, but a reference
		// counts from the start of its own root. a value in this root is "$R" and
		// its place in it, as above. a value in an earlier root also names that
		// root by its promise's number, as "$R3:12". roots are written one after
		// another, so their starts only go up, and the one holding `n` is the last
		// that starts at or before it. that root is then wrapped in $G, since the
		// reader only numbers the values of a wrapped root
		let low = 0;
		let high = roots.length - 1;

		while (low < high) {
			const middle = (low + high + 1) >> 1;
			if (roots[middle].start <= n) low = middle;
			else high = middle - 1;
		}

		const root = roots[low];
		root.wrapped = true;
		return '$R' + root.id + ':' + (n - root.start);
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
		start = count;
		is_wrapped = false;
		current = id;
		root_values[id] = thing;

		stack.length = 0;
		if (ancestors !== null) for (let i = 0; i < ancestors.length; i += 1) stack.push(ancestors[i]);

		/** @type {string} */
		let text;

		try {
			// turned into text straight away, so that nothing is read again later
			text = JSON.stringify(w(thing));
		} catch (e) {
			throw fail(e);
		}

		roots.push({ text: splice(text), id, start, wrapped: is_wrapped });
	}

	/** Writes `value`, which has no promises in it, as the only root */
	function only() {
		/** @type {string} */
		let text;

		try {
			text = JSON.stringify(w(value));
		} catch (e) {
			throw fail(e);
		}

		text = splice(text);
		return is_wrapped ? '["$G",' + text + ']' : text;
	}

	/** Resolves when every promise found has settled and been written */
	function settled() {
		return outstanding === 0 ? undefined : done;
	}

	/** @param {string} s */
	function string(s) {
		if (references && s.length >= MIN_SHARED_STRING) {
			const n = seen_strings.get(s);
			if (n !== undefined) return ref(n);
			seen_strings.set(s, count++);
		}

		return s.charCodeAt(0) === DOLLAR ? '$' + s : s;
	}

	/**
	 * Walks a child that is not on one of the fast paths, with its key on the path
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

			if (child === undefined && !Object.hasOwn(thing, i)) {
				return holey(thing, out === thing ? thing.slice(0, i) : out, i);
			}

			/** @type {any} */
			let replaced;

			// this is `at` written out: calling it for every element is measurably
			// slower, by up to a quarter on Bun
			try {
				replaced = w(child);
			} catch (e) {
				if (failing) trail.push(i);
				throw e;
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

		// a hole ends this and hands over to `holey`
		let first_hole = 0;
		while (first_hole < length && ops.hasOwn(thing, first_hole)) first_hole += 1;

		/** @type {any[]} */
		const out = [];
		for (let i = 0; i < first_hole; i += 1) out.push(at(i, ops.get(thing, i)));

		return first_hole < length ? holey(thing, out, first_hole) : out;
	}

	/**
	 * Called at the first hole in an array. Either every hole is written as
	 * `"$h"`, or only the populated indices are written. Only the second
	 * avoids visiting every index, which matters for e.g. `array[1000000] = 1`
	 * @param {any} thing
	 * @param {any[]} done what was written for the indices before `start`
	 * @param {number} start
	 * @returns {any}
	 */
	function holey(thing, done, start) {
		const length = ops.lengthOf(thing);
		const populated = ops.indicesOf(thing);
		const digits = String(length).length;

		// a hole costs `"$h",`. the sparse form costs `"$S",` and the length, then an index per value
		const hole_cost = (length - populated.length) * 5;
		const sparse_cost = 6 + digits + populated.length * (digits + 1);

		if (hole_cost > sparse_cost) {
			// index, value, index, value
			const out = ['$S', length];

			for (let i = 0; i < populated.length; i += 1) {
				const key = populated[i];
				const index = +key;
				out.push(index, index < start ? done[index] : at(index, ops.get(thing, key)));
			}

			return out;
		}

		for (let i = start; i < length; i += 1) {
			done.push(ops.hasOwn(thing, i) ? at(i, ops.get(thing, i)) : '$h');
		}

		return done;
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
				if (n !== undefined) return ref(n);
			} else {
				for (let i = stack.length - 1; i >= 0; i -= 1) {
					if (stack[i] === id) error(CIRCULAR, thing);
				}
			}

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

		if (references) seen.set(id, count++);
		else stack.push(id);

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
					out = ['$:Object', w(ops.unbox(thing))];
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

				case 'RegExp': {
					const { source, flags } = ops.regExpInfo(thing);
					out = '$X' + flags + '/' + source;
					break;
				}

				case 'Array':
					out = array(thing);
					break;

				case 'Set': {
					// like a custom type, a Set is its tag and one payload: here an
					// array of its values, which takes a number of its own
					if (references) count += 1;

					const values = [];
					for (const value of ops.valuesOf(thing)) values.push(w(value));

					out = ['$:Set', values];
					break;
				}

				case 'Map': {
					// the payload is [key, value, key, value, ...], numbered as for a Set
					if (references) count += 1;

					const entries = [];

					for (const [key, value] of ops.entriesOf(thing)) {
						try {
							entries.push(w(key), w(value));
						} catch (e) {
							if (failing) trail.push(key, MAP_KEY);
							throw e;
						}
					}

					out = ['$:Map', entries];
					break;
				}

				case 'ArrayBuffer':
					out = '$B-' + (base64.push('$B' + encode64(ops.toArrayBuffer(thing))) - 1);
					break;

				default: {
					if (VIEW_TYPES.has(tag)) {
						const info = ops.viewInfo(thing);

						if (info.byteLength === info.bufferByteLength) {
							out = ['$:' + tag, w(info.buffer)];
						} else {
							// a view of part of its buffer has [buffer, byteOffset, length] as
							// its payload, and that array takes a number of its own
							if (references) count += 1;

							const length = tag === 'DataView' ? info.byteLength : info.length;
							out = ['$:' + tag, [w(info.buffer), info.byteOffset, length]];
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

					// what follows the tag in a tagged array is numbered like any
					// other value, so the object in ["$:null", {...}] takes a number
					// too. a reviver named `null` then counts as the built-in does
					if (references && shape.kind === 'null-proto') count += 1;

					out = object(thing, shape.keys);

					if (shape.kind === 'null-proto') out = ['$:null', out];
				}
			}
		}

		if (!references) stack.pop();
		return out;
	}

	function finish() {
		/** @param {{ text: string, wrapped: boolean }} root */
		const wrap = (root) => (root.wrapped ? '["$G",' + root.text + ']' : root.text);

		let out = wrap(roots[0]);

		if (roots.length > 1) {
			out = '["$A",' + out;
			for (let i = 1; i < roots.length; i += 1) out += ',' + roots[i].id + ',' + wrap(roots[i]);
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

	return { write, only, settled, finish };
}
