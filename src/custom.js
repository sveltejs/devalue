// Regular expressions and sparse arrays are not supported by default: they
// have repeatedly been a source of security problems and are rare in
// application data. These helpers add them back as ordinary custom types,
// under the names `RegExp` and `SparseArray`.

import { MAX_ARRAY_INDEX } from './constants.js';
import { is_valid_array_index, valid_array_indices } from './utils.js';

const to_string = Object.prototype.toString;

/** @param {any} value */
function is_regexp(value) {
	return to_string.call(value) === '[object RegExp]';
}

/**
 * The populated indices of an array with holes, or `undefined` if it has none
 * @param {any} value
 */
function holes(value) {
	if (!Array.isArray(value)) return;

	for (let i = 0; i < value.length; i += 1) {
		// reading `value[i]` would run a getter inherited from the prototype
		if (!Object.hasOwn(value, i)) return valid_array_indices(value);
	}
}

/**
 * `uneval` replacer for regular expressions
 * @param {any} value
 * @param {import('./types.js').JavaScriptTag} js
 */
export function regexp_replacer(value, js) {
	if (!is_regexp(value)) return;
	return value.flags
		? js`new RegExp(${value.source},${value.flags})`
		: js`new RegExp(${value.source})`;
}

/**
 * Reducer for regular expressions. The payload is `[source, flags]`
 * @param {any} value
 */
export function regexp_reducer(value) {
	return is_regexp(value) && [value.source, value.flags];
}

/**
 * Reviver for regular expressions
 * @param {[string, string]} payload
 */
export function regexp_reviver([source, flags]) {
	return new RegExp(source, flags);
}

/**
 * `uneval` replacer for arrays with holes
 * @param {any} value
 * @param {import('./types.js').JavaScriptTag} js
 */
export function sparse_array_replacer(value, js) {
	const indices = holes(value);
	if (!indices) return;

	/** @type {Record<string, any>} */
	const entries = {};
	for (const key of indices) {
		// the entries are written before the array exists
		if (value[key] === value)
			throw new Error('Cannot stringify a sparse array that contains itself');
		entries[key] = value[key];
	}

	// an array of that length that doesn't allocate storage for it, as in `fill` below
	return js`Object.assign((function(a,l){a[${MAX_ARRAY_INDEX}]=0;delete a[${MAX_ARRAY_INDEX}];a.length=l;return a})([],${value.length}),${entries})`;
}

/**
 * Reducer for arrays with holes. The payload is the length, then each run of
 * set elements as its first index and its values:
 * `[length, start, [value, ...], start, [value, ...], ...]`
 * @param {any} value
 */
export function sparse_array_reducer(value) {
	const indices = holes(value);
	if (!indices) return;

	const payload = [value.length];
	/** @type {any[]} */
	let run = [];
	let next = -1;

	for (const key of indices) {
		const index = +key;
		if (index !== next) payload.push(index, (run = []));
		run.push(value[key]);
		next = index + 1;
	}

	return payload;
}

/**
 * Reviver for arrays with holes. It is two-stage, so an array can contain itself
 * @type {import('./types.js').TwoStageReviver<any[]>}
 */
export const sparse_array_reviver = {
	create: () => [],
	fill(array, payload) {
		// the length comes from the payload, so it must not allocate storage:
		// touching the largest index first makes the array a dictionary
		array[MAX_ARRAY_INDEX] = undefined;
		delete array[MAX_ARRAY_INDEX];
		array.length = payload[0];

		for (let i = 1; i < payload.length; i += 2) {
			const start = payload[i];
			const run = payload[i + 1];

			// a run's length must come from the payload's own size, not a number in it
			if (!Array.isArray(run)) throw new Error('Invalid input');

			for (let j = 0; j < run.length; j += 1) {
				// anything but an index, such as "__proto__", could set something
				// other than an element
				const index = start + j;
				if (!is_valid_array_index(index)) throw new Error('Invalid input');
				array[index] = run[j];
			}
		}
	}
};

/**
 * `uneval` replacer for both regular expressions and arrays with holes
 * @param {any} value
 * @param {import('./types.js').JavaScriptTag} js
 */
export function unsafe_replacer(value, js) {
	return regexp_replacer(value, js) || sparse_array_replacer(value, js);
}

/** Reducers for both regular expressions and arrays with holes */
export const unsafe_reducers = /* @__PURE__ */ Object.freeze({
	RegExp: regexp_reducer,
	SparseArray: sparse_array_reducer
});

/** Revivers for both regular expressions and arrays with holes */
export const unsafe_revivers = /* @__PURE__ */ Object.freeze({
	RegExp: regexp_reviver,
	SparseArray: sparse_array_reviver
});
