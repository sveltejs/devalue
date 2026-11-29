import { describe, expect, test } from 'vitest';
import { parse } from '../src/index.js';

describe('parse', () => {
	test('accepts sentinel constants in a value position', () => {
		expect(parse('[{"a":-1}]').a).toBe(undefined);
		expect(parse('[{"a":-3}]').a).toBeNaN();
	});

	test('rejects an out-of-range positive index', () => {
		expect(() => parse('[{"a":9}]')).toThrow('Invalid input');
	});

	test('rejects a negative index that is not a sentinel', () => {
		expect(() => parse('[{"a":-8}]')).toThrow('Invalid input');
		expect(() => parse('[{"a":-99}]')).toThrow('Invalid input');
	});
});
