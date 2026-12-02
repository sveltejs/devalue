---
'devalue': major
---

breaking: a value written by `stringifyAsync` is parsed with a promise wherever it had one, where earlier versions put what the promise resolved to
