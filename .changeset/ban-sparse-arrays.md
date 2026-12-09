---
'devalue': major
---

breaking: sparse arrays (arrays with holes) are no longer supported. `uneval`, `stringify` and `stringifyAsync` throw on one, and the `indicesOf` and `createSparseArray` operations and the `filterArrayIndices` export are removed
