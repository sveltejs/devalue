---
'devalue': patch
---

fix: `uneval` throws a `DevalueError` instead of overflowing the stack when a custom value refers to itself through its replacement
