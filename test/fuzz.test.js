import { describe, expect, test } from 'vitest';
import {
	Reader,
	flatten,
	flattenAsync,
	flattenStream,
	parse,
	stringify,
	stringifyAsync,
	stringifyStream,
	unflatten,
	regexpReducer,
	regexpReviver
} from '../src/index.js';
import { escape_json, get_type } from '../src/utils.js';
import { settle } from './settle.js';
import { through_operations } from './through-operations.js';

globalThis.Temporal ??= (await import('@js-temporal/polyfill')).Temporal;

// Randomised round trips. The generator is seeded, so a failure reproduces: it
// reports the seed of the failing iteration, which can be put in `seeds` below.
//
// The writer, the reader and the pass at the end of `stringifyAsync` each
// decide which values get a number. Nothing in a payload says so, which makes
// a disagreement between them silent. These tests are what would notice.

let seed = 1;
const rand = () => (seed = (seed * 1664525 + 1013904223) >>> 0) / 4294967296;
const int = (n) => Math.floor(rand() * n);
const pick = (xs) => xs[int(xs.length)];

class Vec {
	constructor(x, y) {
		this.x = x;
		this.y = y;
	}
}
// regular expressions are generated too, so their helpers are tested here
const reducers = { Vec: (v) => v instanceof Vec && [v.x, v.y], RegExp: regexpReducer };
const revivers = { Vec: ([x, y]) => new Vec(x, y), RegExp: regexpReviver };

const long = (s) => s.padEnd(40, '-');
const strings = [
	'',
	'a',
	'hello',
	'$',
	'$$',
	'$u',
	'$R0',
	'$R1',
	'$#Map',
	'$#Set',
	'$D0',
	'$$x',
	'$n1',
	// what `stringify` writes in place of an ArrayBuffer for a moment
	'$B-0',
	'$B-1',
	'"$B-0"',
	'x"$B-0',
	'$B-0"x',
	'<script>',
	'</script><b>',
	'a"b\\c\n',
	'\u2028\u2029',
	'\ud800',
	'😀 emoji',
	'__proto__',
	'toJSON',
	long('shared-a'),
	long('shared-b'),
	long('$shared-c'),
	long('<shared-d>'),
	'x'.repeat(31),
	'x'.repeat(32),
	'$' + 'x'.repeat(30),
	'$' + 'x'.repeat(31)
];
const numbers = [
	0,
	1,
	-1,
	42,
	0.1,
	-0,
	NaN,
	Infinity,
	-Infinity,
	1e21,
	5e-324,
	2 ** 53,
	-(2 ** 31),
	1.5
];
const key_names = [
	'a',
	'b',
	'c',
	'$',
	'$u',
	'$#Map',
	'$B-0',
	'$B-0"x',
	'0',
	'1',
	'10',
	'then',
	'toJSON',
	'constructor',
	'key with space',
	'<k>',
	'é'
];
const views = [
	Int8Array,
	Uint8Array,
	Uint8ClampedArray,
	Int16Array,
	Uint16Array,
	Int32Array,
	Uint32Array,
	Float32Array,
	Float64Array,
	BigInt64Array,
	BigUint64Array
];

/** @param {{ share: boolean, cycles: boolean }} mode */
function generate(mode) {
	const pool = [];
	const buffers = [];

	function primitive() {
		switch (int(9)) {
			case 0:
				return pick(numbers);
			case 1:
				return int(1000) - 500;
			case 2:
				return rand() * 1e6;
			case 3:
			case 4:
				return pick(strings);
			case 5:
				return rand() < 0.5;
			case 6:
				return null;
			case 7:
				return undefined;
			default:
				return BigInt(int(1e9)) * BigInt(int(1e9)) - 5n;
		}
	}

	function value(depth, force = false) {
		if (!force && mode.share && pool.length > 0 && rand() < 0.2) return pick(pool);
		if (!force && (depth <= 0 || rand() < 0.3)) return primitive();

		const made = (x) => {
			if (mode.share) pool.push(x);
			return x;
		};

		if (rand() < 0.03)
			return made(new RegExp(pick(['ab+c', '[<>/]', 'a|b', '']), pick(['', 'g', 'gim'])));

		switch (int(16)) {
			case 0:
			case 1:
			case 2: {
				const a = [];
				if (mode.cycles) pool.push(a);
				const n = int(5);
				for (let i = 0; i < n; i++) a.push(value(depth - 1));
				return made(a);
			}
			case 3:
			case 4:
			case 5:
			case 6: {
				const o = {};
				if (mode.cycles) pool.push(o);
				const n = int(5);
				for (let i = 0; i < n; i++) o[pick(key_names)] = value(depth - 1);
				return made(o);
			}
			case 7: {
				const m = new Map();
				if (mode.cycles) pool.push(m);
				const n = int(4);
				for (let i = 0; i < n; i++) m.set(value(depth - 1), value(depth - 1));
				return made(m);
			}
			case 8: {
				const s = new Set();
				if (mode.cycles) pool.push(s);
				const n = int(4);
				for (let i = 0; i < n; i++) s.add(value(depth - 1));
				return made(s);
			}
			case 9:
				return made(new Date(rand() < 0.1 ? NaN : int(4e12) - 2e12));
			case 10:
				return made(Object(pick([1, -0, NaN, 'boxed', long('shared-a'), '$boxed', true, 5n])));
			case 11: {
				let buffer;
				if (mode.share && buffers.length > 0 && rand() < 0.5) buffer = pick(buffers);
				else {
					buffer = new ArrayBuffer(8 * (1 + int(4)));
					new Uint8Array(buffer).forEach((_, i, a) => (a[i] = int(256)));
					buffers.push(buffer);
				}
				if (rand() < 0.2) return made(buffer);
				if (rand() < 0.15) {
					const off = int(buffer.byteLength);
					return made(new DataView(buffer, off, int(buffer.byteLength - off + 1)));
				}
				const View = pick(views);
				const max = buffer.byteLength / View.BYTES_PER_ELEMENT;
				if (rand() < 0.5) return made(new View(buffer));
				const start = int(max);
				return made(new View(buffer, start * View.BYTES_PER_ELEMENT, int(max - start + 1)));
			}
			case 12:
				return made(
					rand() < 0.5
						? new URL('https://example.com/a?b=' + int(100) + '#<x>')
						: new URLSearchParams('a=1&b=' + int(100))
				);
			case 13: {
				const o = Object.create(null);
				if (mode.cycles) pool.push(o);
				const n = int(4);
				for (let i = 0; i < n; i++) o[pick(key_names)] = value(depth - 1);
				return made(o);
			}
			case 14:
				return made(new Vec(primitive(), pick(strings)));
			default:
				return made(
					pick([
						Temporal.PlainDate.from('2024-02-29'),
						Temporal.Duration.from('PT5M'),
						Temporal.Instant.from('2024-01-01T00:00:00Z')
					])
				);
		}
	}

	return value(6, true);
}

/** The writer must never change what it is given */
function freeze(root) {
	const seen = new Set();
	(function visit(v) {
		if (v === null || typeof v !== 'object' || seen.has(v)) return;
		seen.add(v);
		if (v instanceof Map) {
			for (const [k, x] of v) {
				visit(k);
				visit(x);
			}
		} else if (v instanceof Set) {
			for (const x of v) visit(x);
		} else if (v instanceof Vec) {
			visit(v.x);
			visit(v.y);
		} else if (Array.isArray(v) || [Object.prototype, null].includes(Object.getPrototypeOf(v))) {
			for (const k of Object.keys(v)) visit(v[k]);
			Object.freeze(v);
		}
	})(root);
	return root;
}

/**
 * Throws unless `a` and `b` are the same graph: same values, same types, same key
 * order, and the same pattern of shared references and cycles.
 */
function same(a, b) {
	const forward = new Map();
	const backward = new Map();

	(function walk(a, b, path) {
		const bad = (why) => {
			throw new Error(`mismatch at ${path}: ${why}`);
		};

		if (a === null || typeof a !== 'object') {
			if (!Object.is(a, b))
				bad(`${String(a)} vs ${typeof b === 'object' ? get_type(b) : String(b)}`);
			return;
		}
		if (b === null || typeof b !== 'object') bad('object vs primitive');

		if (forward.has(a) || backward.has(b)) {
			if (forward.get(a) !== b || backward.get(b) !== a) bad('different sharing');
			return;
		}
		forward.set(a, b);
		backward.set(b, a);

		const tag = get_type(a);
		if (tag !== get_type(b)) bad(`${tag} vs ${get_type(b)}`);
		if (Object.getPrototypeOf(a) !== Object.getPrototypeOf(b)) bad('prototype');

		switch (tag) {
			case 'Array': {
				if (a.length !== b.length) bad('length');
				const ka = Object.keys(a),
					kb = Object.keys(b);
				if (ka.length !== kb.length || ka.some((k, i) => k !== kb[i])) bad('array keys');
				for (const k of ka) walk(a[k], b[k], `${path}[${k}]`);
				return;
			}
			case 'RegExp':
				if (a.source !== b.source || a.flags !== b.flags) bad('pattern');
				return;
			case 'Date':
				if (!Object.is(a.getTime(), b.getTime())) bad('time');
				return;
			case 'Number':
			case 'String':
			case 'Boolean':
			case 'BigInt':
				if (!Object.is(a.valueOf(), b.valueOf())) bad('boxed value');
				return;
			case 'Map': {
				if (a.size !== b.size) bad('size');
				const eb = [...b];
				let i = 0;
				for (const [k, v] of a) {
					walk(k, eb[i][0], `${path}.key(${i})`);
					walk(v, eb[i][1], `${path}.get(${i})`);
					i++;
				}
				return;
			}
			case 'Set': {
				if (a.size !== b.size) bad('size');
				const eb = [...b];
				let i = 0;
				for (const v of a) walk(v, eb[i], `${path}.item(${i++})`);
				return;
			}
			case 'ArrayBuffer': {
				if (a.byteLength !== b.byteLength) bad('byteLength');
				const x = new Uint8Array(a),
					y = new Uint8Array(b);
				for (let i = 0; i < x.length; i++) if (x[i] !== y[i]) bad('bytes');
				return;
			}
			case 'URL':
			case 'URLSearchParams':
				if (a.toString() !== b.toString()) bad('text');
				return;
		}
		if (ArrayBuffer.isView(a)) {
			if (a.byteOffset !== b.byteOffset || a.byteLength !== b.byteLength) bad('view range');
			walk(a.buffer, b.buffer, `${path}.buffer`);
			return;
		}
		if (tag.startsWith('Temporal.')) {
			if (a.toString() !== b.toString()) bad('text');
			return;
		}
		const ka = Object.keys(a),
			kb = Object.keys(b);
		if (ka.length !== kb.length || ka.some((k, i) => k !== kb[i])) bad(`keys ${ka} vs ${kb}`);
		for (const k of ka) walk(a[k], b[k], `${path}.${k}`);
	})(a, b, '$');
}

/**
 * Runs `fn` for `count` seeds, and says which seed failed
 * @param {number} count
 * @param {() => void | Promise<void>} fn
 */
/**
 * Every array and object that can be reached in `value`
 * @param {any} value
 * @param {Set<any>} [seen]
 */
function containers(value, seen = new Set()) {
	if (value === null || typeof value !== 'object' || seen.has(value)) return seen;
	seen.add(value);

	if (ArrayBuffer.isView(value) || value instanceof ArrayBuffer) return seen;

	if (value instanceof Map) {
		for (const [key, child] of value) {
			containers(key, seen);
			containers(child, seen);
		}
	} else if (value instanceof Set) {
		for (const child of value) containers(child, seen);
	} else {
		for (const key of Object.keys(value)) containers(value[key], seen);
	}

	return seen;
}

/**
 * `unflatten` neither changes what it is given nor returns any part of it
 * @param {any} input
 * @param {string} before what `input` was, as JSON
 * @param {any} result
 */
function untouched(input, before, result) {
	expect(JSON.stringify(input)).toBe(before);

	const given = containers(input);
	expect([...containers(result)].some((container) => given.has(container))).toBe(false);
}

async function each_seed(count, fn) {
	for (let i = 0; i < count; i += 1) {
		const start = (seed = i * 7919 + 1);
		try {
			await fn();
		} catch (error) {
			error.message = `seed ${start}: ${error.message}`;
			throw error;
		}
	}
}

const strict = { allowReferences: false };

/**
 * Whether the output has a reference in it: a whole string value that is
 * `"$R<digits>"`. Nothing in the data can look like that: a string that starts
 * with `$` is written as `$$...`, a key is followed by `:`, and a quote
 * inside a string follows `\`
 * @param {string} json
 */
const has_reference = (json) => /(?:^|[[,:])"\$R\d+"(?!:)/.test(json);

describe('randomised round trips', () => {
	test('stringify and every way of reading agree', async () => {
		await each_seed(1500, () => {
			for (const mode of [
				{ share: true, cycles: true },
				{ share: true, cycles: false },
				{ share: false, cycles: false }
			]) {
				const value = freeze(generate(mode));
				const json = stringify(value, reducers);

				JSON.parse(json);
				expect(/[<\u2028\u2029]/.test(json)).toBe(false);
				expect(stringify(value, reducers, { operations: {} })).toBe(json);
				expect(escape_json(JSON.stringify(flatten(value, reducers)))).toBe(json);
				expect(escape_json(JSON.stringify(flatten(value, reducers, { operations: {} })))).toBe(
					json
				);

				same(value, parse(json, revivers));

				const input = JSON.parse(json);
				const before = JSON.stringify(input);
				const unflattened = unflatten(input, revivers);
				same(value, unflattened);
				untouched(input, before, unflattened);

				same(value, parse(json, revivers, through_operations));

				// a strict reader takes exactly the payloads without references
				const is_tree = !has_reference(json);
				let accepted = true;
				try {
					parse(json, revivers, strict);
				} catch {
					accepted = false;
				}
				expect(accepted).toBe(is_tree);

				if (mode.cycles) continue;

				// a strict writer copies what is shared, and its output is always a tree
				const tree = stringify(value, reducers, strict);
				expect(has_reference(tree)).toBe(false);
				expect(stringify(value, reducers, { ...strict, operations: {} })).toBe(tree);
				expect(escape_json(JSON.stringify(flatten(value, reducers, strict)))).toBe(tree);

				const result = parse(tree, revivers, strict);
				if (!mode.share) same(value, result);
				else expect(stringify(result, reducers, strict)).toBe(tree);
			}
		});
	});

	test('a value read back from stringifyAsync settles to the original', async () => {
		await each_seed(1500, async () => {
			for (const mode of [
				{ share: true, cycles: true },
				{ share: true, cycles: false },
				{ share: false, cycles: false }
			]) {
				const start = seed;
				const expected = generate(mode);
				const end = seed;

				// the same graph again, with promises put around some of its values.
				// it is made afresh for each call, so that the promises settle in
				// the same order every time
				const make = () => {
					seed = start;
					const twin = generate(mode);
					expect(seed).toBe(end);
					return freeze(wrap(twin));
				};

				const json = await stringifyAsync(make(), reducers);

				JSON.parse(json);
				expect(/[<\u2028\u2029]/.test(json)).toBe(false);
				expect(await stringifyAsync(make(), reducers, { operations: {} })).toBe(json);
				expect(escape_json(JSON.stringify(await flattenAsync(make(), reducers)))).toBe(json);

				// with no promise in it, it is what stringify writes
				if (!json.startsWith('["$A",')) expect(json).toBe(stringify(expected, reducers));

				same(expected, await settle(parse(json, revivers)));

				const input = JSON.parse(json);
				const before = JSON.stringify(input);
				const unflattened = await settle(unflatten(input, revivers));
				same(expected, unflattened);
				untouched(input, before, unflattened);

				same(expected, await settle(parse(json, revivers, through_operations)));

				const stream = stringifyStream(make(), reducers);
				const chunks = [stream.head];
				for await (const chunk of stream.tail) chunks.push(chunk);

				const flat_stream = flattenStream(make(), reducers);
				const flat_chunks = [flat_stream.head];
				for await (const chunk of flat_stream.tail) flat_chunks.push(chunk);
				expect(flat_chunks.map((c) => escape_json(JSON.stringify(c)))).toEqual(chunks);

				const reader = new Reader(revivers);
				const streamed = reader.read(chunks[0]);
				for (let i = 1; i < chunks.length; i += 1) reader.read(chunks[i]);
				expect(reader.done).toBe(true);
				same(expected, await settle(streamed));

				const flat_reader = new Reader(revivers);
				const flat_streamed = flat_reader.read(flat_chunks[0]);
				for (let i = 1; i < flat_chunks.length; i += 1) flat_reader.read(flat_chunks[i]);
				expect(flat_reader.done).toBe(true);
				same(expected, await settle(flat_streamed));

				/** @type {any[]} */
				const pairs = [];
				for (const text of chunks) {
					const arr = JSON.parse(text);
					const end = arr.length % 2 === 0 ? arr.length - 1 : arr.length;
					for (let i = 1; i < end; i += 2) pairs.push(arr[i], arr[i + 1]);
				}
				if (pairs.length > 2) {
					const assembled = escape_json(JSON.stringify(['$A', pairs[1], ...pairs.slice(2)]));
					expect(assembled).toBe(json);
				}

				if (mode.cycles) continue;

				// a strict writer copies what is shared, a promise's result included
				const tree = await stringifyAsync(make(), reducers, strict);
				expect(has_reference(tree)).toBe(false);
				expect(await stringifyAsync(make(), reducers, { ...strict, operations: {} })).toBe(tree);
				expect(escape_json(JSON.stringify(await flattenAsync(make(), reducers, strict)))).toBe(
					tree
				);

				const result = await settle(parse(tree, revivers, strict));
				if (!mode.share) same(expected, result);
				else
					expect(stringify(result, reducers, strict)).toBe(stringify(expected, reducers, strict));

				const strict_stream = stringifyStream(make(), reducers, strict);
				const strict_chunks = [strict_stream.head];
				for await (const chunk of strict_stream.tail) strict_chunks.push(chunk);
				const strict_reader = new Reader(revivers, strict);
				const strict_out = strict_reader.read(strict_chunks[0]);
				for (let i = 1; i < strict_chunks.length; i += 1) strict_reader.read(strict_chunks[i]);
				expect(strict_reader.done).toBe(true);
				const strict_settled = await settle(strict_out);
				if (!mode.share) same(expected, strict_settled);
				else
					expect(stringify(strict_settled, reducers, strict)).toBe(
						stringify(expected, reducers, strict)
					);
			}
		});
	});

	test('readers agree on damaged payloads, and strict results are trees', async () => {
		const tokens = [
			'"$R0"',
			'"$R1"',
			'"$R5"',
			'"$R999"',
			'"$u"',
			'"$N"',
			'"$D5"',
			'"$n7"',
			'"$$x"',
			'"$#Map"',
			'"$#Set"',
			'"$#Object"',
			'"$#null"',
			'"$#Uint8Array"',
			'"$:SparseArray"',
			'"$BAAAA"',
			'"$:RegExp"',
			'"__proto__"',
			'[',
			']',
			'{',
			'}',
			',',
			':',
			'0',
			'"a"',
			'null',
			'"$?"'
		];

		const readers = [
			(json, options) => parse(json, revivers, options),
			(json, options) => unflatten(JSON.parse(json), revivers, options),
			(json, options) => parse(json, revivers, { ...options, ...through_operations })
		];

		let accepted = 0;

		await each_seed(12000, () => {
			let json = stringify(generate({ share: true, cycles: rand() < 0.5 }), reducers);
			if (json.length > 2000) return;

			for (let edits = 1 + int(3); edits > 0; edits -= 1) {
				const at = int(json.length);
				const token = pick(tokens);

				switch (int(4)) {
					case 0:
						json = json.slice(0, at) + token + json.slice(at);
						break;
					case 1: {
						const pattern = /"(?:[^"\\]|\\.)*"|-?\d+(?:\.\d+)?/g;
						pattern.lastIndex = at;
						const hit = pattern.exec(json);
						if (hit)
							json = json.slice(0, hit.index) + token + json.slice(hit.index + hit[0].length);
						break;
					}
					case 2:
						json = json.slice(0, at) + json.slice(at + 1 + int(4));
						break;
					default: {
						const other = int(json.length);
						const piece = json.slice(Math.min(at, other), Math.max(at, other)).slice(0, 200);
						json = json.slice(0, at) + piece + json.slice(at);
					}
				}
			}

			try {
				JSON.parse(json);
			} catch {
				return;
			}

			const results = readers.map((read) => {
				try {
					return { value: read(json, undefined) };
				} catch (error) {
					return { error };
				}
			});

			const ok = results.filter((result) => 'value' in result);
			if (ok.length !== 0 && ok.length !== results.length) {
				throw new Error(`readers disagree on ${json.slice(0, 300)}`);
			}

			if (ok.length > 0) {
				accepted += 1;
				same(results[0].value, results[1].value);
				same(results[0].value, results[2].value);
			}

			let tree;
			try {
				tree = readers[0](json, strict);
			} catch {
				return;
			}

			const seen = new Set();
			(function walk(v) {
				if (v === null || typeof v !== 'object') return;
				if (seen.has(v)) throw new Error(`strict result shares a value: ${json.slice(0, 300)}`);
				seen.add(v);
				if (v instanceof Map) {
					for (const [k, x] of v) {
						walk(k);
						walk(x);
					}
				} else if (v instanceof Set) {
					for (const x of v) walk(x);
				} else if (ArrayBuffer.isView(v)) {
					walk(v.buffer);
				} else if (v instanceof Vec) {
					walk(v.x);
					walk(v.y);
				} else if (
					Array.isArray(v) ||
					[Object.prototype, null].includes(Object.getPrototypeOf(v))
				) {
					for (const k of Object.keys(v)) walk(v[k]);
				}
			})(tree);
		});

		// most damaged payloads should still be readable, or the test checks little
		expect(accepted).toBeGreaterThan(1000);
	});
});

/**
 * Puts promises around some of the values in a graph, sometimes the same
 * promise in more than one place
 */
function wrap(root) {
	const visited = new Set();
	const promises = new Map();

	const promise_for = (v) => {
		const is_object = v !== null && typeof v === 'object';
		if (is_object && promises.has(v) && rand() < 0.5) return promises.get(v);
		let promise = Promise.resolve(v);

		// some settle a few turns later, so that they do not settle in the order they are found
		for (let turns = int(4); turns > 0; turns -= 1) promise = promise.then((x) => x);

		if (is_object) promises.set(v, promise);
		return promise;
	};

	(function visit(v) {
		if (v === null || typeof v !== 'object' || visited.has(v)) return;
		visited.add(v);

		if (v instanceof Map) {
			const entries = [...v];
			v.clear();

			for (const [k, x] of entries) {
				visit(k);
				visit(x);
				v.set(rand() < 0.1 ? promise_for(k) : k, rand() < 0.2 ? promise_for(x) : x);
			}
		} else if (v instanceof Set) {
			const items = [...v];
			v.clear();

			for (const x of items) {
				visit(x);
				v.add(rand() < 0.2 ? promise_for(x) : x);
			}
		} else if (v instanceof Vec) {
			visit(v.x);
			visit(v.y);
		} else if (Array.isArray(v) || Object.getPrototypeOf(v) === Object.prototype) {
			for (const key of Object.keys(v)) {
				const child = v[key];
				visit(child);
				if (rand() < 0.2) v[key] = promise_for(child);
			}
		}
	})(root);

	return rand() < 0.1 ? promise_for(root) : root;
}
