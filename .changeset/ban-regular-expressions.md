---
'devalue': major
---

breaking: regular expressions are no longer supported by default. `uneval`, `stringify` and `stringifyAsync` throw on one, and the `regExpInfo` and `fromRegExpInfo` operations are removed. To support them, use the exported `regexpReplacer`, `regexpReducer` and `regexpReviver`, or `unsafeReplacer`, `unsafeReducers` and `unsafeRevivers`
