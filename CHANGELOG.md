# devalue changelog

## 7.0.0

### Major Changes

- a0c3fa4: breaking: `stringifyAsync` no longer elides promises
- 1f0bd8a: breaking: regular expressions are no longer supported by default. `uneval`, `stringify` and `stringifyAsync` throw on one, and the `regExpInfo` and `fromRegExpInfo` operations are removed. To support them, use the exported `regexpReplacer`, `regexpReducer` and `regexpReviver`
- 1f0bd8a: breaking: sparse arrays (arrays with holes) are no longer supported. `uneval`, `stringify` and `stringifyAsync` throw on one, and the `indicesOf` and `createSparseArray` operations and the `filterArrayIndices` export are removed
- a0c3fa4: breaking: a reviver named after a built-in type, such as `Map` or `Date`, no longer takes that type over. Built-in types are always read as themselves, and a reviver is only given values of its own custom type
- a0c3fa4: breaking: the `toISOString` and `fromISOString` operations are replaced by `timeOf(date)`, which returns the time in milliseconds, and `fromTime(time)`, which creates a `Date` from it
- a0c3fa4: breaking: reducers passed to `stringify` and `stringifyAsync` are only called on objects and functions. Strings, numbers, booleans, BigInts, `null` and `undefined` are always written as themselves
- a0c3fa4: breaking: `stringify` and `stringifyAsync` can read a property of the value more than once
- a0c3fa4: breaking: `uneval`, `stringify` and `stringifyAsync` skip an object's symbol keys, as `JSON.stringify` does, instead of throwing `Cannot stringify POJOs with symbolic keys`
- a0c3fa4: breaking: `stringify` and `stringifyAsync` write a new format, which is faster to write and to parse and compresses better. Payloads written by earlier versions can no longer be parsed
- a0c3fa4: breaking: a reviver is called once, with its whole payload. A custom value whose payload refers back to the value itself now throws `Invalid circular reference`, where before its reviver was called early with the payload so far and then again. For types whose values can contain themselves, pass a two-stage reviver, `{ create, fill }`: `create` makes the value before its payload is read, and `fill` is given the value and the whole payload

### Minor Changes

- a0c3fa4: feat: `stringifyAsync` rejects with the first failure it sees, without waiting for promises that come before it in the value
- 0a92e80: feat: add `flatten` and `flattenAsync`, which give what `stringify` and `stringifyAsync` would write as a value that can go inside a larger JSON document, to be read back with `unflatten`
- a0c3fa4: feat: `ParseOperations` gains `createPromise`, which creates each promise a parsed value holds, and `isThenable`, which says whether what a promise resolved to is a thenable, so that custom operations control both
- a0c3fa4: feat: add an `allowReferences` option to `parse`, `unflatten`, `stringify` and `stringifyAsync`. Setting it to `false` rules out repeated and cyclical references
- 6239bdb: feat: an `uneval` replacer can return `{ create, fill }` to write a custom value that contains itself

### Patch Changes

- 6239bdb: fix: `uneval` throws a `DevalueError` instead of overflowing the stack when a custom value refers to itself through its replacement

## 6.0.4

### Patch Changes

- 7c3ef2e: fix: fall back when `String.prototype.isWellFormed` is unavailable (Node 18, Chrome < 111)

## 6.0.3

### Patch Changes

- 5cd712a: perf: use native `JSON.stringify` for strings that need escaping, instead of a per-character loop
- b49ae34: chore: lower required node version to >=18
- c411e5e: fix: use explicit `.js` extension in type imports for `nodenext` compatibility

## 6.0.2

### Patch Changes

- 12ad9d6: chore: remove dts-buddy

## 6.0.1

### Patch Changes

- c13cf6a: fix: populate `error.path` for values reached through a promise in `stringifyAsync`
- 6156b2e: perf: `stringify` and `uneval` skip per-character escaping for strings with nothing to escape
- e7a9a73: fix: throw `Invalid input` instead of a raw `TypeError` for malformed typed array and boxed primitive payloads
- 6156b2e: perf: only format path when an error is raised
- 6156b2e: perf: cache quoted property names
- 9e44253: Fix `uneval` for typed array views whose backing buffer ends with a partial element

## 6.0.0

### Major Changes

- afb3cb4: breaking: use tagged template `js` for uneval replacers instead of nested `uneval`
- 3100507: breaking: require Node 22.17 or newer

### Minor Changes

- afb3cb4: feat: support cyclic custom objects

### Patch Changes

- ac295fb: fix: escape unpaired surrogates so uneval/stringify output survives UTF-8 transport

## 5.9.4

### Patch Changes

- 067b125: perf: annotate module-level `Object.freeze` calls as pure so unused operation tables tree-shake

## 5.9.3

### Patch Changes

- 6861dbb: fix: avoid scanning sparse array holes in `uneval` traversal and shared-array population
- 9ec5130: fix: reject non-string null-prototype object keys in `parse` and `unflatten` to prevent bypassing the `__proto__` check
- dae8153: fix: prevent unhandled internal rejections in `stringifyAsync` when serializing multiple promises
- 84f6f67: fix: prevent quadratic `uneval` output expansion for repeated strings and bigints
- 6861dbb: fix: avoid eager allocation when evaluating sparse arrays emitted by `uneval`
- 8f8d78e: fix: validate revived backing buffers before constructing typed arrays
- 46dc877: fix: serialize only the visible bytes of Node Buffers in `stringify`, `stringifyAsync` and `uneval`, preventing disclosure of unrelated data from their shared allocation pool

## 5.9.2

### Patch Changes

- 8b2a456: fix: reject out-of-bounds indices

## 5.9.1

### Patch Changes

- 39457ce: fix: `uneval` emits valid JS for graphs with more than 65534 repeated references
- 686e379: fix: emit valid JS for Node `Buffer` in `uneval`
- 376b65c: fix: preserve `-0` in float typed arrays in `uneval`

## 5.9.0

### Minor Changes

- 07d6a38: feat: export `filterArrayIndices`, the array-index filtering used by the `indicesOf` stringify operation, so custom operations can reuse it instead of reimplementing it
- 07d6a38: feat: add pluggable `operations` option to `parse`/`unflatten`, allowing customization of how values are constructed while reviving (e.g. cross-realm or foreign-runtime revival)
- 5b53532: feat: add pluggable `operations` option to `stringify`/`stringifyAsync`, allowing customization of how values are introspected during serialization (e.g. side-effect-free or foreign-runtime serialization)

## 5.8.2

### Patch Changes

- 48cc81f: fix: serialize DataView subviews with the correct byte offset and length
- cd6da94: fix: resolve circular references through custom revivers when payload is already hydrated
- 29a3382: fix: `uneval` now produces valid output for a repeated empty `Map` or `Set`
- 8c0db06: fix: serialize Temporal values referenced more than once in `uneval`
- 3770846: fix: emit valid JS for `BigInt64Array` and `BigUint64Array` in `uneval`
- 756265a: fix: preserve shared-reference identity for Map keys in `uneval`
- faa8a05: fix: emit uneval reconstructions before the statements that reference them
- 06129ad: fix: do not grow sparse arrays by one slot in uneval

## 5.8.1

### Patch Changes

- 206ca67: fix: force sparse arrays to allocate sparsely

## 5.8.0

### Minor Changes

- c5115b0: feat: add `stringifyAsync` for async serialization

## 5.7.1

### Patch Changes

- 8becc7c: fix: handle regexes consistently in uneval's value and reference formats

## 5.7.0

### Minor Changes

- df2e284: feat: use native alternatives to encode/decode base64
- 498656e: feat: add `DataView` support
- a210130: feat: whitelist `Float16Array`
- df2e284: feat: simplify TypedArray slices

### Patch Changes

- 5590634: fix: get `uneval` type handling up to parity with `stringify`
- 57f73fc: fix: correctly support boxed bigints and sentinel values

## 5.6.4

### Patch Changes

- 87c1f3c: fix: reject `__proto__` keys in malformed `Object` wrapper payloads

  This validates the `"Object"` parse path and throws when the wrapped value has an own `__proto__` key.

- 40f1db1: fix: ensure sparse array indices are integers
- 87c1f3c: fix: disallow `__proto__` keys in null-prototype object parsing

  This disallows `__proto__` keys in the `"null"` parse path so null-prototype object hydration cannot carry that key through parse/unflatten.

## 5.6.3

### Patch Changes

- 0f04d4d: fix: Properly handle `__proto__`
- 819f1ac: fix: better encoding for sparse arrays

## 5.6.2

### Patch Changes

- 1175584: fix: validate input for `ArrayBuffer` parsing
- e46afa6: fix: validate input for typed arrays
- 1175584: fix: more helpful errors for inputs causing stack overflows

## 5.6.1

### Patch Changes

- 2161d44: fix: add hasOwn check before calling reviver

## 5.6.0

### Minor Changes

- a3d09d4: feat: expose `DevalueError` for `instanceof` checks in `catch` clauses
- a3d09d4: feat: add `value` and `root` properties in `DevalueError` instances

## 5.5.0

### Minor Changes

- 828fa1c: Enable support for custom reducer/reviver for "function" values

## 5.4.2

### Patch Changes

- 5c26c0d: fix: allow custom revivers to revive things serialized by builtin reducers

## 5.4.1

### Patch Changes

- ca3c7b6: chore: Remove impossible `void` type from replacer's `uneval`

## 5.4.0

### Minor Changes

- 9306d09: feat: pass `uneval` to replacer, for handling nested custom types

### Patch Changes

- b617c7c: perf: shrink `uneval` output with null-proto objects

## 5.3.2

### Patch Changes

- 0623a47: fix: disallow array method access when parsing
- 0623a47: fix: disallow `__proto__` properties on objects

## 5.3.1

### Patch Changes

- ae904c5: fix: correctly differentiate between +0 and -0

## 5.3.0

### Minor Changes

- 2896e7b: feat: support Temporal
- fec694d: feat: support `URL` and `URLSearchParams` objects

## 5.2.1

### Patch Changes

- e46f4c8: fix: handle repeated array buffers and subarrays
- 2dfa504: fix: handle custom classes with null proto as pojo

## 5.2.0

- Handle custom classes with null proto as pojo ([#95](https://github.com/sveltejs/devalue/pull/95))

## 5.1.1

- Only iterate over own properties of reducers ([#80](https://github.com/Rich-Harris/devalue/pull/80))

## 5.1.0

- Handle typed arrays and array buffers ([#69](https://github.com/Rich-Harris/devalue/pull/69))
- Add `sideEffects: false` to `package.json` ([#81](https://github.com/Rich-Harris/devalue/pull/81))
- Better errors when keys are invalid identifiers ([#82](https://github.com/Rich-Harris/devalue/pull/82))

## 5.0.0

- Ignore non-enumerable symbolic keys ([#78](https://github.com/Rich-Harris/devalue/pull/78))

## 4.3.3

- Support invalid dates ([#61](https://github.com/Rich-Harris/devalue/pull/61))
- Fix incorrect `error.path` when object contains a map ([#64](https://github.com/Rich-Harris/devalue/pull/64))

## 4.3.2

- Better type declarations ([#66](https://github.com/Rich-Harris/devalue/pull/66))

## 4.3.1

- Faster ([#65](https://github.com/Rich-Harris/devalue/pull/65))

## 4.3.0

- Support custom types ([#58](https://github.com/Rich-Harris/devalue/pull/58))

## 4.2.3

- Correctly escape control characters ([#57](https://github.com/Rich-Harris/devalue/pull/57))

## 4.2.2

- Remove `pkg.main` ([#56](https://github.com/Rich-Harris/devalue/pull/56))

## 4.2.1

- Re-use internal helper ([#55](https://github.com/Rich-Harris/devalue/pull/55))

## 4.2.0

- Add `unflatten` ([#48](https://github.com/Rich-Harris/devalue/pull/48))

## 4.1.0

- Only deduplicate non-primitives ([#44](https://github.com/Rich-Harris/devalue/pull/44))
- Error on invalid input ([#43](https://github.com/Rich-Harris/devalue/pull/43))
- Fix `pkg.exports` ([#45](https://github.com/Rich-Harris/devalue/pull/45))

## 4.0.1

- Remove `devalue` export so that run time errors become build time errors

## 4.0.0

- Rename `devalue` function to `uneval`
- Add `parse` and `stringify` functions

## 3.1.3

- Add `pkg.main`

## 3.1.2

- Include `pkg.types`

## 3.1.1

- Include `types` in `pkg.files`

## 3.1.0

- Include `path` in error object if value is unserializable

## 3.0.1

- Prevent duplicate parameter names ([#33](https://github.com/Rich-Harris/devalue/pull/33))

## 3.0.0

- Convert to ESM
- Change `import devalue` to `import { devalue }`
- Support `BigInt`

## 2.0.1

- Prevent regex XSS vulnerability in non-Node environments

## 2.0.0

- Change license to MIT

## 1.1.1

- Prevent object key XSS vulnerability ([#19](https://github.com/Rich-Harris/devalue/issues/19))

## 1.1.0

- Escape lone surrogates ([#13](https://github.com/Rich-Harris/devalue/issues/13))

## 1.0.4

- Smaller output ([#10](https://github.com/Rich-Harris/devalue/pull/10))

## 1.0.3

- Detect POJOs cross-realm ([#7](https://github.com/Rich-Harris/devalue/pull/7))
- Error on symbolic keys ([#7](https://github.com/Rich-Harris/devalue/pull/7))

## 1.0.2

- Fix global name for UMD build

## 1.0.1

- XSS mitigation ([#1](https://github.com/Rich-Harris/devalue/issues/1))

## 1.0.0

- First release
