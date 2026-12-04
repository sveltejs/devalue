import { describe, test, expect, vi } from 'vitest';
import { get_name, stringify_string, valid_array_indices } from './utils.js';

describe('valid_array_indices', () => {
	test('returns all indices for a normal dense array', () => {
		const arr = ['a', 'b', 'c'];
		expect(valid_array_indices(arr)).toEqual(['0', '1', '2']);
	});

	test('returns empty array for an empty array', () => {
		expect(valid_array_indices([])).toEqual([]);
	});

	test('returns populated indices for a sparse array', () => {
		const arr = [, 'b', ,];
		expect(valid_array_indices(arr)).toEqual(['1']);
	});

	test('strips non-numeric properties from a dense array', () => {
		const arr = ['a', 'b'];
		arr.foo = 'x';
		arr.bar = 42;
		expect(valid_array_indices(arr)).toEqual(['0', '1']);
	});

	test('strips non-numeric properties from a very sparse array', () => {
		const arr = [];
		arr[1_000_000] = 'x';
		arr.foo = 'should be ignored';
		expect(valid_array_indices(arr)).toEqual(['1000000']);
	});

	test('returns empty array when only non-numeric properties exist', () => {
		const arr = [];
		arr.foo = 'x';
		arr.bar = 42;
		expect(valid_array_indices(arr)).toEqual([]);
	});

	test('handles multiple non-numeric properties after indices', () => {
		const arr = [1, 2, 3];
		arr.a = 'x';
		arr.b = 'y';
		arr.c = 'z';
		expect(valid_array_indices(arr)).toEqual(['0', '1', '2']);
	});

	test('handles a single-element array with non-numeric property', () => {
		const arr = ['only'];
		arr.extra = true;
		expect(valid_array_indices(arr)).toEqual(['0']);
	});

	test('handles array properties pretending to be indices', () => {
		const arr = ['a', 'b'];
		arr[-1] = 'negative index';
		arr[2 ** 32 - 1] = 'too large index';
		expect(valid_array_indices(arr)).toEqual(['0', '1']);
	});
});

describe('stringify_string', () => {
	test.each(['\ud800', 'a\ud800b', '\udfff', 'x\udbff', '\udc00y', '\ud800\ud800\udc00'])(
		'escapes unpaired surrogates so output survives UTF-8 transport (%j)',
		(value) => {
			const source = stringify_string(value);
			expect(source.isWellFormed(), source).toBe(true);
			const encoded = new TextDecoder().decode(new TextEncoder().encode(source));
			expect((0, eval)(encoded)).toBe(value);
		}
	);

	test('escapes `<` and line/paragraph separators alongside JSON escapes', () => {
		const value = '<\u2028"\\\n\t\u0001\u2029>\ud800';
		const source = stringify_string(value);
		expect(source).toBe('"\\u003C\\u2028\\"\\\\\\n\\t\\u0001\\u2029>\\ud800"');
		expect((0, eval)(source)).toBe(value);
	});

	test('leaves characters JSON.stringify leaves raw untouched', () => {
		// `/`, DEL, non-ASCII and `>` all pass through on the escaping path too
		expect(stringify_string('"a/b\u007f\u00e9>c')).toBe('"\\"a/b\u007f\u00e9>c"');
	});

	test('leaves well-formed surrogate pairs untouched', () => {
		expect(stringify_string('\ud83d\ude00')).toBe('"\ud83d\ude00"');
		expect((0, eval)(stringify_string('a\ud83d\ude00b'))).toBe('a\ud83d\ude00b');
	});

	test('still escapes around well-formed surrogate pairs', () => {
		// a pair next to an unpaired surrogate: only the unpaired one is escaped
		expect(stringify_string('\ud83d\ude00\ud800')).toBe('"\ud83d\ude00\\ud800"');
		expect(stringify_string('\udc00\ud83d\ude00')).toBe('"\\udc00\ud83d\ude00"');
		// a pair next to characters that are always escaped
		expect(stringify_string('<\ud83d\ude00"\n')).toBe('"\\u003C\ud83d\ude00\\"\\n"');
	});
});

describe('stringify_string without String.prototype.isWellFormed', () => {
	// `isWellFormed` is ES2024 (Node 20, Chrome 111), so it is missing in
	// Node 18 and in browsers such as Chrome 109
	test('falls back to escaping only unpaired surrogates', async () => {
		const descriptor = Object.getOwnPropertyDescriptor(String.prototype, 'isWellFormed');
		// @ts-expect-error simulate an engine without the method
		delete String.prototype.isWellFormed;

		try {
			vi.resetModules();
			const { stringify_string } = await import('./utils.js');

			expect(stringify_string('hello')).toBe('"hello"');
			expect(stringify_string('\ud83d\ude00')).toBe('"\ud83d\ude00"');
			expect(stringify_string('a\ud800b')).toBe('"a\\ud800b"');
			expect(stringify_string('\udc00\ud83d\ude00')).toBe('"\\udc00\ud83d\ude00"');
			expect(stringify_string('<\ud83d\ude00"')).toBe('"\\u003C\ud83d\ude00\\""');
		} finally {
			if (descriptor) Object.defineProperty(String.prototype, 'isWellFormed', descriptor);
			vi.resetModules();
		}
	});
});

describe('get_name', () => {
	/**
	 * Returns the index that `get_name` turns into `name`, unless `name` is reserved
	 * @param {string} name
	 */
	function index_of(name) {
		const chars = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ_$';
		let index = 0;
		for (const char of name) index = index * chars.length + chars.indexOf(char) + 1;
		return index - 1;
	}

	test.each([
		'NaN',
		'Map',
		'Set',
		'URL',
		'Date',
		'eval',
		'null',
		'true',
		'Array',
		'false',
		'Object',
		'RegExp',
		'public',
		'static'
	])('does not generate `%s`', (name) => {
		expect(get_name(index_of(name))).toBe(`${name}0`);
	});
});
