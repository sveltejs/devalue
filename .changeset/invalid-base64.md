---
'devalue': patch
---

fix: `parse` rejects malformed base64 in `$B` values instead of silently dropping invalid characters on Node, where `Buffer.from` would otherwise turn them into a shorter buffer
