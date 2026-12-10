---
'devalue': major
---

breaking: a reviver named after a built-in type, such as `Map` or `Date`, no longer takes that type over. Built-in types are always read as themselves, and a reviver is only given values of its own custom type
