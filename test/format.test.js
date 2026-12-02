import { describe, expect, test } from 'vitest';
import {
	defaultParseOperations,
	parse,
	stringify,
	stringifyAsync,
	unflatten,
	unsafeReducers,
	unsafeRevivers
} from '../src/index.js';
import { settle } from './settle.js';
import { through_operations } from './through-operations.js';

describe('payload', () => {
	test('plain data is written as itself', () => {
		const value = { id: 7, title: 'Hello', tags: ['news', 'featured'], draft: false, parent: null };

		expect(stringify(value)).toBe(JSON.stringify(value));
	});

	test.each([
		{ value: 42 },
		{ value: 'hi' },
		{ value: true },
		{ value: null },
		{ value: [] },
		{ value: {} }
	])('$value is its own payload', ({ value }) => {
		expect(stringify(value)).toBe(JSON.stringify(value));
		expect(parse(JSON.stringify(value))).toEqual(value);
		expect(unflatten(JSON.parse(JSON.stringify(value)))).toEqual(value);
	});

	test('a payload without references is not wrapped', () => {
		expect(stringify([{ a: 1 }, { a: 1 }])).toBe('[{"a":1},{"a":1}]');
	});

	test('a payload with references is wrapped', () => {
		const shared = { a: 1 };
		expect(stringify([shared, shared])).toBe('["$G",[{"a":1},"$R1"]]');
	});

	test.each([{ value: ['$G', 1] }, { value: ['$G', [{ a: 1 }, '$R1']] }, { value: { g: [1] } }])(
		'data that looks like the wrapper stays data: $value',
		({ value }) => {
			const json = stringify(value);

			expect(parse(json)).toEqual(value);
			expect(parse(json, undefined, { references: false })).toEqual(value);
		}
	);

	test('values are numbered in the order they are written', () => {
		const a = { name: 'a' };
		const b = new Date(0);
		const c = [a];

		// 0 is the root, 1 is `a`, 2 is `b`, 3 is `c`
		expect(stringify({ a, b, c, again: [a, b, c] })).toBe(
			'["$G",{"a":{"name":"a"},"b":"$D0","c":["$R1"],"again":["$R1","$R2","$R3"]}]'
		);
	});

	test('integer keys are written first, which is the order values are numbered in', () => {
		const first = { n: 1 };
		const second = { n: 2 };
		const value = { b: first, 1: second, again: [first, second] };

		const json = stringify(value);
		expect(json).toBe('["$G",{"1":{"n":2},"b":{"n":1},"again":["$R2","$R1"]}]');

		const result = parse(json);
		expect(result.again[0]).toBe(result.b);
		expect(result.again[1]).toBe(result[1]);
	});

	test.each([
		{ length: 31, shared: false },
		{ length: 32, shared: true }
	])('a repeated string of $length characters is shared: $shared', ({ length, shared }) => {
		const string = 'x'.repeat(length);
		const json = stringify([string, string]);

		expect(json.includes('$R')).toBe(shared);
		expect(parse(json)).toEqual([string, string]);
	});

	test('a repeated string that starts with $ is shared in its escaped form', () => {
		const string = '$' + 'x'.repeat(40);
		const json = stringify({ a: string, b: string });

		expect(json).toBe(`["$G",{"a":"$${string}","b":"$R1"}]`);
		expect(parse(json)).toEqual({ a: string, b: string });
	});
});

describe('strings that look like markers', () => {
	const lookalikes = [
		'$',
		'$$',
		'$u',
		'$h',
		'$N',
		'$n1',
		'$D0',
		'$R0',
		'$R1',
		'$S',
		'$:Map',
		'$:Custom',
		'$Xg/a',
		'$BAQID'
	];

	test.each(lookalikes.map((string) => ({ string })))('$string as a value', ({ string }) => {
		const value = {
			string,
			list: [string, 1],
			set: new Set([string]),
			map: new Map([[string, 1]])
		};
		const json = stringify(value);

		expect(json.includes(`"$${string}"`)).toBe(true);
		expect(parse(json)).toEqual(value);
		expect(unflatten(JSON.parse(json))).toEqual(value);
		expect(parse(json, undefined, through_operations)).toEqual(value);
	});

	test.each(lookalikes.map((string) => ({ string })))('$string as a key', ({ string }) => {
		const value = { [string]: 1, nested: { [string]: [string] } };

		expect(parse(stringify(value))).toEqual(value);
	});

	test('a custom type cannot be confused with an array of strings', () => {
		const value = ['$:Custom', 'payload'];
		const revivers = { Custom: () => 'revived' };

		expect(parse(stringify(value), revivers)).toEqual(value);
	});
});

describe('reducers', () => {
	test('are not called on primitives', () => {
		/** @type {any[]} */
		const seen = [];
		const reducers = { Spy: (value) => (seen.push(value), false) };

		stringify({ s: 'text', n: 1, b: true, z: null, big: 1n, u: undefined, list: [2] }, reducers);

		expect(seen).toEqual([
			{ s: 'text', n: 1, b: true, z: null, big: 1n, u: undefined, list: [2] },
			[2]
		]);
	});

	test('are called on functions', () => {
		function greet() {}
		const json = stringify({ f: greet }, { Fn: (v) => typeof v === 'function' && v.name });

		expect(json).toBe('{"f":["$:Fn","greet"]}');
		expect(parse(json, { Fn: (name) => ({ name }) })).toEqual({ f: { name: 'greet' } });
	});

	test('a reducer that returns its own input refers to itself', () => {
		const json = stringify({}, { Same: (v) => typeof v === 'object' && v });
		expect(json).toBe('["$G",["$:Same","$R0"]]');
	});
});

describe('custom revivers named after built-in types', () => {
	test.each([
		{ name: 'Date', value: new Date(1700000000000), given: 1700000000000 },
		{ name: 'Date', value: new Date(NaN), given: NaN },
		{ name: 'BigInt', value: 123n, given: '123' },
		{ name: 'ArrayBuffer', value: new Uint8Array([1, 2, 3]).buffer, given: 'AQID' },
		{
			name: 'URL',
			value: new URL('https://example.com/a?b=1'),
			given: 'https://example.com/a?b=1'
		},
		{ name: 'URLSearchParams', value: new URLSearchParams('a=1&b=2'), given: 'a=1&b=2' }
	])('$name is given $given', ({ name, value, given }) => {
		const calls = [];
		const revivers = {
			[name]: (text) => {
				calls.push(text);
				return { revived: text };
			}
		};

		expect(parse(stringify([value]), revivers)).toEqual([{ revived: given }]);
		expect(calls).toEqual([given]);
	});

	// a tagged built-in is its tag and one payload, as a custom type is, and a
	// reviver named after it is given that payload
	const buffer = new Uint8Array([1, 2, 3, 4]).buffer;

	test.each([
		{
			name: 'Map',
			value: new Map([
				['a', 1],
				[2, 'b']
			]),
			given: ['a', 1, 2, 'b']
		},
		{ name: 'Map', value: new Map(), given: [] },
		{ name: 'Set', value: new Set(['x']), given: ['x'] },
		{ name: 'Set', value: new Set(['x', 'y']), given: ['x', 'y'] },
		{ name: 'null', value: Object.assign(Object.create(null), { a: 1 }), given: { a: 1 } },
		{ name: 'Uint8Array', value: new Uint8Array(buffer), given: buffer },
		{ name: 'Uint8Array', value: new Uint8Array(buffer, 1, 2), given: [buffer, 1, 2] },
		{ name: 'DataView', value: new DataView(buffer, 1, 2), given: [buffer, 1, 2] }
	])('a $name reviver is given the payload', ({ name, value, given }) => {
		const calls = [];
		const revivers = {
			[name]: (payload) => {
				calls.push(payload);
				return 'revived';
			}
		};

		expect(parse(stringify([value]), revivers)).toEqual(['revived']);
		expect(calls).toEqual([given]);
	});

	test('a Map that contains itself is read like a custom type that does', () => {
		const map = new Map();
		map.set('self', map);
		const json = stringify(map);

		expect(() => parse(json, { Map: (entries) => ({ entries }) })).toThrow(
			'Invalid circular reference'
		);

		const revived = parse(json, {
			Map: {
				create: () => ({ entries: null }),
				fill: (value, entries) => {
					value.entries = entries;
				}
			}
		});

		expect(revived.entries).toEqual(['self', revived]);
	});

	test('a two-stage reviver can take over a built-in written as text', () => {
		const revived = parse(stringify([new Date(5)]), {
			Date: {
				create: () => ({ time: 0 }),
				fill: (value, time) => {
					value.time = time;
				}
			}
		});

		expect(revived).toEqual([{ time: 5 }]);
	});

	// the values after a tagged built-in must keep their numbers whether or not
	// a reviver takes it over
	describe.each([
		{ name: 'parse', read: (json, revivers) => parse(json, revivers) },
		{ name: 'unflatten', read: (json, revivers) => unflatten(JSON.parse(json), revivers) },
		{
			name: 'parse with operations',
			read: (json, revivers) => parse(json, revivers, through_operations)
		}
	])('$name', ({ read }) => {
		const shared = { id: 1 };

		test.each([
			{ name: 'null', value: Object.assign(Object.create(null), { a: { b: 1 } }) },
			{ name: 'Set', value: new Set([{ member: 1 }]) },
			{ name: 'Set', value: new Set([{ member: 1 }, 'x'.repeat(32)]) },
			{ name: 'Map', value: new Map([[{ key: 1 }, { value: 1 }]]) },
			{ name: 'Object', value: Object('x'.repeat(32)) },
			{ name: 'Uint8Array', value: new Uint8Array(2) },
			{ name: 'Uint8Array', value: new Uint8Array(new ArrayBuffer(4), 1, 2) }
		])('references after a $name read with and without a reviver', ({ name, value }) => {
			const json = stringify([value, shared, shared, value]);

			const plain = read(json);
			expect(plain[2]).toBe(plain[1]);
			expect(plain[3]).toBe(plain[0]);

			const taken = read(json, { [name]: () => ({ taken: name }) });
			expect(taken[0]).toEqual({ taken: name });
			expect(taken[1]).toEqual(shared);
			expect(taken[2]).toBe(taken[1]);
			expect(taken[3]).toBe(taken[0]);
		});

		test('a custom type named null keeps its numbers too', () => {
			class Nothing {}
			const nothing = new Nothing();

			const json = stringify([nothing, shared, shared, nothing], {
				null: (value) => value instanceof Nothing && { payload: shared }
			});
			const result = read(json, { null: () => new Nothing() });

			expect(result[0]).toBeInstanceOf(Nothing);
			expect(result[1]).toEqual(shared);
			expect(result[2]).toBe(result[1]);
			expect(result[3]).toBe(result[0]);
		});
	});

	test('the object inside a null-prototype object takes a number', () => {
		const shared = { id: 1 };
		const json = stringify([Object.assign(Object.create(null), { a: 1 }), shared, shared]);

		expect(json).toBe('["$G",[["$:null",{"a":1}],{"id":1},"$R3"]]');
	});

	test('a revived value can still be referenced', () => {
		const date = new Date(0);
		const result = parse(stringify([date, date]), { Date: (time) => ({ time }) });

		expect(result[0]).toEqual({ time: 0 });
		expect(result[1]).toBe(result[0]);
	});
});

describe('dates', () => {
	test('a custom timeOf is asked for the time', () => {
		const json = stringify(new Date(0), undefined, { operations: { timeOf: () => 5 } });
		expect(json).toBe('"$D5"');
	});

	test('a custom timeOf that returns NaN writes an invalid date', () => {
		const json = stringify(new Date(0), undefined, { operations: { timeOf: () => NaN } });
		expect(json).toBe('"$D"');
	});

	test('a custom fromTime is given the time', () => {
		const from = (json) =>
			parse(json, undefined, { operations: { fromTime: (time) => ({ time }) } });

		expect(from(stringify(new Date(1700000000000)))).toEqual({ time: 1700000000000 });
		expect(from(stringify(new Date(NaN)))).toEqual({ time: NaN });
	});
});

describe('reading the value', () => {
	test('the value is never changed', () => {
		const freeze = (value) => {
			if (value !== null && typeof value === 'object') {
				for (const key of Object.keys(value)) freeze(value[key]);
				Object.freeze(value);
			}
			return value;
		};

		const shared = { when: new Date(0), missing: undefined };
		const value = freeze({ plain: { list: [1, 2, 3] }, shared, again: [shared, NaN], price: '$5' });

		expect(parse(stringify(value))).toEqual(value);
		expect(parse(stringify(value, undefined, { references: false }))).toEqual(value);
	});

	test('an array subclass is copied, so its own toJSON has no say', () => {
		class List extends Array {
			toJSON() {
				return 'hijacked';
			}
		}

		expect(stringify(List.of(1, 2, 3))).toBe('[1,2,3]');
	});

	test('non-index properties of an array are not written', () => {
		const array = Object.assign([1, 2], { extra: 'x' });

		expect(stringify(array)).toBe('[1,2]');
	});
});

class Box {
	constructor(value) {
		this.value = value;
	}
}

const box_reducers = { Box: (value) => value instanceof Box && [value.value] };
const box_revivers = { Box: ([value]) => new Box(value) };

const delay = (ms, value) => new Promise((fulfil) => setTimeout(() => fulfil(value), ms));

describe('stringifyAsync', () => {
	const readers = [
		{ name: 'parse', read: (json, revivers) => parse(json, revivers) },
		{ name: 'unflatten', read: (json, revivers) => unflatten(JSON.parse(json), revivers) },
		{
			name: 'parse with operations',
			read: (json, revivers) => parse(json, revivers, through_operations)
		}
	];

	test('a promise is written as its number, and what it resolved to after the root', async () => {
		const json = await stringifyAsync({ a: 1, user: Promise.resolve({ name: 'Ada' }), b: 2 });

		expect(json).toBe('["$A",{"a":1,"user":"$P1","b":2},1,{"name":"Ada"}]');

		const result = parse(json);
		expect(result.user).toBeInstanceOf(Promise);
		expect(await result.user).toEqual({ name: 'Ada' });
		expect(result).toEqual({ a: 1, user: result.user, b: 2 });
	});

	test('a promise at the root', async () => {
		const json = await stringifyAsync(Promise.resolve([1, 2]));

		expect(json).toBe('["$A","$P1",1,[1,2]]');
		expect(await parse(json)).toEqual([1, 2]);
	});

	test('a promise inside what another resolved to', async () => {
		const json = await stringifyAsync({ outer: Promise.resolve({ inner: Promise.resolve('x') }) });

		expect(json).toBe('["$A",{"outer":"$P1"},1,{"inner":"$P2"},2,"x"]');
		expect(await (await parse(json).outer).inner).toBe('x');
	});

	test('results are written in the order the promises settle', async () => {
		const json = await stringifyAsync({ slow: delay(20, { n: 1 }), fast: delay(1, { n: 2 }) });

		expect(json).toBe('["$A",{"slow":"$P1","fast":"$P2"},2,{"n":2},1,{"n":1}]');
	});

	test('a value with no promises is written as stringify writes it', async () => {
		const shared = { a: 1 };
		const value = [shared, shared, new Date(0), 'x'.repeat(40), 'x'.repeat(40)];

		expect(await stringifyAsync(value)).toBe(stringify(value));
	});

	test('a promise that is already settled is still a promise', async () => {
		const json = await stringifyAsync([Promise.resolve(1)]);
		expect(json).toBe('["$A",["$P1"],1,1]');
	});

	describe.each(readers)('$name', ({ read }) => {
		test.each([
			{
				name: 'beside plain data',
				make: () => ({ user: Promise.resolve({ id: 1 }), items: [1, 2] })
			},
			{ name: 'at the root', make: () => Promise.resolve([{ a: 1 }]) },
			{
				name: 'nested',
				make: () => ({ a: Promise.resolve({ b: Promise.resolve({ c: Promise.resolve(1) }) }) })
			},
			{
				name: 'inside a Map, a Set and a custom type',
				make: () => ({
					map: new Map([
						['k', Promise.resolve(1)],
						[Promise.resolve('key'), 2]
					]),
					set: new Set([Promise.resolve('a')]),
					box: new Box(Promise.resolve([1]))
				})
			},
			{
				name: 'resolving to special values',
				make: () => [Promise.resolve(undefined), Promise.resolve(-0), Promise.resolve(10n)]
			},
			{
				name: 'inside an array and an object with no prototype',
				make: () => [
					[1, 2, Promise.resolve('far')],
					Object.assign(Object.create(null), { p: Promise.resolve(1) })
				]
			},
			{ name: 'a thenable', make: () => ({ then: (fulfil) => fulfil({ from: 'a thenable' }) }) }
		])('reads back what went in: $name', async ({ make }) => {
			const result = read(await stringifyAsync(make(), box_reducers), box_revivers);

			expect(await settle(result)).toEqual(await settle(make()));
		});

		test('every promise has settled by the time the value is returned', async () => {
			const json = await stringifyAsync({ a: delay(5, 1), b: [delay(1, { c: delay(1, 2) })] });
			const result = read(json);

			// a promise that is still pending would lose this race
			const pending = Symbol();
			expect(await Promise.race([result.a, pending])).toBe(1);

			const b = await Promise.race([result.b[0], pending]);
			expect(await Promise.race([b.c, pending])).toBe(2);
		});

		test('a value met first in the root and again in a result', async () => {
			const author = { id: 1 };
			const json = await stringifyAsync({ author, post: Promise.resolve({ author }) });

			expect(json).toBe('["$A",["$G",{"author":{"id":1},"post":"$P1"}],1,{"author":"$R0:1"}]');

			const result = read(json);
			expect((await result.post).author).toBe(result.author);
		});

		test('a value met first in one result and again in another', async () => {
			const author = { id: 1 };
			const json = await stringifyAsync({ a: delay(10, { author }), b: delay(1, [author]) });

			// `b` settles first, so the value is written there
			expect(json).toBe('["$A",{"a":"$P1","b":"$P2"},2,["$G",[{"id":1}]],1,{"author":"$R2:1"}]');

			const result = read(json);
			expect((await result.a).author).toBe((await result.b)[0]);
		});

		test('references inside a result count from the start of that result', async () => {
			const one = { n: 1 };
			const two = { n: 2 };
			const json = await stringifyAsync({ one, p: Promise.resolve([two, two, one]) });

			expect(json).toBe('["$A",["$G",{"one":{"n":1},"p":"$P1"}],1,["$G",[{"n":2},"$R1","$R0:1"]]]');

			const result = read(json);
			const p = await result.p;
			expect(p[1]).toBe(p[0]);
			expect(p[2]).toBe(result.one);
		});

		test('a cycle through a promise', async () => {
			const value = { name: 'root' };
			value.self = Promise.resolve(value);

			const json = await stringifyAsync(value);
			expect(json).toBe('["$A",["$G",{"name":"root","self":"$P1"}],1,"$R0:0"]');

			const result = read(json);
			expect(await result.self).toBe(result);
		});

		test('the same promise in several places is one promise', async () => {
			const promise = Promise.resolve({ a: 1 });
			const json = await stringifyAsync({ x: promise, y: promise, z: [promise] });

			expect(json).toBe('["$A",{"x":"$P1","y":"$P1","z":["$P1"]},1,{"a":1}]');

			const result = read(json);
			expect(result.y).toBe(result.x);
			expect(result.z[0]).toBe(result.x);
		});

		test('a long string, a date and a buffer shared with a result', async () => {
			const text = 'x'.repeat(40);
			const date = new Date(5);
			const buffer = new Uint8Array([1, 2, 3, 4]).buffer;

			const json = await stringifyAsync({
				text,
				date,
				bytes: new Uint8Array(buffer),
				p: Promise.resolve([Object(text), date, new Date(5), new Uint16Array(buffer)])
			});

			expect(json).toBe(
				`["$A",["$G",{"text":"${text}","date":"$D5","bytes":["$:Uint8Array","$BAQIDBA=="],"p":"$P1"}],` +
					'1,[["$:Object","$R0:1"],"$R0:2","$D5",["$:Uint16Array","$R0:4"]]]'
			);

			const result = read(json);
			const p = await result.p;

			expect(p[0]).toEqual(Object(text));
			expect(p[1]).toBe(result.date);
			expect(p[2]).not.toBe(result.date);
			expect(p[3].buffer).toBe(result.bytes.buffer);
		});

		test.each([
			// a promise with nothing to resolve it
			'["$A","$P1"]',
			'["$A",["$P1","$P2"],1,5]',
			'["$A",{"a":"$P1"},2,5]',
			// a promise resolved with a promise
			'["$A","$P1",1,"$P1"]',
			'["$A","$P1",1,"$P2",2,"$P1"]',
			'["$A","$P1",1,["$G","$P1"]]',
			// through a box: `Object()` of a promise is the promise itself
			'["$A","$P1",1,["$:Object","$P1"]]',
			'["$A","$P1",1,["$:Object","$P2"],2,["$:Object","$P1"]]',
			// a promise where there are none
			'"$P1"',
			'["$P1"]',
			'["$G",[{},"$P1"]]',
			// not a number of a promise
			'["$A","$P0",0,1]',
			'["$A","$P",1,1]',
			'["$A","$P01",1,1]',
			'["$A","$P1:0",1,1]',
			'["$A","$P-1",1,1]',
			// not the shape of a value with promises
			'["$A"]',
			'["$A","$P1",1]',
			'["$A","$P1",1,5,2]',
			'[["$A",1]]',
			// not the number of a promise, which counts from 1
			'["$A",{"a":1},0,{"b":2}]',
			'["$A",{"a":1},-1,{"b":2}]',
			'["$A",{"a":1},1.5,{"b":2}]',
			'["$A",{"a":"$P1"},"1",5]',
			'["$A",{"a":1},null,{"b":2}]',
			// a result for promise 0 would replace the main root that "$R0:0" names
			'["$A",["$G",[{},"$P1"]],0,["$G",[{}]],1,["$R0:0"]]',
			// a reference into a payload that has no numbered values, or is not there yet
			'["$A",{"a":{},"p":"$P1"},1,["$R0:1"]]',
			'["$A",["$G",{"a":"$R1:0","p":"$P1"}],1,["$G",[{}]]]',
			'["$A",["$G",{"a":{},"p":"$P1"}],1,["$R0:9"]]',
			'["$A",["$G",{"a":{},"p":"$P1"}],1,["$R0:"]]',
			'["$A",["$G",{"a":{},"p":"$P1"}],1,["$R:1"]]',
			'["$A",["$G",{"a":{},"p":"$P1"}],1,["$R0:01"]]',
			'["$A",["$G",{"a":{},"p":"$P1"}],1,["$R1:0"]]',
			'["$G",[{},"$R0:1"]]'
		])('rejects %s', (json) => {
			expect(() => read(json)).toThrow('Invalid input');
		});

		// `fromViewInfo` throws for a buffer that isn't one, wherever it is
		test('rejects a view of something that is not a buffer, in another root', () => {
			expect(() => read('["$A",["$G",{"a":{},"p":"$P1"}],1,["$:Uint8Array","$R0:1"]]')).toThrow(
				TypeError
			);
		});

		test('a reviver cannot resolve a promise with a promise', () => {
			const revivers = { Same: (value) => value };
			expect(() => read('["$A","$P1",1,["$:Same","$P1"]]', revivers)).toThrow('Invalid input');
			expect(() => read('["$A","$P1",1,["$:Same","$P2"],2,["$:Same","$P1"]]', revivers)).toThrow(
				'Invalid input'
			);
			expect(() => read('["$A","$P1",1,["$:Then",0]]', { Then: () => ({ then() {} }) })).toThrow(
				'Invalid input'
			);
		});

		// a reviver that makes a promise of its payload returns a new promise
		// each time, never one of the reader's own, so only asking whether the
		// result is a thenable catches two promises made to wait on each other
		test.each([
			{ name: 'an async reviver', Later: async (/** @type {any} */ value) => value },
			{
				name: 'a reviver that resolves a new promise with its payload',
				Later: (/** @type {any} */ value) => new Promise((resolve) => resolve(value))
			}
		])('$name cannot make promises wait on each other', ({ Later }) => {
			const revivers = { Later };
			expect(() => read('["$A","$P1",1,["$:Later","$P2"],2,["$:Later","$P1"]]', revivers)).toThrow(
				'Invalid input'
			);
			expect(() => read('["$A","$P1",1,["$:Later","$P1"]]', revivers)).toThrow('Invalid input');
		});

		test('a result nobody holds a promise for is read and dropped', () => {
			expect(read('["$A",{"a":1},7,{"b":2}]')).toEqual({ a: 1 });
		});
	});

	test('the default `createPromise` can also reject', async () => {
		const { promise, reject } = defaultParseOperations.createPromise();
		reject(new Error('nope'));
		await expect(promise).rejects.toThrow('nope');
	});

	test('whether a result is a thenable is asked through `isThenable`', async () => {
		/** @type {any[]} */
		const asked = [];
		const json = '["$A",["$P1","$P2","$P3"],1,{"a":1},2,5,3,["$:Then",0]]';
		const revivers = { Then: () => ({ then: 'not a function' }) };

		// only objects and functions are asked about
		const result = parse(json, revivers, {
			operations: { isThenable: (value) => (asked.push(value), false) }
		});
		expect(asked).toEqual([{ a: 1 }, { then: 'not a function' }]);
		expect(await result[0]).toEqual({ a: 1 });
		expect(await result[1]).toBe(5);

		// what it says is what counts
		expect(() => parse(json, revivers, { operations: { isThenable: () => true } })).toThrow(
			'Invalid input'
		);
	});

	test('a promise is revived through `createPromise`', async () => {
		const made = [];

		const result = parse(
			await stringifyAsync({ a: Promise.resolve([1]), b: Promise.resolve(2) }),
			undefined,
			{
				operations: {
					createPromise: () => {
						const entry = { settled: false, value: undefined };
						made.push(entry);

						return {
							promise: entry,
							resolve: (value) => {
								entry.settled = true;
								entry.value = value;
							},
							reject: () => {}
						};
					}
				}
			}
		);

		expect(made).toEqual([
			{ settled: true, value: [1] },
			{ settled: true, value: 2 }
		]);
		expect(result.a).toBe(made[0]);
		expect(result.b).toBe(made[1]);
	});
});

describe('reference numbers', () => {
	const readers = [
		{ name: 'parse', read: (json) => parse(json) },
		{ name: 'unflatten', read: (json) => unflatten(JSON.parse(json)) },
		{ name: 'parse with operations', read: (json) => parse(json, undefined, through_operations) }
	];

	const long = 'x'.repeat(32);

	describe.each(readers)('$name', ({ read }) => {
		test('a number is written as plain digits', () => {
			const result = read('["$G",[{},{},{},{},{},{},{},{},{},{},"$R0","$R1","$R10"]]');

			expect(result[10]).toBe(result);
			expect(result[11]).toBe(result[0]);
			expect(result[12]).toBe(result[9]);
		});

		test.each(['', '01', '00', '1.0', '1e0', '0x1', ' 1', '1 ', '+1', '-0', '１', '1n'])(
			'rejects "$R%s"',
			(number) => {
				// a plain reference, then one to the string a box holds and one to a view's buffer
				for (const json of [
					`["$G",[{},"$R${number}"]]`,
					`["$G",["${long}",["$:Object","$R${number}"]]]`,
					`["$G",["$BAAAA",["$:Uint8Array","$R${number}"]]]`
				]) {
					expect(() => read(json)).toThrow('Invalid input');
				}
			}
		);

		test('rejects a number that is too large to be one', () => {
			expect(() => read(`["$G",[{},"$R${'9'.repeat(400)}"]]`)).toThrow('Invalid input');
			expect(() => read('["$G",[{},"$R4294967296"]]')).toThrow('Invalid input');
		});
	});
});

describe('reading dates, and sparse arrays with their helpers', () => {
	// the reader does not check a payload beyond what keeps it safe, or what
	// is no slower to check than to let through
	const readers = [
		{ name: 'parse', read: (json, revivers) => parse(json, revivers) },
		{ name: 'unflatten', read: (json, revivers) => unflatten(JSON.parse(json), revivers) },
		{
			name: 'parse with operations',
			read: (json, revivers) => parse(json, revivers, through_operations)
		}
	];

	describe.each(readers)('$name', ({ read }) => {
		// the indices of a sparse array only have to be indices
		test.each([
			{ json: '["$:SparseArray",[3,2,["c"],0,["a"]]]', value: ['a', , 'c'] },
			{ json: '["$:SparseArray",[3,0,["a"],0,["b"]]]', value: ['b', , ,] },
			{ json: '["$:SparseArray",[1,3,["d"]]]', value: [, , , 'd'] },
			{ json: '["$:SparseArray",[3,1,["$u"]]]', value: [, undefined, ,] },
			{ json: '["$:SparseArray",[3,1,[]]]', value: [, , ,] }
		])('reads $json', ({ json, value }) => {
			expect(read(json, unsafeRevivers)).toEqual(value);
		});

		test.each([
			'["$:SparseArray",[1,"__proto__",[{}]]]',
			'["$:SparseArray",[3,-1,["a"]]]',
			'["$:SparseArray",[3,1.5,["a"]]]',
			'["$:SparseArray",[3,4294967294,[1,2]]]',
			// a run's length has to be its real size, not a number from the payload
			'["$:SparseArray",[3,0,{"length":1000000000}]]',
			'["$:SparseArray",[3,1]]'
		])('rejects %s', (json) => {
			expect(() => read(json, unsafeRevivers)).toThrow('Invalid input');
		});

		// an invalid length is rejected by the array itself
		test('rejects a negative length', () => {
			expect(() => read('["$:SparseArray",[-1]]', unsafeRevivers)).toThrow(RangeError);
		});

		test.each([
			{ json: '"$D0"', value: new Date(0) },
			{ json: '"$D5"', value: new Date(5) },
			{ json: '"$D-1"', value: new Date(-1) },
			{ json: '"$D1700000000000"', value: new Date(1700000000000) },
			{ json: '"$D-62198755200000"', value: new Date(-62198755200000) },
			{ json: '"$D8640000000000000"', value: new Date(8.64e15) },
			{ json: '"$D-8640000000000000"', value: new Date(-8.64e15) },
			{ json: '"$D"', value: new Date(NaN) }
		])('reads $json', ({ json, value }) => {
			const result = read(json);

			expect(result).toBeInstanceOf(Date);
			expect(result.getTime()).toBe(value.getTime());
		});

		// anything but plain digits, or a time past the largest a Date can hold,
		// is an invalid date rather than an error
		test.each(['"$D2020-01-01"', '"$Dx"', '"$D05"', '"$D 5"', '"$D-"', '"$D8640000000000001"'])(
			'reads %s as an invalid date',
			(json) => {
				const result = read(json);

				expect(result).toBeInstanceOf(Date);
				expect(result.getTime()).toBeNaN();
			}
		);

		test('a Date reviver is given the time', () => {
			expect(read('"$D5"', { Date: (time) => ({ time }) })).toEqual({ time: 5 });
			expect(read('"$D"', { Date: (time) => ({ time }) })).toEqual({ time: NaN });
		});
	});

	test('every time a Date can hold is read back', () => {
		for (const time of [
			0,
			1,
			-1,
			999,
			1e12,
			-1e12,
			2 ** 53 - 1,
			8.64e15,
			-8.64e15,
			123456789012345
		]) {
			const date = new Date(time);
			expect(parse(stringify(date)).getTime()).toBe(date.getTime());
		}
	});

	test('a sparse array is read back from the indices in order', () => {
		const sparse = [];
		sparse[2] = 'c';
		sparse[900] = 'z';

		const json = '["$:SparseArray",[901,2,["c"],900,["z"]]]';
		expect(stringify(sparse, unsafeReducers)).toBe(json);
		expect(parse(json, unsafeRevivers)).toEqual(sparse);
	});
});
