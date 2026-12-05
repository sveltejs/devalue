/**
 * Replaces every promise in a value with what it resolved to, in place, the
 * promises inside those results included. A value read back from
 * `stringifyAsync` can then be compared with the data that went in
 * @param {any} root
 */
export async function settle(root) {
	const seen = new Set();

	/** @param {any} value */
	async function visit(value) {
		while (value instanceof Promise) value = await value;

		if (value === null || typeof value !== 'object' || seen.has(value)) return value;
		seen.add(value);

		if (value instanceof Map) {
			const entries = [];
			for (const [key, item] of [...value]) entries.push([await visit(key), await visit(item)]);

			value.clear();
			for (const [key, item] of entries) value.set(key, item);
		} else if (value instanceof Set) {
			const items = [];
			for (const item of [...value]) items.push(await visit(item));

			value.clear();
			for (const item of items) value.add(item);
		} else if (!ArrayBuffer.isView(value) && !(value instanceof ArrayBuffer)) {
			for (const key of Object.keys(value)) {
				const item = value[key];
				const settled = await visit(item);
				if (settled !== item) value[key] = settled;
			}
		}

		return value;
	}

	return visit(root);
}
