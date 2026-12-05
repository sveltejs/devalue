---
'devalue': major
---

breaking: a reviver is called once, with its whole payload. A custom value whose payload refers back to the value itself now throws `Invalid circular reference`, where before its reviver was called early with the payload so far and then again. For types whose values can contain themselves, pass a two-stage reviver, `{ create, fill }`: `create` makes the value before its payload is read, and `fill` is given the value and the whole payload
