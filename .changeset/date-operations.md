---
'devalue': major
---

breaking: the `toISOString` and `fromISOString` operations are replaced by `timeOf(date)`, which returns the time in milliseconds, and `fromTime(time)`, which creates a `Date` from it
