/**
 * Parse options that make the reader build every value through the operations.
 * It does that when any operation that builds a plain array or object is not
 * the default one. This one does what the default does
 */
export const through_operations = { operations: { fromPrimitive: (value) => value } };
