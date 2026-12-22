/** @import { StreamOptions } from '../src/types.js' */
import vm from 'node:vm';
import { describe, expect, test } from 'vitest';
import {
	DevalueError,
	Reader,
	Writer,
	flattenStream,
	parse,
	stringifyAsync,
	stringifyStream
} from '../src/index.js';
import { escape_json } from '../src/utils.js';

/**
 * @template T
 */
function deferred() {
	/** @type {(value: T) => void} */
	let resolve = () => {};
	/** @type {(reason?: unknown) => void} */
	let reject = () => {};
	const promise = new Promise((f, r) => {
		resolve = f;
		reject = r;
	});
	return { promise, resolve, reject };
}

/**
 * @param {AsyncIterable<string>} tail
 */
async function collect(tail) {
	/** @type {string[]} */
	const chunks = [];
	for await (const chunk of tail) chunks.push(chunk);
	return chunks;
}

describe('stringifyStream and flattenStream', () => {
	test('FORMAT.md examples produce exact documented chunks', async () => {
		{
			const { head, tail } = stringifyStream({ a: 1 });
			expect(head).toBe('[0,0,{"a":1},"$."]');
			expect(await collect(tail)).toEqual([]);

			let done = 0;
			const reader = new Reader(undefined, { done: () => (done += 1) });
			expect(reader.read(head)).toEqual({ a: 1 });
			expect(reader.done).toBe(true);
			expect(done).toBe(1);
		}

		{
			const author = { id: 1 };
			const { head, tail } = stringifyStream({ author, post: Promise.resolve({ author }) });
			expect(head).toBe('[0,0,{"author":{"id":1},"post":"$P1"}]');
			const chunks = await collect(tail);
			expect(chunks).toEqual(['[2,1,{"author":"$R1"},"$."]']);

			const reader = new Reader();
			const value = /** @type {any} */ (reader.read(head));
			expect(reader.done).toBe(false);
			expect(reader.pending).toBe(1);
			for (const c of chunks) reader.read(c);
			expect(reader.done).toBe(true);
			expect(reader.pending).toBe(0);
			expect((await value.post).author).toBe(value.author);
		}

		{
			const s1 = stringifyStream({ user: Promise.reject(new Error('Not found')) });
			expect(s1.head).toBe('[0,0,{"user":"$P1"}]');
			const c1 = await collect(s1.tail);
			expect(c1).toEqual(['[1,-1,"$E","$."]']);

			const r1 = new Reader();
			const v1 = /** @type {any} */ (r1.read(s1.head));
			for (const c of c1) r1.read(c);
			await expect(v1.user).rejects.toThrow('Promise rejected');

			const s2 = stringifyStream({ user: Promise.reject(new Error('Not found')) }, undefined, {
				transformError: (error) => ({ message: /** @type {Error} */ (error).message })
			});
			expect(s2.head).toBe('[0,0,{"user":"$P1"}]');
			const c2 = await collect(s2.tail);
			expect(c2).toEqual(['[1,-1,{"message":"Not found"},"$."]']);

			const r2 = new Reader();
			const v2 = /** @type {any} */ (r2.read(s2.head));
			for (const c of c2) r2.read(c);
			await expect(v2.user).rejects.toEqual({ message: 'Not found' });
		}

		{
			const shared = { a: 1 };
			const { head, tail } = stringifyStream(
				{ one: shared, two: shared, later: Promise.resolve(shared) },
				undefined,
				{ allowReferences: false }
			);
			expect(head).toBe('[0,0,{"one":{"a":1},"two":{"a":1},"later":"$P1"}]');
			const chunks = await collect(tail);
			expect(chunks).toEqual(['[0,1,{"a":1},"$."]']);

			const reader = new Reader(undefined, { allowReferences: false });
			const value = /** @type {any} */ (reader.read(head));
			for (const c of chunks) reader.read(c);
			const later = await value.later;
			expect(later).toEqual({ a: 1 });
			expect(value.one).not.toBe(value.two);
			expect(later).not.toBe(value.one);
		}
	});

	test('streams incrementally as promises settle, not waiting for all', async () => {
		const first = deferred();
		const second = deferred();
		const { head, tail } = stringifyStream({ first: first.promise, second: second.promise });

		const reader = new Reader();
		const out = /** @type {any} */ (reader.read(head));
		const iter = tail[Symbol.asyncIterator]();

		first.resolve({ step: 1 });
		const step1 = await iter.next();
		expect(step1.done).toBe(false);
		expect(step1.value).toBe('[1,1,{"step":1}]');

		reader.read(step1.value);
		expect(await out.first).toEqual({ step: 1 });
		expect(reader.pending).toBe(1);
		expect(reader.done).toBe(false);

		second.resolve({ step: 2 });
		const step2 = await iter.next();
		expect(step2.done).toBe(false);
		expect(step2.value).toBe('[2,2,{"step":2},"$."]');

		reader.read(step2.value);
		expect(await out.second).toEqual({ step: 2 });
		expect(reader.pending).toBe(0);
		expect(reader.done).toBe(true);

		expect((await iter.next()).done).toBe(true);
	});

	test('flattenStream chunks match stringifyStream and Reader does not mutate input arrays', async () => {
		const buf = new Uint8Array([1, 2, 3]).buffer;
		const shared = { tag: '<script>', buf };
		const p = Promise.resolve({ shared, date: new Date(1000) });

		const flat = flattenStream({ shared, p });
		const flat_chunks = [flat.head];
		for await (const c of flat.tail) flat_chunks.push(c);

		const text = stringifyStream({ shared, p: Promise.resolve({ shared, date: new Date(1000) }) });
		const text_chunks = [text.head, ...(await collect(text.tail))];

		expect(flat_chunks.map((c) => escape_json(JSON.stringify(c)))).toEqual(text_chunks);

		const snapshots = flat_chunks.map((c) => JSON.stringify(c));
		const reader = new Reader();
		const out = /** @type {any} */ (reader.read(flat_chunks[0]));
		for (let i = 1; i < flat_chunks.length; i += 1) reader.read(flat_chunks[i]);

		expect(flat_chunks.map((c) => JSON.stringify(c))).toEqual(snapshots);
		const settled = await out.p;
		expect(settled.shared).toBe(out.shared);
		expect(settled.date).toEqual(new Date(1000));
		expect(new Uint8Array(out.shared.buf)).toEqual(new Uint8Array([1, 2, 3]));
	});

	test('nested promises discovered inside settled values keep the stream open', async () => {
		const inner = deferred();
		const outer = deferred();
		const { head, tail } = stringifyStream({ outer: outer.promise });

		const reader = new Reader();
		const out = /** @type {any} */ (reader.read(head));
		const iter = tail[Symbol.asyncIterator]();

		outer.resolve({ inner: inner.promise });
		const c1 = await iter.next();
		expect(c1.value).toBe('[1,1,{"inner":"$P2"}]');
		reader.read(c1.value);
		expect(reader.pending).toBe(1);

		const resolved_outer = await out.outer;
		inner.resolve('done');
		const c2 = await iter.next();
		expect(c2.value).toBe('[2,2,"done","$."]');
		reader.read(c2.value);
		expect(await resolved_outer.inner).toBe('done');
		expect(reader.done).toBe(true);
		expect((await iter.next()).done).toBe(true);
	});

	test('client mutations after head do not break later cross-chunk references', async () => {
		const later = deferred();
		const a = { name: 'a' };
		const b = { name: 'b' };
		const { head, tail } = stringifyStream({ items: [a, b], selected: later.promise });

		const reader = new Reader();
		const data = /** @type {any} */ (reader.read(head));
		const original_b = data.items[1];

		data.items.reverse();
		data.items.splice(0, 1);

		later.resolve(b);
		for await (const chunk of tail) reader.read(chunk);

		const selected = await data.selected;
		expect(selected.name).toBe('b');
		expect(selected).toBe(original_b);
	});

	test('client mutations to a Map (Warp-style store) do not break later references', async () => {
		const user = { name: 'Ada' };
		const writer = new Writer();
		writer.write(new Map([['app', new Map([['user', user]])]]));
		const head = writer.flush().chunk;

		/** @type {any[]} */
		const received = [];
		const reader = new Reader(undefined, { receive: (v) => received.push(v) });
		reader.read(head);

		received[0].get('app').delete('user');
		received[0].clear();

		writer.write(['app', 'posts', { author: user }]);
		reader.read(writer.end().chunk);

		expect(received[1][2].author).toEqual({ name: 'Ada' });
	});

	test('single-chunk ["$A", ...] invariant holds for non-rejecting streams', async () => {
		const shared = { id: 42 };
		const make = () => ({
			shared,
			ok: Promise.resolve({ shared }),
			nested: Promise.resolve({ deep: Promise.resolve({ shared }) })
		});

		const { head, tail } = stringifyStream(make());
		const chunks = [head, ...(await collect(tail))];

		/** @type {any[]} */
		const pairs = [];
		for (const c of chunks) {
			const arr = JSON.parse(c);
			const end = arr.length % 2 === 0 ? arr.length - 1 : arr.length;
			for (let i = 1; i < end; i += 2) pairs.push(arr[i], arr[i + 1]);
		}

		const assembled = JSON.stringify(['$A', pairs[1], ...pairs.slice(2)]);
		expect(assembled).toBe(await stringifyAsync(make()));

		const parsed = parse(assembled);
		expect((await parsed.ok).shared).toBe(parsed.shared);
		expect((await (await parsed.nested).deep).shared).toBe(parsed.shared);
	});

	test('a rejection reason in a stream is passed straight to reject, even if it is a promise', async () => {
		const reader = new Reader();
		const self_reject = /** @type {Promise<any>} */ (reader.read('[0,0,"$P1",-1,"$P1","$."]'));
		const { reason } = await self_reject.catch((/** @type {any} */ r) => ({ reason: r }));
		expect(reason).toBe(self_reject);
	});

	test('abort signal: pre-aborted, mid-walk, mid-stream, and early break cleanup', async () => {
		{
			const ac = new AbortController();
			ac.abort('already aborted');
			expect(() => stringifyStream({ a: 1 }, undefined, { signal: ac.signal })).toThrow(
				'already aborted'
			);
		}

		{
			const ac = new AbortController();
			expect(() =>
				stringifyStream(
					{ a: { trigger: true } },
					{
						Trigger: (v) => {
							if (v && v.trigger) ac.abort('mid-walk');
							return false;
						}
					},
					{ signal: ac.signal }
				)
			).toThrow('mid-walk');
		}

		{
			const ac = new AbortController();
			const pending = deferred();
			const { head, tail } = stringifyStream({ user: pending.promise }, undefined, {
				signal: ac.signal
			});
			expect(head).toBe('[0,0,{"user":"$P1"}]');

			let done_calls = 0;
			const reader = new Reader(undefined, { done: () => (done_calls += 1) });
			const out = /** @type {any} */ (reader.read(head));

			ac.abort();
			const chunks = await collect(tail);
			expect(chunks).toEqual(['[1,"$!"]']);

			reader.read(chunks[0]);
			expect(reader.done).toBe(true);
			expect(reader.pending).toBe(0);
			expect(done_calls).toBe(1);
			await expect(out.user).rejects.toThrow('Stream aborted');
		}

		{
			const p1 = deferred();
			const p2 = deferred();
			const { tail } = stringifyStream({ p1: p1.promise, p2: p2.promise });
			p1.resolve(1);
			for await (const chunk of tail) {
				expect(chunk).toBe('[1,1,1]');
				break;
			}
			p2.resolve(2);
			await Promise.resolve();
		}
	});
});

describe('Writer and Reader', () => {
	test('multi-root Writer shares references and supports head-with-settled-promises (Svelte pattern)', async () => {
		const user = { name: 'Ada' };
		const writer = new Writer();

		writer.write({ user, profile: Promise.resolve({ bio: 'hi', user }) });
		expect(writer.pending).toBe(1);
		await writer.settled();
		expect(writer.pending).toBe(0);

		const { chunk: head, errors: head_errors } = writer.flush();
		expect(head_errors).toEqual([]);
		expect(head).toBe('[0,0,{"user":{"name":"Ada"},"profile":"$P1"},1,{"bio":"hi","user":"$R1"}]');
		expect(writer.done).toBe(false);
		expect(writer.flush()).toEqual({ chunk: '', errors: [] });

		const posts_d = deferred();
		writer.write({ event: 'posts', user, posts: posts_d.promise });
		expect(writer.pending).toBe(1);

		const c2 = writer.flush().chunk;
		expect(c2).toBe('[3,0,{"event":"posts","user":"$R1","posts":"$P2"}]');

		posts_d.resolve([{ title: 'hello', author: user }]);
		await writer.changed();
		const { chunk: final_chunk, errors: end_errors } = writer.end();
		expect(end_errors).toEqual([]);
		expect(final_chunk).toBe('[4,2,[{"title":"hello","author":"$R1"}],"$."]');
		expect(writer.done).toBe(true);

		/** @type {any[]} */
		const roots = [];
		let done = 0;
		const reader = new Reader(undefined, {
			receive: (v) => roots.push(v),
			done: () => (done += 1)
		});

		reader.read(head);
		expect(roots).toHaveLength(1);
		expect((await roots[0].profile).user).toBe(roots[0].user);

		reader.read(c2);
		expect(roots).toHaveLength(2);
		expect(roots[1].user).toBe(roots[0].user);

		reader.read(final_chunk);
		expect((await roots[1].posts)[0].author).toBe(roots[0].user);
		expect(reader.done).toBe(true);
		expect(done).toBe(1);
	});

	test('synchronous delivery: every root in a chunk runs receive before any promise continuation', async () => {
		const p = deferred();
		const writer = new Writer();
		writer.write({ trigger: p.promise });
		const head = writer.flush().chunk;

		p.resolve('go');
		await writer.settled();
		writer.write({ extra: 'ready' });
		const tail_chunk = writer.end().chunk;

		/** @type {string[]} */
		const events = [];
		let extra_ready = false;

		const reader = new Reader(undefined, {
			receive: (v) => {
				if (v.trigger) {
					v.trigger.then(() => {
						events.push(extra_ready ? 'then-saw-extra' : 'then-missed-extra');
					});
				}
				if (v.extra) {
					extra_ready = true;
					events.push('receive-extra');
				}
			}
		});

		reader.read(head);
		reader.read(tail_chunk);
		await Promise.resolve();
		await Promise.resolve();

		expect(events).toEqual(['receive-extra', 'then-saw-extra']);
	});

	test('write() rollback leaves writer state untouched on failure, including staged promises', async () => {
		const writer = new Writer();
		const a = { name: 'a' };
		writer.write(a);
		const c1 = writer.flush().chunk;

		const staged_p = deferred();
		let caught;
		try {
			writer.write({ ok: { nested: 1 }, p: staged_p.promise, bad: () => {} });
		} catch (e) {
			caught = e;
		}
		expect(caught).toBeInstanceOf(DevalueError);
		expect(/** @type {DevalueError} */ (caught).path).toBe('.bad');
		expect(writer.pending).toBe(0);
		expect(writer.flush()).toEqual({ chunk: '', errors: [] });

		staged_p.resolve('should not appear');
		await Promise.resolve();
		expect(writer.flush()).toEqual({ chunk: '', errors: [] });

		writer.write({ again: a, next: Promise.resolve('ok') });
		await writer.settled();
		const c2 = writer.end().chunk;
		expect(c2).toBe('[1,0,{"again":"$R0","next":"$P1"},1,"ok","$."]');

		/** @type {any[]} */
		const roots = [];
		const reader = new Reader(undefined, { receive: (v) => roots.push(v) });
		reader.read(c1);
		reader.read(c2);
		expect(roots[1].again).toBe(roots[0]);
		expect(await roots[1].next).toBe('ok');
	});

	test('rollback observes rejecting promises so neither write nor settled failures leave unhandled rejections', async () => {
		/** @type {unknown[]} */
		const unhandled = [];
		/** @param {unknown} reason */
		const on_unhandled = (reason) => unhandled.push(reason);
		process.on('unhandledRejection', on_unhandled);

		try {
			const writer = new Writer();
			const bad_json = JSON.parse('{"__proto__":1}');

			expect(() =>
				writer.write({ rejected: Promise.reject(new Error('direct-rollback')), bad: bad_json })
			).toThrow(DevalueError);

			const outer = Promise.resolve({
				rejected: Promise.reject(new Error('settled-rollback')),
				bad: bad_json
			});
			writer.write({ outer });
			const c1 = writer.flush().chunk;
			await writer.settled();
			const { chunk: c2, errors } = writer.end();

			expect(errors).toHaveLength(1);
			expect(errors[0].promise).toBe(outer);
			expect(errors[0].error).toBeInstanceOf(DevalueError);

			const reader = new Reader();
			const out = /** @type {any} */ (reader.read(c1));
			reader.read(c2);
			await expect(out.outer).rejects.toThrow('Promise rejected');

			await new Promise((r) => setTimeout(r, 20));
			expect(unhandled).toEqual([]);
		} finally {
			process.off('unhandledRejection', on_unhandled);
		}
	});

	test('serialization failure in resolved value skips transformError, rolls back, reports in errors, sends "$E"', async () => {
		let transform_calls = 0;
		const writer = new Writer(undefined, {
			transformError: (err) => {
				transform_calls += 1;
				return { message: String(err) };
			}
		});

		const bad_promise = Promise.resolve({ some_obj: { x: 1 }, fn: () => {} });
		const good_promise = Promise.resolve({ ok: true });
		writer.write({ bad: bad_promise, good: good_promise });
		const c1 = writer.flush().chunk;

		await writer.settled();
		const { chunk: c2, errors } = writer.end();

		expect(transform_calls).toBe(0);
		expect(errors).toHaveLength(1);
		expect(errors[0].promise).toBe(bad_promise);
		expect(errors[0].error).toBeInstanceOf(DevalueError);
		expect(/** @type {DevalueError} */ (errors[0].error).path).toBe('.bad.fn');

		const reader = new Reader();
		const out = /** @type {any} */ (reader.read(c1));
		reader.read(c2);
		await expect(out.bad).rejects.toThrow('Promise rejected');
		expect(await out.good).toEqual({ ok: true });
	});

	test('transformError handles sync, async, undefined, null/false, throwing, and unserializable results', async () => {
		const p_sync = Promise.reject('sync');
		const p_async = Promise.reject('async');
		const p_undef = Promise.reject('undef');
		const p_null = Promise.reject('null');
		const p_false = Promise.reject('false');
		const p_throw = Promise.reject('throw');
		const p_bad = Promise.reject('bad');

		const writer = new Writer(undefined, {
			transformError: (err) => {
				if (err === 'sync') return { kind: 'sync' };
				if (err === 'async') return Promise.resolve({ kind: 'async' });
				if (err === 'undef') return undefined;
				if (err === 'null') return null;
				if (err === 'false') return false;
				if (err === 'throw') throw new Error('transform threw');
				if (err === 'bad') return () => {};
			}
		});

		writer.write({ p_sync, p_async, p_undef, p_null, p_false, p_throw, p_bad });
		const c1 = writer.flush().chunk;
		await writer.settled();
		const { chunk: c2, errors } = writer.end();

		expect(errors).toHaveLength(1);
		expect(errors[0].promise).toBe(p_bad);
		expect(errors[0].error).toBeInstanceOf(DevalueError);

		const reader = new Reader();
		const out = /** @type {any} */ (reader.read(c1));
		reader.read(c2);

		await expect(out.p_sync).rejects.toEqual({ kind: 'sync' });
		await expect(out.p_async).rejects.toEqual({ kind: 'async' });
		await expect(out.p_undef).rejects.toThrow('Promise rejected');
		await expect(out.p_null).rejects.toBeNull();
		await expect(out.p_false).rejects.toBe(false);
		await expect(out.p_throw).rejects.toThrow('Promise rejected');
		await expect(out.p_bad).rejects.toThrow('Promise rejected');
	});

	test('referencing an already-settled promise in a later chunk preserves promise identity', async () => {
		const p = Promise.resolve({ n: 1 });
		const writer = new Writer();
		writer.write({ first: p });
		await writer.settled();
		const c1 = writer.flush().chunk;

		writer.write({ second: p });
		const c2 = writer.end().chunk;

		/** @type {any[]} */
		const roots = [];
		const reader = new Reader(undefined, { receive: (v) => roots.push(v) });
		reader.read(c1);
		reader.read(c2);

		expect(roots[1].second).toBe(roots[0].first);
		expect(await roots[1].second).toEqual({ n: 1 });
	});

	test('writer.write and writer.end throw after writer.end()', () => {
		const writer = new Writer();
		writer.write(1);
		expect(writer.end().chunk).toBe('[0,0,1,"$."]');
		expect(() => writer.write(2)).toThrow('Stream has ended');
		expect(() => writer.end()).toThrow('Stream has ended');
	});

	test('reader.end() rejects pending promises with custom or default reason, is idempotent, and blocks further reads', async () => {
		let done_calls = 0;
		const reader = new Reader(undefined, { done: () => (done_calls += 1) });
		const out = /** @type {any} */ (reader.read('[0,0,{"p":"$P1"}]'));

		reader.end('custom cancel');
		reader.end('ignored second call');

		expect(reader.done).toBe(true);
		expect(reader.pending).toBe(0);
		expect(done_calls).toBe(1);
		await expect(out.p).rejects.toBe('custom cancel');
		expect(() => reader.read('[1,1,5]')).toThrow('Stream has ended');
	});

	test('custom createError operation is used for "$E" and "$!"', async () => {
		class CustomError {
			/** @param {string} message */
			constructor(message) {
				this.message = message;
			}
		}

		const r1 = new Reader(undefined, {
			operations: { createError: (msg) => new CustomError(msg) }
		});
		const v1 = /** @type {any} */ (r1.read('[0,0,{"a":"$P1","b":"$P2"}]'));
		r1.read('[1,-1,"$E","$!"]');

		const e1 = await v1.a.catch((/** @type {any} */ e) => e);
		const e2 = await v1.b.catch((/** @type {any} */ e) => e);
		expect(e1).toBeInstanceOf(CustomError);
		expect(e1.message).toBe('Promise rejected');
		expect(e2).toBeInstanceOf(CustomError);
		expect(e2.message).toBe('Stream aborted');
	});

	test('empty keep-alive chunk [start] is accepted', () => {
		const reader = new Reader();
		expect(reader.read('[0,0,{"a":1}]')).toEqual({ a: 1 });
		expect(reader.read('[1]')).toBeUndefined();
		expect(reader.read('[1,"$."]')).toBeUndefined();
		expect(reader.done).toBe(true);
	});

	test('allowReferences: false rejects cycles through promises in Writer', async () => {
		const obj = /** @type {any} */ ({});
		obj.p = Promise.resolve(obj);
		const writer = new Writer(undefined, { allowReferences: false });
		writer.write(obj);
		const c1 = writer.flush().chunk;
		await writer.settled();
		const { chunk: c2, errors } = writer.end();

		expect(errors).toHaveLength(1);
		expect(errors[0].error).toBeInstanceOf(DevalueError);
		expect(/** @type {Error} */ (errors[0].error).message).toContain('circular reference');

		const reader = new Reader(undefined, { allowReferences: false });
		const out = /** @type {any} */ (reader.read(c1));
		reader.read(c2);
		await expect(out.p).rejects.toThrow('Promise rejected');
	});

	test('Reader rejects invalid streaming chunks and refuses further reads after an error', async () => {
		/** @type {Array<[string, Array<string | unknown[]>, RegExp | string, { allowReferences?: boolean }?]>} */
		const cases = [
			['non-array object', ['{"a":1}'], 'Invalid input'],
			['non-array number', ['5'], 'Invalid input'],
			['empty array', ['[]'], 'Invalid input'],
			['string start', ['["0"]'], 'Invalid input'],
			['float start', ['[1.5]'], 'Invalid input'],
			['negative start', ['[-1,"$."]'], 'Invalid input'],
			['mismatched start', ['[3,0,{}]'], 'Invalid input'],
			['mismatched start on second chunk', ['[0,0,{}]', '[5,0,{}]'], 'Invalid input'],
			[
				'non-zero start with allowReferences: false',
				['[1,0,{}]'],
				'Invalid input',
				{ allowReferences: false }
			],
			['string id', ['[0,"0",{}]'], 'Invalid input'],
			['float id', ['[0,1.5,{}]'], 'Invalid input'],
			['unknown promise settlement', ['[0,1,"x"]'], 'Invalid input'],
			['unknown negative promise settlement', ['[0,-1,"x"]'], 'Invalid input'],
			['duplicate promise settlement', ['[0,0,"$P1",1,"a",1,"b"]'], 'Invalid input'],
			['bad trailing marker', ['[0,0,{},5]'], 'Invalid input'],
			['normal end with pending promise', ['[0,0,"$P1","$."]'], 'Invalid input'],
			['thenable as positive settlement', ['[0,0,"$P1",1,"$P1"]'], 'Invalid input'],
			['$E in root value', ['[0,0,"$E"]'], 'Invalid input'],
			['$. in root value', ['[0,0,"$."]'], 'Invalid input'],
			['$! in root value', ['[0,0,"$!"]'], 'Invalid input'],
			[
				'$R with allowReferences: false',
				['[0,0,[{},"$R0"]]'],
				/repeated reference/,
				{ allowReferences: false }
			],
			[
				'repeated $P with allowReferences: false',
				['[0,0,["$P1","$P1"]]'],
				/repeated reference/,
				{ allowReferences: false }
			],
			[
				'decreasing $P with allowReferences: false',
				['[0,0,["$P2","$P1"]]'],
				'Invalid input',
				{ allowReferences: false }
			],
			[
				'reused $P after settlement with allowReferences: false',
				['[0,0,"$P1",1,5]', '[0,0,"$P1",1,6]'],
				'Invalid input',
				{ allowReferences: false }
			]
		];

		for (const [label, chunks, expected, options] of cases) {
			const reader = new Reader(undefined, options);
			expect(() => {
				for (const c of chunks) reader.read(c);
			}, label).toThrow(expected);
			expect(reader.done, label).toBe(true);
			expect(() => reader.read('[0,"$."]'), label).toThrow('Stream has ended');
		}

		const r = new Reader();
		const v = /** @type {any} */ (r.read('[0,0,{"p":"$P1"}]'));
		expect(() => r.read('[99,1,5]')).toThrow('Invalid input');
		await expect(v.p).rejects.toThrow('Stream aborted');
	});

	test('Reader never touches promises made by a custom createPromise', async () => {
		const ctx = vm.createContext({});
		vm.runInContext(
			`
			globalThis.touched = [];
			const then = Promise.prototype.then;
			Promise.prototype.catch = function () { touched.push('catch'); };
			Promise.prototype.then = function () { touched.push('then'); };
			globalThis.createPromise = () => {
				let resolve, reject;
				const promise = new Promise((f, r) => { resolve = f; reject = r; });
				then.call(promise, undefined, () => {});
				promise.constructor = { get [Symbol.species]() { touched.push('species'); } };
				return { promise, resolve, reject };
			};
			`,
			ctx
		);

		const reader = new Reader(undefined, {
			operations: { createPromise: ctx.createPromise }
		});
		reader.read('[0,0,{"a":"$P1","b":"$P2","c":"$P3"}]');
		reader.read('[1,1,"ok",-2,"$E"]');
		reader.end();

		expect(ctx.touched).toEqual([]);
	});

	test('rejected promises nobody awaits do not cause unhandled rejections', async () => {
		/** @type {unknown[]} */
		const unhandled = [];
		/** @param {unknown} reason */
		const on_unhandled = (reason) => unhandled.push(reason);
		process.on('unhandledRejection', on_unhandled);

		try {
			const reader = new Reader(undefined, { allowReferences: false });
			reader.read('[0,0,{"a":"$P1","b":"$P2","c":"$P3"}]');
			reader.read('[0,-1,"$E",-2,{"x":1}]');
			reader.end();

			await new Promise((r) => setTimeout(r, 20));
			expect(unhandled).toEqual([]);
		} finally {
			process.off('unhandledRejection', on_unhandled);
		}
	});

	test('onError is given every serialization error, however the stream is written and ended', async () => {
		for (const create of [stringifyStream, flattenStream]) {
			/** @type {Array<[any, Promise<unknown>]>} */
			const seen = [];
			/** @type {StreamOptions} */
			const options = {
				transformError: () => () => {},
				onError: (error, promise) => seen.push([error, promise])
			};

			const value = {
				a: Promise.resolve({ fn() {} }),
				b: Promise.reject(1),
				c: Promise.resolve(1)
			};
			for await (const _ of create(value, undefined, options).tail);
			expect(seen.map(([error, promise]) => [error.path, promise])).toEqual([
				['.a.fn', value.a],
				['.b', value.b]
			]);

			seen.length = 0;
			const controller = new AbortController();
			const { tail } = create(
				{ a: Promise.resolve(() => {}), never: new Promise(() => {}) },
				undefined,
				{
					...options,
					signal: controller.signal
				}
			);
			await new Promise((f) => setTimeout(f));
			controller.abort();
			for await (const _ of tail);
			expect(seen.map(([error]) => error.path)).toEqual(['.a']);
		}
	});

	test('done is called once when a chunk is invalid', () => {
		let calls = 0;
		const reader = new Reader(undefined, { done: () => (calls += 1) });
		reader.read('[0,0,{}]');
		expect(() => reader.read('[9]')).toThrow('Invalid input');
		reader.end();
		expect(calls).toBe(1);
	});

	test('an error in receive is thrown after the chunk is applied, and the stream stays open', async () => {
		/** @type {any[]} */
		const roots = [];
		const reader = new Reader(undefined, {
			receive: (root) => {
				roots.push(root);
				if (root.fail) throw new Error(root.fail);
			}
		});
		reader.read('[0,0,{"a":"$P1","b":"$P2"}]');
		expect(() => reader.read('[1,0,{"fail":"one"},0,{"fail":"two"},1,"$R1"]')).toThrow('one');
		expect(await roots[0].a).toBe(roots[1]);
		expect(reader.done).toBe(false);

		expect(() => reader.read('[3,0,{"fail":"three"},2,"$R2","$."]')).toThrow('three');
		expect(await roots[0].b).toBe(roots[2]);
		expect(reader.done).toBe(true);
	});

	test('an invalid chunk wins over an error in receive', () => {
		const reader = new Reader(undefined, {
			receive: () => {
				throw new Error('receive');
			}
		});
		expect(() => reader.read('[0,0,{},9,1]')).toThrow('Invalid input');
		expect(reader.done).toBe(true);
	});

	test('a write or flush from a reducer throws, and leaves the writer as it was', () => {
		for (const method of /** @type {const} */ (['write', 'flush'])) {
			const shared = { shared: true };
			/** @type {Writer} */
			const writer = new Writer({
				Tag: (value) => {
					if (value?.tag) writer[method](shared);
				}
			});
			writer.write(shared);
			expect(() => writer.write([shared, { tag: true }])).toThrow('Cannot write or flush');
			writer.write([shared]);
			expect(writer.end().chunk).toBe('[0,0,{"shared":true},0,["$R0"],"$."]');
		}
	});

	test('a read from receive throws, and the rest of the chunk is still read', () => {
		/** @type {any[]} */
		const roots = [];
		/** @type {Reader} */
		const reader = new Reader(undefined, {
			receive: (root) => {
				roots.push(root);
				if (root.first) reader.read('[1,0,{}]');
			}
		});
		expect(() => reader.read('[0,0,{"first":true},0,{},0,"$R1"]')).toThrow('Cannot read a chunk');
		expect(roots).toHaveLength(3);
		expect(roots[2]).toBe(roots[1]);
	});

	test('a reducer can end the stream while a result is being written', async () => {
		/** @type {Writer} */
		const writer = new Writer({
			Tag: (value) => {
				if (value?.tag) writer.end();
			}
		});
		writer.write([Promise.resolve({ tag: true })]);
		await writer.settled();
		expect(writer.done).toBe(true);
		expect(writer.pending).toBe(0);
	});

	test('error paths run from the root through every promise, without disturbing the stream', async () => {
		for (const allowReferences of [true, false]) {
			const shared = { id: 1 };
			const make = () => ({
				list: [
					0,
					Promise.resolve(new Map([['key', Promise.resolve({ shared, deep: [() => {}] })]]))
				]
			});

			const expected = await stringifyAsync(make(), undefined, { allowReferences }).catch((e) => e);
			expect(expected.path).toBe('.list[1].get("key").deep[0]');

			const writer = new Writer(undefined, { allowReferences });
			writer.write({ shared });
			const value = make();
			writer.write(value);
			const head = writer.flush().chunk;
			await writer.settled();
			const { chunk, errors } = writer.flush();
			expect(errors).toHaveLength(1);
			expect(/** @type {any} */ (errors[0].error).path).toBe(expected.path);
			expect(/** @type {any} */ (errors[0].error).root).toBe(value);
			writer.write({ shared });

			/** @type {any[]} */
			const roots = [];
			const reader = new Reader(undefined, { allowReferences, receive: (v) => roots.push(v) });
			for (const c of [head, chunk, writer.end().chunk]) reader.read(c);
			expect(roots[2]).toEqual({ shared });
			expect(roots[2].shared === roots[0].shared).toBe(allowReferences);
		}
	});

	test('an error path leaves out a promise that is no longer where it was found', async () => {
		const writer = new Writer();
		/** @type {any} */
		const value = { a: Promise.resolve({ fn() {} }) };
		writer.write(value);
		delete value.a;
		await writer.settled();
		expect(/** @type {any} */ (writer.end().errors[0].error).path).toBe('.fn');
	});

	test('transformError can return any thenable', async () => {
		const reasons = [
			[vm.runInNewContext('Promise.resolve({ from: "vm" })'), '{"from":"vm"}'],
			[{ then: (/** @type {any} */ f) => f({ from: 'then' }) }, '{"from":"then"}'],
			[{ then: (/** @type {any} */ _, /** @type {any} */ r) => r('no') }, '"$E"']
		];

		for (const [reason, expected] of reasons) {
			const writer = new Writer(undefined, { transformError: () => reason });
			writer.write(Promise.reject(1));
			await writer.settled();
			expect(writer.end().chunk).toBe(`[0,0,"$P1",-1,${expected},"$."]`);
		}
	});

	test('what transformError returns is only inspected through operations', async () => {
		const touched = /** @type {string[]} */ ([]);
		const trap =
			(/** @type {any} */ _, /** @type {string} */ name) =>
			(/** @type {any[]} */ ...args) => {
				touched.push(name);
				return /** @type {any} */ (Reflect)[name](...args);
			};
		const reason = new Proxy({}, new Proxy({}, { get: trap }));
		const promise = Promise.reject(1);
		const writer = new Writer(undefined, {
			transformError: () => reason,
			operations: {
				isThenable: (value) => value === promise,
				tagOf: () => 'Object',
				shapeOf: () => ({ kind: 'plain', keys: [] })
			}
		});
		writer.write(promise);
		await writer.settled();
		expect(writer.end().chunk).toBe('[0,0,"$P1",-1,{},"$."]');
		expect(touched).toEqual([]);
	});

	test('two-stage revivers work across chunks', async () => {
		class Node {
			/** @param {string} name */
			constructor(name) {
				this.name = name;
				/** @type {Node | null} */
				this.next = null;
			}
		}

		const a = new Node('a');
		a.next = a;

		const reducers = {
			Node: (/** @type {any} */ v) => v instanceof Node && [v.name, v.next]
		};
		const revivers = {
			Node: {
				create: () => new Node(''),
				fill: (/** @type {Node} */ node, /** @type {[string, Node]} */ [name, next]) => {
					node.name = name;
					node.next = next;
				}
			}
		};

		const { head, tail } = stringifyStream(
			{ node: a, later: Promise.resolve({ ref: a }) },
			reducers
		);
		const reader = new Reader(revivers);
		const out = /** @type {any} */ (reader.read(head));
		for await (const c of tail) reader.read(c);

		expect(out.node).toBeInstanceOf(Node);
		expect(out.node.name).toBe('a');
		expect(out.node.next).toBe(out.node);
		expect((await out.later).ref).toBe(out.node);
	});
});
