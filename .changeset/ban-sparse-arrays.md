---
'devalue': major
---

breaking: sparse arrays (arrays with holes) are no longer supported by default. `uneval`, `stringify` and `stringifyAsync` throw on one, and the `indicesOf` and `createSparseArray` operations and the `filterArrayIndices` export are removed. To support them, use the exported `sparseArrayReplacer`, `sparseArrayReducer` and `sparseArrayReviver`, or `unsafeReplacer`, `unsafeReducers` and `unsafeRevivers`
