import { describe, expect, test } from 'vitest';
import { flatten, flattenAsync, parse, stringify, unflatten } from '../src/index.js';

describe('flatten', () => {
	test('can be put inside something larger and read back with unflatten', () => {
		const author = { id: 1 };
		const data = { author, posts: [{ author }], when: new Date(0) };

		const text = JSON.stringify({ id: 7, data: flatten(data) });
		expect(text).toBe(
			'{"id":7,"data":{"author":{"id":1},"posts":[{"author":"$R1"}],"when":"$D0"}}'
		);

		const back = unflatten(JSON.parse(text).data);
		expect(back.posts[0].author).toBe(back.author);
		expect(back.when).toEqual(new Date(0));
	});

	test('plain data is returned as it is, and unchanged parts are not copied', () => {
		const plain = { a: [1, 2], b: { c: 'x' } };
		expect(flatten(plain)).toBe(plain);

		const mixed = { list: [1, 2], when: new Date(0) };
		const flat = /** @type {any} */ (flatten(mixed));
		expect(flat).not.toBe(mixed);
		expect(flat.list).toBe(mixed.list);
	});

	test('gives the base64 text of a buffer, not a placeholder', () => {
		const bytes = new Uint8Array([1, 2, 3]);
		expect(flatten({ bytes })).toEqual({ bytes: ['$#Uint8Array', '$BAQID'] });
		expect(flatten([bytes.buffer, bytes.buffer])).toEqual(['$BAQID', '$R1']);
	});

	test('does not escape for HTML', () => {
		const value = { html: '</script>', line: '\u2028' };
		expect(flatten(value)).toBe(value);
		expect(stringify(value)).toBe('{"html":"\\u003C/script>","line":"\\u2028"}');
	});

	test('takes reducers and options as stringify does', () => {
		class Point {
			constructor(x, y) {
				this.x = x;
				this.y = y;
			}
		}

		const point = new Point(1, 2);
		const reducers = { Point: (v) => v instanceof Point && [v.x, v.y] };

		expect(flatten([point, point], reducers)).toEqual([['$:Point', [1, 2]], '$R1']);
		expect(flatten([point, point], reducers, { allowReferences: false })).toEqual([
			['$:Point', [1, 2]],
			['$:Point', [1, 2]]
		]);

		const value = parse(JSON.stringify(flatten([point], reducers)), {
			Point: ([x, y]) => new Point(x, y)
		});
		expect(value).toEqual([point]);
	});

	test('throws as stringify does', () => {
		const value = { a: [1, { fn() {} }] };
		expect(() => flatten(value)).toThrow('Cannot stringify a function');

		/** @type {any} */
		let error;
		try {
			flatten(value);
		} catch (e) {
			error = e;
		}
		expect(error.path).toBe('.a[1].fn');

		expect(() => flatten(Promise.resolve(1))).toThrow('use stringifyAsync instead');
	});
});

describe('flattenAsync', () => {
	test('gives the $A array, which unflatten reads', async () => {
		const author = { id: 1 };
		const flat = await flattenAsync({ author, post: Promise.resolve({ author }) });
		expect(flat).toEqual(['$A', { author: { id: 1 }, post: '$P1' }, 1, { author: '$R1' }]);

		const back = /** @type {any} */ (unflatten(JSON.parse(JSON.stringify(flat))));
		expect((await back.post).author).toBe(back.author);
	});

	test('without promises, gives what flatten does', async () => {
		const plain = { a: 1 };
		expect(await flattenAsync(plain)).toBe(plain);
	});

	test('rejects as stringifyAsync does', async () => {
		await expect(flattenAsync({ p: Promise.reject(new Error('nope')) })).rejects.toThrow('nope');
	});
});
