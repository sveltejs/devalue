---
'devalue': major
---

breaking: `uneval`, `stringify` and `stringifyAsync` skip an object's symbol keys, as `JSON.stringify` does, instead of throwing `Cannot stringify POJOs with symbolic keys`
