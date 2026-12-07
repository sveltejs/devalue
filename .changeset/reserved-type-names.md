---
'devalue': major
---

breaking: a reviver named after a built-in type, such as `Map` or `Date`, no longer takes that type over. A reducer or reviver named `Map`, `Set`, `Object`, `null`, `DataView` or after a typed array such as `Uint8Array` throws, since those names are used for built-in types in the output
