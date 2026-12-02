import { decode64 } from './base64.js';
import { MIN_SHARED_STRING, TEMPORAL_TYPES, VIEW_TYPES } from './constants.js';
import { default_parse_operations as defaults, merge_operations } from './operations.js';
import { is_valid_array_index, is_valid_array_len } from './utils.js';

// see stringify.js for a description of the payload

const PROTO = 'Cannot parse an object with a `__proto__` property';
const REPEATED = 'Cannot parse a repeated reference when `references` is `false`';

/** @returns {never} */
function invalid() {
	throw new Error('Invalid input');
}

/**
 * The number written in `s` from `start` up to `end`. It has to be plain
 * digits with no leading zero, which is also the fastest thing to read
 * @param {string} s
 * @param {number} start
 * @param {number} end
 * @returns {number} -1 if there is no such number
 */
function digits(s, start, end) {
	// no digits at all, or a leading zero
	if (start >= end || (end - start > 1 && s.charCodeAt(start) === 48)) return -1;

	let n = 0;

	for (let i = start; i < end; i += 1) {
		const digit = s.charCodeAt(i) - 48;
		if (digit < 0 || digit > 9) return -1;
		n = n * 10 + digit;
	}

	return n;
}

/**
 * Revive a value serialized with `devalue.stringify`
 * @param {string} serialized
 * @param {Record<string, (value: any) => any>} [revivers]
 * @param {import('./types.js').ParseOptions} [options]
 */
export function parse(serialized, revivers, options) {
	return revive(JSON.parse(serialized), revivers, options, false);
}

/**
 * Revive a value that was serialized with `devalue.stringify` and has
 * already been through `JSON.parse`.
 * @param {any} parsed
 * @param {Record<string, (value: any) => any>} [revivers]
 * @param {import('./types.js').ParseOptions} [options]
 */
export function unflatten(parsed, revivers, options) {
	return revive(parsed, revivers, options, true);
}

/**
 * @param {any} payload
 * @param {Record<string, (value: any) => any> | undefined} revivers
 * @param {import('./types.js').ParseOptions | undefined} options
 * @param {boolean} copy whether to copy containers. If `false`, `revive` may modify `payload` or any of its children
 */
function revive(payload, revivers, options, copy) {
	const strict = (options?.references ?? true) === false;

	// a value with promises in it is ["$A", root, 2, result, 1, result, ...],
	// where each result follows the number of the promise it belongs to
	const sections = Array.isArray(payload) && payload[0] === '$A' ? payload : null;
	if (sections !== null && sections.length % 2 !== 0) invalid();

	/** @type {import('./types.js').ParseOperations} */
	const ops = merge_operations(defaults, options?.operations);

	// if the operations for plain arrays and objects are the defaults, revive
	// them in place (or a copy of them, if `copy`) instead of rebuilding them
	const in_place =
		ops.createArray === defaults.createArray &&
		ops.createObject === defaults.createObject &&
		ops.set === defaults.set &&
		ops.fromPrimitive === defaults.fromPrimitive;

	// A root wrapped as ["$G", value] can contain references such as "$R3",
	// which means "the fourth value in this root that was given a number".
	// Which values get a number is described at the top of stringify.js. The
	// next two variables describe the root being read, and `read` resets
	// them at the start of each one.

	// every value given a number so far, so `values[3]` is what "$R3" means.
	// null if the root isn't wrapped, since it then has no references
	/** @type {any[] | null} */
	let values = null;

	// custom values such as ["$:Vector", ...] whose reviver hasn't run yet,
	// because their payload is still being read, by number. a reference to one
	// of these is a cycle through a custom type, which `reference` handles
	/** @type {Map<number, (value: any) => any> | null} */
	let unrevived = null;

	// A value with promises in it is ["$A", root, id, result, id, result, ...].
	// The root and each result are roots of their own, and each numbers its
	// values from 0. A reference into another root names it: "$R3:12" is value
	// 12 of what promise 3 resolved to, and "$R0:12" is value 12 of the main
	// root. So when a root has been read, `read` saves its `values` here, under
	// the number of its promise, or 0 for the main root. null if there are no
	// promises
	/** @type {Map<number, any[]> | null} */
	const roots = sections === null ? null : new Map();

	// one entry for each promise, by its number in "$P3". `placed` is whether
	// the promise has been put into the value, and `settled` whether it has
	// been resolved with its result. one that never settles is an error, since
	// whoever awaits it would wait forever
	/** @type {Map<number, { promise: any, resolve: (value: any) => void, placed: boolean, settled: boolean }>} */
	const promises = sections === null ? /** @type {any} */ (null) : new Map();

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
	 * A custom reviver named after a built-in type that is written as text takes
	 * over that type. It is given what the text stands for: the time for a Date,
	 * `[source, flags]` for a RegExp, and the text itself otherwise
	 * @param {string} name
	 */
	function shadow(name) {
		return revivers && Object.hasOwn(revivers, name) ? revivers[name] : undefined;
	}

	const date_reviver = shadow('Date');
	const regexp_reviver = shadow('RegExp');
	const bigint_reviver = shadow('BigInt');
	const buffer_reviver = shadow('ArrayBuffer');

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
	 * The root that a reference such as `"$R3:12"` names, which here is what
	 * promise 3 resolved to. undefined if there is no such root
	 * @param {string} s
	 */
	function named_root(s) {
		const colon = s.indexOf(':', 2);
		return colon === -1 || roots === null ? undefined : roots.get(digits(s, 2, colon));
	}

	/**
	 * The number of the value that a reference such as `"$R3:12"` names
	 * within its root, which here is 12. -1 if it isn't a number
	 * @param {string} s
	 */
	function named_index(s) {
		return digits(s, s.indexOf(':', 2) + 1, s.length);
	}

	/**
	 * @param {string} s
	 * @returns {any}
	 */
	function reference(s) {
		const n = digits(s, 2, s.length);

		if (n === -1) {
			// not a plain number, so it has to be "$R3:12", a value in another root
			const target = named_root(s);
			if (target === undefined) invalid();

			const i = named_index(s);
			if (i === -1 || i >= target.length) invalid();

			return target[i];
		}

		if (values === null || n >= values.length) invalid();

		const reviver = unrevived?.get(n);

		if (reviver) {
			// a custom value that refers to itself from inside its own payload.
			// the payload is the next numbered value. if it exists the reviver
			// is called early, with the payload as it is so far, and is called
			// again once the payload is complete
			if (n + 1 >= values.length || unrevived?.has(n + 1)) {
				throw new Error('Invalid circular reference');
			}

			unrevived?.delete(n);
			return (values[n] = reviver(values[n + 1]));
		}

		return values[n];
	}

	/** @param {number} id */
	function promise_entry(id) {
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
		if (sections === null || id < 1) invalid();

		const entry = promise_entry(id);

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
	 * A URL, URLSearchParams or Temporal value
	 * @param {import('./types.js').StringValueTag} tag
	 * @param {string} value
	 */
	function text(tag, value) {
		const reviver = shadow(tag);
		return reviver ? reviver(value) : ops.fromStringValue(tag, value);
	}

	/**
	 * @param {string} s
	 * @returns {any}
	 */
	function string(s) {
		if (s.charCodeAt(0) !== /* $ */ 36) return user_string(s);

		switch (s.charCodeAt(1)) {
			// $
			case 36:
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
				if (bigint_reviver) return bigint_reviver(s.slice(2));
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
				if (date_reviver) return register(date_reviver(time));
				return register(ops.fromTime(time));
			}

			// X
			case 88: {
				const slash = s.indexOf('/', 2);
				if (slash === -1) invalid();

				const source = s.slice(slash + 1);
				const flags = s.slice(2, slash);
				if (regexp_reviver) return register(regexp_reviver([source, flags]));

				return register(ops.fromRegExpInfo(source, flags || undefined));
			}

			// B
			case 66:
				if (buffer_reviver) return register(buffer_reviver(s.slice(2)));
				return register(ops.fromArrayBuffer(decode64(s.slice(2))));

			// U
			case 85:
				return register(text('URL', s.slice(2)));

			// Q
			case 81:
				return register(text('URLSearchParams', s.slice(2)));

			// T
			case 84: {
				const tag = TEMPORAL_TYPES[s.charCodeAt(2) - 48];
				if (tag === undefined) invalid();
				return register(text(/** @type {import('./types.js').StringValueTag} */ (tag), s.slice(3)));
			}
		}

		invalid();
	}

	/**
	 * @param {any} v
	 * @param {boolean} [fresh] build a new array or object even when reviving in place
	 * @returns {any}
	 */
	function build(v, fresh) {
		if (typeof v === 'string') return string(v);
		if (v === null || typeof v !== 'object') return ops.fromPrimitive(v);
		return Array.isArray(v) ? array(v, fresh) : object(v, fresh);
	}

	/**
	 * @param {any[]} v
	 * @param {boolean} [fresh] build a new array even when reviving in place
	 * @returns {any}
	 */
	function array(v, fresh) {
		const first = v[0];

		if (typeof first === 'string' && first.charCodeAt(0) === 36) {
			if (first.charCodeAt(1) === 58) return tagged(v, first.slice(2));
			if (first === '$S') return sparse(v);
		}

		if (in_place && !fresh) {
			if (copy) v = v.slice();
			if (values !== null) values.push(v);

			// the same as `field`, which is too slow to call for every element
			for (let i = 0; i < v.length; i += 1) {
				const child = v[i];

				if (typeof child === 'string') {
					if (child.charCodeAt(0) === 36) {
						if (child === '$h') delete v[i];
						else v[i] = string(child);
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

		for (let i = 0; i < v.length; i += 1) {
			const child = v[i];
			if (child !== '$h') ops.set(out, i, build(child));
		}

		return out;
	}

	/**
	 * `["$S", length, index, value, ...]`
	 * @param {any[]} v
	 */
	function sparse(v) {
		const length = v[1];

		if (!is_valid_array_len(length)) invalid();

		// `length` comes from the input rather than being bounded by it, so
		// `createSparseArray` is responsible for not allocating storage
		// proportional to it.
		const out = register(ops.createSparseArray(length));

		for (let i = 2; i < v.length; i += 2) {
			// anything but an index, such as "__proto__", could set something
			// other than an element
			const index = v[i];
			if (!is_valid_array_index(index)) invalid();

			ops.set(out, index, build(v[i + 1]));
		}

		return out;
	}

	/**
	 * @param {Record<string, any>} v
	 * @param {boolean} [fresh] build a new object even when reviving in place
	 * @returns {any}
	 */
	function object(v, fresh) {
		if (in_place && !fresh) {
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
			if (child.charCodeAt(0) === 36) {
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
	 * `["$:Name", ...]`
	 * @param {any[]} v
	 * @param {string} name
	 */
	function tagged(v, name) {
		if (revivers && Object.hasOwn(revivers, name)) {
			if (v.length !== 2) invalid();

			const reviver = revivers[name];

			if (values === null) return reviver(build(v[1]));

			const n = values.push(undefined) - 1;
			(unrevived ??= new Map()).set(n, reviver);

			// if the value refers to itself, its reviver is called early with
			// the payload as it is so far. a payload revived in place would
			// still hold unrevived children then, so it is built afresh, and a
			// child only appears in it once that child is complete
			const value = reviver(build(v[1], true));

			unrevived.delete(n);
			values[n] = value;

			return value;
		}

		switch (name) {
			case 'Map': {
				// [key, value, key, value, ...]
				const entries = v[1];
				if (v.length !== 2 || !Array.isArray(entries) || entries.length % 2 !== 0) invalid();

				// the Map and its array of entries each take a number, as they do
				// when a reviver named `Map` is given the array. here they are one value
				const map = register(register(ops.createMap()));

				for (let i = 0; i < entries.length; i += 2) {
					const key = build(entries[i]);
					ops.addEntry(map, key, build(entries[i + 1]));
				}

				return map;
			}

			case 'Set': {
				const members = v[1];
				if (v.length !== 2 || !Array.isArray(members)) invalid();

				// numbered as for a Map
				const set = register(register(ops.createSet()));

				for (let i = 0; i < members.length; i += 1) {
					ops.addValue(set, build(members[i]));
				}

				return set;
			}

			case 'Object': {
				if (v.length !== 2) invalid();

				// the box is numbered before the primitive inside it
				const n = values === null ? -1 : values.push(undefined) - 1;
				const boxed = ops.box(build(v[1]));
				if (values !== null) values[n] = boxed;

				return boxed;
			}

			case 'null': {
				const raw = v[1];

				if (v.length !== 2 || raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
					invalid();
				}

				const out = register(ops.createNullPrototypeObject());

				// the object after the tag takes a number of its own, as it does
				// when a reviver named `null` is given it. here they are one value
				register(out);

				return properties(out, raw);
			}
		}

		if (VIEW_TYPES.has(name)) {
			// the buffer, or [buffer, byteOffset, length] for a view of part of it
			const raw = v[1];
			const part = Array.isArray(raw);

			// `fromViewInfo` checks that the buffer really is one, since anything
			// else could make the constructor allocate a buffer of its own
			if (v.length !== 2 || (part && raw.length !== 3)) invalid();

			// the view is numbered before its buffer, and so is the array
			// holding the buffer. here the view and that array are one value
			const n = values === null ? -1 : values.push(undefined) - 1;
			if (part && values !== null) values.push(undefined);

			const view = ops.fromViewInfo(
				/** @type {import('./types.js').ViewTag} */ (name),
				build(part ? raw[0] : raw),
				part ? raw[1] : undefined,
				part ? raw[2] : undefined
			);

			if (values !== null) {
				values[n] = view;
				if (part) values[n + 1] = view;
			}

			return view;
		}

		throw new Error(`Unknown type ${name}`);
	}

	/**
	 * Reads one root: the main root, or what a promise resolved to
	 * @param {any} raw
	 * @param {number} id 0 for the main root, and otherwise the number of the promise
	 */
	function read(raw, id) {
		const graph = Array.isArray(raw) && raw[0] === '$G';

		if (graph) {
			if (raw.length !== 2) invalid();
			if (strict) throw new Error(REPEATED);
			raw = raw[1];
		}

		values = graph ? [] : null;
		unrevived = null;

		const result = build(raw);

		if (graph && roots !== null) {
			roots.set(id, /** @type {any[]} */ (values));
		}

		return result;
	}

	if (sections === null) return read(payload, 0);

	const result = read(sections[1], 0);

	for (let i = 2; i < sections.length; i += 2) {
		const id = sections[i];

		// promises are numbered from 1, so no result can stand in for the main
		// root, which is 0, or be named by something that isn't a number
		if (!Number.isInteger(id) || id < 1) invalid();

		const value = read(sections[i + 1], id);
		const entry = promise_entry(id);

		// a promise never resolves to a promise, or anything else with a `then`
		// method: resolving it with one waits for that one instead. so one
		// resolved with itself would reject with nobody watching, and two
		// resolved with each other would never settle, however they were
		// written, bare or through a box or a reviver
		if (
			value !== null &&
			(typeof value === 'object' || typeof value === 'function') &&
			typeof value.then === 'function'
		) {
			invalid();
		}

		if (!entry.settled) {
			entry.settled = true;
			entry.resolve(value);
		}
	}

	// a promise with nothing to resolve it would never settle
	for (const entry of promises.values()) if (!entry.settled) invalid();

	return result;
}
