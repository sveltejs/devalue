---
'devalue': major
---

breaking: `stringify` and `stringifyAsync` write a new format, which is faster to write and to parse and compresses better. Payloads written by earlier versions can no longer be parsed

breaking: a reviver named after a built-in type such as `Map` or `Set` is given the whole of what it was written as, for example every key and value of a `Map`, instead of only the first. A `RegExp` reviver is given `[source, flags]` instead of only the source, and a `Date` reviver is given the time in milliseconds (`NaN` for an invalid date) instead of an ISO string

breaking: the `toISOString` and `fromISOString` operations are replaced by `timeOf(date)`, which returns the time in milliseconds, and `fromTime(time)`, which creates a Date from it
