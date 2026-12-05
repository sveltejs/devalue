---
'devalue': major
---

breaking: reducers passed to `stringify` and `stringifyAsync` are only called on objects and functions. Strings, numbers, booleans, BigInts, `null` and `undefined` are always written as themselves
