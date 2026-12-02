import { describe, expect, test } from 'vitest';
import { DevalueError, parse, stringify, stringifyAsync, unflatten } from '../src/index.js';

const strict = { references: false };

describe('stringify with references: false', () => {
	test('writes a shared object out each time', () => {
		const shared = { a: 1 };
		const value = { x: shared, y: shared };

		expect(stringify(value)).toBe('["$G",{"x":{"a":1},"y":"$R1"}]');
		expect(stringify(value, undefined, strict)).toBe('{"x":{"a":1},"y":{"a":1}}');

		const result = parse(stringify(value, undefined, strict), undefined, strict);
		expect(result).toEqual(value);
		expect(result.x).not.toBe(result.y);
	});

	test('writes a repeated long string out each time', () => {
		const long = 'x'.repeat(40);

		expect(stringify([long, long])).toBe(`["$G",["${long}","$R1"]]`);
		expect(stringify([long, long], undefined, strict)).toBe(`["${long}","${long}"]`);
	});

	test('copies a buffer shared between views', () => {
		const buffer = new ArrayBuffer(4);
		const value = [new Uint8Array(buffer), new Uint8Array(buffer, 1, 2)];

		const result = parse(stringify(value, undefined, strict), undefined, strict);
		expect(result).toEqual(value);
		expect(result[0].buffer).not.toBe(result[1].buffer);
	});

	test('round-trips built-in types', () => {
		const value = {
			date: new Date(0),
			regexp: /ab+c/gi,
			set: new Set([1, 'a']),
			map: new Map([[{ k: 1 }, [1, 2]]]),
			big: 1n,
			boxed: Object(1n),
			nested: [[[undefined, NaN, -0]]]
		};

		expect(parse(stringify(value, undefined, strict), undefined, strict)).toEqual(value);
	});

	test('throws on a cycle', () => {
		const value = { a: { b: {} } };
		value.a.b.c = value.a;

		let error;
		try {
			stringify(value, undefined, strict);
		} catch (e) {
			error = e;
		}

		expect(error).toBeInstanceOf(DevalueError);
		expect(error.message).toMatch(/circular reference/);
		expect(error.path).toBe('.a.b.c');
	});

	class Box {
		constructor(value) {
			this.value = value;
		}
	}

	const box_reducers = { Box: (v) => v instanceof Box && v.value };

	test('throws on a cycle through a custom reducer', () => {
		const box = new Box(null);
		box.value = [box];

		expect(() => stringify(box, box_reducers, strict)).toThrow(/circular reference/);
	});

	test.each([{ options: strict }, { options: undefined }])(
		'throws on a reducer that returns its own primitive input ($options)',
		({ options }) => {
			const reducers = { Same: (v) => typeof v === 'string' && v };
			expect(() => stringify('x', reducers, options)).toThrow(/circular reference/);
		}
	);

	test('writes a shared custom value out each time', () => {
		const shared = new Box(1);
		const json = stringify([shared, shared], box_reducers, strict);
		const result = parse(json, { Box: (v) => new Box(v) }, strict);
		expect(result).toEqual([new Box(1), new Box(1)]);
		expect(result[0]).not.toBe(result[1]);
	});

	test('stringifyAsync throws on a cycle through a promise', async () => {
		const value = {};
		value.p = Promise.resolve(value);

		await expect(stringifyAsync(value, undefined, strict)).rejects.toThrow(/circular reference/);
	});

	test('stringifyAsync writes what a shared promise resolved to once for each place', async () => {
		const p = Promise.resolve({ a: 1 });
		const json = await stringifyAsync([p, p], undefined, strict);

		expect(json).toBe('["$A",["$P1","$P2"],1,{"a":1},2,{"a":1}]');

		const result = parse(json, undefined, strict);
		expect(result[0]).not.toBe(result[1]);
		expect(await result[0]).toEqual({ a: 1 });
		expect(await result[1]).toEqual({ a: 1 });
		expect(await result[0]).not.toBe(await result[1]);
	});

	test('stringifyAsync writes a value shared with a promise out each time', async () => {
		const shared = { a: 1 };
		const json = await stringifyAsync({ p: Promise.resolve([shared]), shared }, undefined, strict);

		expect(json).toBe('["$A",{"p":"$P1","shared":{"a":1}},1,[{"a":1}]]');

		const result = parse(json, undefined, strict);
		expect((await result.p)[0]).not.toBe(result.shared);
	});
});

describe('parse with references: false', () => {
	const message = 'Cannot parse a repeated reference when `references` is `false`';

	test('rejects the same promise in two places', () => {
		const json = '["$A",["$P1","$P1"],1,{"a":1}]';

		const shared = parse(json);
		expect(shared[0]).toBe(shared[1]);

		expect(() => parse(json, undefined, strict)).toThrow(message);
		expect(() => unflatten(JSON.parse(json), undefined, strict)).toThrow(message);
	});

	test('rejects a result with references', () => {
		const json = '["$A",{"a":1,"p":"$P1"},1,["$G",[{},"$R1"]]]';

		expect(() => parse(json, undefined, strict)).toThrow(message);
		expect(() => unflatten(JSON.parse(json), undefined, strict)).toThrow(message);
	});

	test('rejects a reference into another payload', () => {
		expect(() => parse('["$A",{"a":{},"p":"$P1"},1,["$R0:1"]]', undefined, strict)).toThrow(
			'Invalid input'
		);
		expect(() => parse('["$A",["$G",{"a":{},"p":"$P1"}],1,["$R0:1"]]', undefined, strict)).toThrow(
			message
		);
	});

	test('rejects a shared object', () => {
		const shared = { a: 1 };
		const json = stringify({ x: shared, y: shared });

		expect(() => parse(json, undefined, strict)).toThrow(message);
	});

	test('rejects a shared string', () => {
		const long = 'x'.repeat(40);
		expect(() => parse(stringify([long, long]), undefined, strict)).toThrow(message);
	});

	test('rejects a shared buffer', () => {
		const buffer = new ArrayBuffer(4);
		const json = stringify([new Uint8Array(buffer), new Uint8Array(buffer)]);

		expect(() => parse(json, undefined, strict)).toThrow(message);
	});

	test('rejects cycles', () => {
		const value = {};
		value.self = value;

		expect(() => parse(stringify(value), undefined, strict)).toThrow(message);
	});

	test('rejects a graph payload before reading it', () => {
		// no reference in sight, but the payload says it may hold some
		expect(() => parse('["$G",{"a":1}]', undefined, strict)).toThrow(message);
	});

	test('rejects a reference in a payload that is not wrapped', () => {
		expect(() => parse('[{"a":1},"$R1"]', undefined, strict)).toThrow('Invalid input');
		expect(() => parse('[{"a":1},"$R1"]')).toThrow('Invalid input');
	});

	test('rejects an exponential payload without building it', () => {
		// every array holds the previous one twice: 2^levels paths in a small payload
		const levels = 1000;
		const arrays = ['["x"]'];
		for (let i = 1; i <= levels; i += 1) arrays.push(`["$R${i}","$R${i}"]`);
		const json = `["$G",[${arrays.join(',')}]]`;

		const start = performance.now();
		expect(() => parse(json, undefined, strict)).toThrow(message);
		expect(performance.now() - start).toBeLessThan(100);

		// the default does build it, as one array per level
		const result = parse(json);
		expect(result).toHaveLength(levels + 1);
		expect(result[levels][0]).toBe(result[levels][1]);
		expect(result[levels][0]).toBe(result[levels - 1]);
	});

	test('accepts marked values that repeat', () => {
		const value = [undefined, undefined, NaN, NaN, -0, -0, new Date(0), new Date(0)];
		const json = stringify(value, undefined, strict);

		expect(json).toBe('["$u","$u","$N","$N","$z","$z","$D0","$D0"]');
		expect(parse(json, undefined, strict)).toEqual(value);
	});

	test('unflatten applies the same rule', () => {
		expect(() => unflatten(['$G', { a: 1 }], undefined, strict)).toThrow(message);
		expect(unflatten({ a: 1 }, undefined, strict)).toEqual({ a: 1 });
	});

	test('the result shares nothing', () => {
		const shared = { list: [1, 2], when: new Date(0) };
		const result = parse(
			stringify({ a: shared, b: shared, c: [shared] }, undefined, strict),
			undefined,
			strict
		);

		const seen = new Set();
		(function walk(value) {
			if (value === null || typeof value !== 'object') return;
			expect(seen.has(value)).toBe(false);
			seen.add(value);
			for (const key of Object.keys(value)) walk(value[key]);
		})(result);

		expect(seen.size).toBe(11);
	});

	test('the default still allows references', () => {
		const shared = { a: 1 };
		const result = parse(stringify({ x: shared, y: shared }));

		expect(result.x).toBe(result.y);
	});
});
