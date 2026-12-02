import { parse, stringify } from '../../src/index.js';
import { records } from '../records.js';
import { reducers, revivers, shared_records, shared_vectors, vectors } from '../shapes.js';
import { fastest_test } from '../utils.js';

/**
 * Parses what this version's `stringify` writes for `value`
 * @param {string} label
 * @param {any} value
 * @param {number} iterations
 * @param {boolean} [custom] whether `value` has custom types in it
 */
function benchmark(label, value, iterations, custom = false) {
	const json = custom ? stringify(value, reducers) : stringify(value);
	const r = custom ? revivers : undefined;

	return {
		label: `parse: ${label}`,
		async fn() {
			for (let i = 0; i < iterations; i += 1) parse(json, r);
			return fastest_test(3, () => {
				for (let i = 0; i < iterations; i += 1) parse(json, r);
			});
		}
	};
}

export default [
	benchmark('small object', { id: 42, name: 'Jane Smith', roles: ['admin', 'editor'] }, 100000),
	benchmark('100 records', records(100), 500),
	benchmark('1000 records', records(1000), 50),
	benchmark('1000 records, shared authors', shared_records(1000), 50),
	benchmark(
		'unique short strings',
		Array.from({ length: 1000 }, (_, i) => `item-${i}`),
		2000
	),
	benchmark('repeated long strings', Array(1000).fill('x'.repeat(256)), 200),
	benchmark(
		'string Map',
		new Map(Array.from({ length: 1000 }, (_, i) => [`key-${i}`, `value-${i}`])),
		500
	),
	benchmark(
		'1000 numbers',
		Array.from({ length: 1000 }, (_, i) => i / 7),
		1000
	),
	benchmark('2000 custom values', vectors, 50, true),
	benchmark('2000 refs to 200 custom values', shared_vectors, 50, true)
];
