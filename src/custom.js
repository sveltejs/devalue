// Regular expressions are not supported by default: a pattern is code, and
// running one from an untrusted source can tie up the process. These helpers
// add them back as an ordinary custom type, under the name `RegExp`.

const to_string = Object.prototype.toString;

/** @param {any} value */
function is_regexp(value) {
	return to_string.call(value) === '[object RegExp]';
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
