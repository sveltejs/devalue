---
'devalue': patch
---

perf: `uneval` is up to 40% faster on plain objects, arrays, strings and numbers. Arrays are now read by index, so a custom `Symbol.iterator` on an array no longer changes its output
