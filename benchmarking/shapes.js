import { records } from './records.js';

// Values that the parse and stringify benchmarks share

export class Vector {
	/**
	 * @param {number} x
	 * @param {number} y
	 */
	constructor(x, y) {
		this.x = x;
		this.y = y;
	}
}

/** @type {Record<string, (value: any) => any>} */
export const reducers = { Vector: (v) => v instanceof Vector && [v.x, v.y] };

/** @type {Record<string, (value: any) => any>} */
export const revivers = { Vector: ([x, y]) => new Vector(x, y) };

const authors = Array.from({ length: 10 }, (_, i) => ({ id: i, name: `Author ${i}` }));

/**
 * Like `records`, but every record's author is one of 10 shared objects, as
 * when rows from a database join point at the same entities
 * @param {number} length
 */
export function shared_records(length) {
	return records(length).map((record, i) => ({ ...record, author: authors[i % 10] }));
}

/** 2,000 custom values, each used once */
export const vectors = Array.from({ length: 2000 }, (_, i) => ({
	id: i,
	at: new Vector(i, i + 1)
}));

/** 2,000 references to 200 custom values */
export const shared_vectors = (() => {
	const pool = Array.from({ length: 200 }, (_, i) => new Vector(i, -i));
	return Array.from({ length: 2000 }, (_, i) => ({ id: i, at: pool[i % 200] }));
})();
