// The largest valid value for a JavaScript array's `length` property,
// and the largest valid array index (one less than the max length).
export const MAX_ARRAY_LEN = 2 ** 32 - 1;
export const MAX_ARRAY_INDEX = MAX_ARRAY_LEN - 1;

// strings at least this long are written once per payload and referenced after that
export const MIN_SHARED_STRING = 32;

// the digit after `$T` in a payload is an index into this list
export const TEMPORAL_TYPES = [
	'Temporal.Duration',
	'Temporal.Instant',
	'Temporal.PlainDate',
	'Temporal.PlainTime',
	'Temporal.PlainDateTime',
	'Temporal.PlainMonthDay',
	'Temporal.PlainYearMonth',
	'Temporal.ZonedDateTime'
];

export const VIEW_TYPES = /* @__PURE__ */ new Set([
	'Int8Array',
	'Uint8Array',
	'Uint8ClampedArray',
	'Int16Array',
	'Uint16Array',
	'Float16Array',
	'Int32Array',
	'Uint32Array',
	'Float32Array',
	'Float64Array',
	'BigInt64Array',
	'BigUint64Array',
	'DataView'
]);
