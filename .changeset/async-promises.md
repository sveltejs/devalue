---
'devalue': major
---

breaking: `stringifyAsync` no longer elides promises

feat: `ParseOperations` gains `createPromise`, which creates each promise a parsed value holds, and `isThenable`, which says whether what a promise resolved to is a thenable, so that custom operations control both
