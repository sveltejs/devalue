import { describe, expect, test } from 'vitest';
import { uneval } from '../src/index.js';

describe.each([
	{ TypedArray: Int16Array },
	{ TypedArray: Uint16Array },
	{ TypedArray: Int32Array },
	{ TypedArray: Uint32Array },
	{ TypedArray: Float32Array },
	{ TypedArray: Float64Array },
	{ TypedArray: BigInt64Array },
	{ TypedArray: BigUint64Array }
])('$TypedArray.name', ({ TypedArray }) => {
	describe.each([0, 1])('offset=%s', (offset) => {
		test.each([false, true])('partial trailing element (shared=%s)', (shared) => {
			const size = TypedArray.BYTES_PER_ELEMENT;
			const buffer = new ArrayBuffer(3 * size + 1);
			new Uint8Array(buffer).fill(17);
			const view = new TypedArray(buffer, offset * size, 2);
			const input = shared ? { view, buffer, again: view } : view;
			const result = (0, eval)(uneval(input));
			const revived = shared ? result.view : result;

			expect(revived).toEqual(view);
			expect(revived.byteOffset).toBe(view.byteOffset);
			expect(revived.buffer.byteLength).toBe(buffer.byteLength);
			expect(new Uint8Array(revived.buffer)).toEqual(new Uint8Array(buffer));
			if (shared) {
				expect(revived).toBe(result.again);
				expect(revived.buffer).toBe(result.buffer);
			}
		});
	});
});

describe('custom buffer replacers', () => {
	test('uses a custom replacer for a single-reference TypedArray backing ArrayBuffer', () => {
		const buffer = new Uint8Array([1, 2, 3, 4]).buffer;
		const view = new Uint8Array(buffer);
		let calls = 0;

		const output = uneval(view, (value, js) => {
			if (value === buffer) {
				calls += 1;
				return js`new Uint8Array([9, 8, 7, 6]).buffer`;
			}
		});

		expect(calls).toBe(1);
		expect(output).toBe('new Uint8Array(new Uint8Array([9, 8, 7, 6]).buffer)');
		expect(Array.from((0, eval)(output))).toEqual([9, 8, 7, 6]);
	});

	test('uses a custom replacer for a single-reference TypedArray subview backing ArrayBuffer', () => {
		const buffer = new ArrayBuffer(8);
		new Uint16Array(buffer).set([10, 20, 30, 40]);
		const view = new Uint16Array(buffer, 2, 2);

		const output = uneval(view, (value, js) => {
			if (value === buffer) {
				return js`new Uint16Array([100, 200, 300, 400]).buffer`;
			}
		});

		const revived = (0, eval)(output);
		expect(output).toBe(
			'new Uint16Array(new Uint16Array([100, 200, 300, 400]).buffer).subarray(1,3)'
		);
		expect(revived.byteOffset).toBe(2);
		expect(revived.length).toBe(2);
		expect(Array.from(revived)).toEqual([200, 300]);
	});

	test('uses a custom replacer for a single-reference DataView backing ArrayBuffer', () => {
		const buffer = new Uint8Array([1, 2, 3, 4]).buffer;
		const view = new DataView(buffer);

		const output = uneval(view, (value, js) => {
			if (value === buffer) {
				return js`new Uint8Array([5, 6, 7, 8]).buffer`;
			}
		});

		const revived = (0, eval)(output);
		expect(output).toBe('new DataView(new Uint8Array([5, 6, 7, 8]).buffer)');
		expect(new Uint8Array(revived.buffer)).toEqual(new Uint8Array([5, 6, 7, 8]));
	});

	test('uses a custom replacer for a single-reference DataView subview backing ArrayBuffer', () => {
		const buffer = new Uint8Array([1, 2, 3, 4]).buffer;
		const view = new DataView(buffer, 1, 2);

		const output = uneval(view, (value, js) => {
			if (value === buffer) {
				return js`new Uint8Array([5, 6, 7, 8]).buffer`;
			}
		});

		const revived = (0, eval)(output);
		expect(output).toBe('new DataView(new Uint8Array([5, 6, 7, 8]).buffer,1,2)');
		expect(revived.byteOffset).toBe(1);
		expect(revived.byteLength).toBe(2);
		expect(new Uint8Array(revived.buffer, revived.byteOffset, revived.byteLength)).toEqual(
			new Uint8Array([6, 7])
		);
	});

	test('uses a custom replacer for SharedArrayBuffer-backed TypedArray and DataView', () => {
		const sab = new SharedArrayBuffer(4);
		new Uint8Array(sab).set([4, 5, 6, 7]);
		const replacer = (value, js) => {
			if (value instanceof SharedArrayBuffer) {
				const bytes = Array.from(new Uint8Array(value));
				return js`(() => { const b = new SharedArrayBuffer(${value.byteLength}); new Uint8Array(b).set(${bytes}); return b; })()`;
			}
		};

		const revivedTyped = (0, eval)(uneval(new Uint8Array(sab), replacer));
		expect(revivedTyped).toBeInstanceOf(Uint8Array);
		expect(revivedTyped.buffer).toBeInstanceOf(SharedArrayBuffer);
		expect(Array.from(revivedTyped)).toEqual([4, 5, 6, 7]);

		const revivedView = (0, eval)(uneval(new DataView(sab, 1, 2), replacer));
		expect(revivedView).toBeInstanceOf(DataView);
		expect(revivedView.buffer).toBeInstanceOf(SharedArrayBuffer);
		expect(revivedView.byteOffset).toBe(1);
		expect(revivedView.byteLength).toBe(2);
		expect(revivedView.getUint8(0)).toBe(5);
		expect(revivedView.getUint8(1)).toBe(6);
	});

	test('deduplicates a shared custom-replaced buffer across multiple views', () => {
		const buffer = new Uint8Array([1, 2, 3, 4]).buffer;
		const a = new Uint8Array(buffer);
		const b = new DataView(buffer, 1, 2);

		const output = uneval({ a, b }, (value, js) => {
			if (value === buffer) {
				return js`new Uint8Array([9, 8, 7, 6]).buffer`;
			}
		});

		const revived = (0, eval)(output);
		expect(revived.a.buffer).toBe(revived.b.buffer);
		expect(Array.from(revived.a)).toEqual([9, 8, 7, 6]);
		expect(revived.b.getUint8(0)).toBe(8);
		expect(revived.b.getUint8(1)).toBe(7);
	});

	test('does not invoke an ArrayBuffer replacer for a Node Buffer pool', () => {
		const buf = Buffer.from([1, 2, 3, 4]);
		let calls = 0;

		const output = uneval(buf, (value, js) => {
			if (value === buf.buffer) {
				calls += 1;
				return js`new Uint8Array([9, 9, 9, 9]).buffer`;
			}
		});

		expect(calls).toBe(0);
		expect(Array.from((0, eval)(output))).toEqual([1, 2, 3, 4]);
	});
});
