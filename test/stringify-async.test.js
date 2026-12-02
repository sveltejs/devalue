import { execFileSync } from 'node:child_process';
import { describe, test } from 'vitest';

describe('stringifyAsync: rejection handling', () => {
	// Run each regression in isolation so an unhandled internal rejection fails the
	// test without terminating the test runner or relying on its rejection handlers.
	function in_subprocess(fn) {
		execFileSync(
			process.execPath,
			[
				'--unhandled-rejections=strict',
				'--input-type=module',
				'--eval',
				`
				import assert from 'node:assert/strict';
				import { setTimeout as delay } from 'node:timers/promises';
				import { stringifyAsync } from ${JSON.stringify(new URL('../src/index.js', import.meta.url).href)};
				await (${fn})({ assert, delay, stringifyAsync });
			`
			],
			{ timeout: 5000, stdio: 'pipe' }
		);
	}

	test('handles a later promise rejecting before an earlier one resolves', () => {
		in_subprocess(async ({ assert, delay, stringifyAsync }) => {
			const error = new Error('fetch failed');
			try {
				await stringifyAsync({ slow: delay(50, 42), failing: Promise.reject(error) });
				assert.fail('should have thrown');
			} catch (e) {
				assert.strictEqual(e, error);
			}
		});
	});

	test('handles promises discovered while resolving another promise', () => {
		in_subprocess(async ({ assert, delay, stringifyAsync }) => {
			const error = new Error('nested failure');
			try {
				await stringifyAsync({
					slow: delay(50, 42),
					nested: Promise.resolve().then(() => ({ failing: Promise.reject(error) }))
				});
				assert.fail('should have thrown');
			} catch (e) {
				assert.strictEqual(e, error);
			}
		});
	});

	test('handles remaining rejections after the returned promise rejects', () => {
		in_subprocess(async ({ assert, delay, stringifyAsync }) => {
			const error = new Error('first failure');
			try {
				await stringifyAsync({
					first: Promise.reject(error),
					later: delay(10).then(() => {
						throw new Error('later failure');
					}),
					nested: delay(20).then(() => ({ failing: Promise.reject(new Error('nested failure')) }))
				});
				assert.fail('should have thrown');
			} catch (e) {
				assert.strictEqual(e, error);
			}
			await delay(50);
		});
	});

	test('handles pending rejections when synchronous traversal throws', () => {
		in_subprocess(async ({ assert, delay, stringifyAsync }) => {
			try {
				await stringifyAsync({
					failing: Promise.reject(new Error('fetch failed')),
					invalid: () => {}
				});
				assert.fail('should have thrown');
			} catch (e) {
				assert.strictEqual(e.name, 'DevalueError');
				assert.strictEqual(e.message, 'Cannot stringify a function');
			}
			await delay(50);
		});
	});

	test('handles serialization errors in a later resolved promise', () => {
		in_subprocess(async ({ assert, delay, stringifyAsync }) => {
			try {
				await stringifyAsync({ slow: delay(50, 42), invalid: Promise.resolve(() => {}) });
				assert.fail('should have thrown');
			} catch (e) {
				assert.strictEqual(e.name, 'DevalueError');
				assert.strictEqual(e.message, 'Cannot stringify a function');
			}
		});
	});

	test('reports a rejection without waiting for the promises before it', () => {
		in_subprocess(async ({ assert, delay, stringifyAsync }) => {
			const error = new Error('fetch failed');
			const start = performance.now();

			try {
				await stringifyAsync({
					slow: delay(200, 42),
					failing: delay(5).then(() => Promise.reject(error))
				});
				assert.fail('should have thrown');
			} catch (e) {
				assert.strictEqual(e, error);
				assert.ok(performance.now() - start < 150);
			}
		});
	});

	test('reports a value that cannot be serialized before it waits for anything', () => {
		in_subprocess(async ({ assert, delay, stringifyAsync }) => {
			const start = performance.now();

			try {
				await stringifyAsync({ slow: delay(200, 42), nested: [{ invalid: () => {} }] });
				assert.fail('should have thrown');
			} catch (e) {
				assert.strictEqual(e.message, 'Cannot stringify a function');
				assert.strictEqual(e.path, '.nested[0].invalid');
				assert.ok(performance.now() - start < 150);
			}
		});
	});

	test('reads everything that is not behind a promise straight away', () => {
		in_subprocess(async ({ assert, delay, stringifyAsync }) => {
			let reads = 0;
			const value = {
				slow: delay(20, 1),
				get later() {
					reads += 1;
					return 2;
				}
			};

			const pending = stringifyAsync(value);
			const before = reads;
			assert.ok(before > 0);

			await pending;
			assert.strictEqual(reads, before);
		});
	});

	test('writes a value as it was when it was read, whatever happens to it afterwards', () => {
		in_subprocess(async ({ assert, delay, stringifyAsync }) => {
			const session = { tags: ['a'] };
			const guest = { name: 'guest' };
			const value = {
				session,
				users: [{ name: 'admin' }, guest],
				slow: delay(20, 'done'),
				owner: guest
			};

			const pending = stringifyAsync(value);
			await delay(5);

			// none of this was there when the value was read
			session.tags.push({ note: 'added while waiting' }, '$D0', new Date(0), () => {});
			value.extra = '$u';

			assert.strictEqual(
				await pending,
				'["$A",["$G",{"session":{"tags":["a"]},"users":[{"name":"admin"},{"name":"guest"}],"slow":"$P1","owner":"$R5"}],1,"done"]'
			);
		});
	});

	test('reads what a promise resolved to when it settles', () => {
		in_subprocess(async ({ assert, delay, stringifyAsync }) => {
			const result = { state: 'early' };
			const pending = stringifyAsync({ first: delay(20, result), second: delay(40, 1) });

			await delay(5);
			result.state = 'when it settled';
			await delay(25);
			result.state = 'late';

			assert.strictEqual(
				await pending,
				'["$A",{"first":"$P1","second":"$P2"},1,{"state":"when it settled"},2,1]'
			);
		});
	});

	test('handles rejected thenables', () => {
		in_subprocess(async ({ assert, delay, stringifyAsync }) => {
			const error = new Error('thenable failure');
			try {
				await stringifyAsync({
					slow: delay(50, 42),
					failing: { then: (resolve, reject) => reject(error) }
				});
				assert.fail('should have thrown');
			} catch (e) {
				assert.strictEqual(e, error);
			}
		});
	});
});
