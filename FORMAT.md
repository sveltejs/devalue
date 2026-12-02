# The devalue format

This document describes the text that `stringify` and `stringifyAsync` write and that `parse` and `unflatten` read. It is written for someone who wants to build their own reader or writer, in JavaScript or in another language.

`unflatten` reads the same format from a value that has already been through `JSON.parse`, which is useful when devalue's output is one part of a larger JSON document. Everything here applies to both.

Every example below was produced by running this repository's `stringify` or `stringifyAsync`, and read back with its `parse`.

## Words used in this document

- **Output**: the whole JSON text that `stringify` returns.
- **Marker**: a special string or array that starts with `$`, such as `"$u"` for `undefined`.
- **Tagged array**: a two-element array `["$:Name", payload]` that stands for a value of type `Name`, such as a `Map` or one of your own classes.
- **Payload**: the second element of a tagged array. It holds what the value is made of. For a custom type, this is what your reducer returned.
- **Root**: a top-level value being written. Usually there is only one, the value you passed in. With promises, what each promise resolved to is a root of its own.
- **Numbered value**: a value that the reader gives a number to, so that it can be pointed at later. Numbers count from 0 within each root.
- **Reference**: a string like `"$R3"` that means "the same value as numbered value 3". References keep shared and circular values intact.

## Overview

The output is always plain JSON, so any JSON parser can read it. Ordinary data is written as itself:

```js
stringify({ id: 7, title: 'Hello', tags: ['news'], draft: false, parent: null });
// {"id":7,"title":"Hello","tags":["news"],"draft":false,"parent":null}
```

Anything JSON cannot express is written as a marker: a string that starts with `$`, or an array whose first element is such a string.

```js
stringify([undefined, new Date(0), new Map([['a', 1]])]);
// ["$u","$D0",["$:Map",["a",1]]]
```

Strings that really start with `$` get an extra `$` in front, so a reader never confuses them with markers. The reader removes it again.

```js
stringify({ price: '$5', literal: '$' });
// {"price":"$$5","literal":"$$"}

stringify(['$G', 1]);
// ["$$G",1]
```

This rule makes reading simple. A string that starts with one `$` is always a marker. An array is special only if its first element is a marker string. Object keys are never escaped, because keys are never markers.

### Characters escaped for HTML

The writer also escapes `<` as `\u003C`, and U+2028 and U+2029 as `\u2028` and `\u2029`, so the output can be put inside a `<script>` tag. It is still the same JSON, and a JSON parser reads it back unchanged. A reader does not need to do anything about this.

```js
stringify({ html: '</script>' });
// {"html":"\u003C/script>"}
```

## Scalar markers

These markers are single strings. Each one stands for one value.

| Marker        | Value                                      | Example JS value                        | Output                          |
| ------------- | ------------------------------------------ | --------------------------------------- | ------------------------------- |
| `$$...`       | a string that starts with `$`              | `'$5'`                                  | `"$$5"`                         |
| `$u`          | `undefined`                                | `undefined`                             | `"$u"`                          |
| `$N`          | `NaN`                                      | `NaN`                                   | `"$N"`                          |
| `$I`          | `Infinity`                                 | `Infinity`                              | `"$I"`                          |
| `$i`          | `-Infinity`                                | `-Infinity`                             | `"$i"`                          |
| `$z`          | `-0`                                       | `-0`                                    | `"$z"`                          |
| `$n<digits>`  | a BigInt                                   | `123n`, `-5n`                           | `"$n123"`, `"$n-5"`             |
| `$D<ms>`      | a Date                                     | `new Date(1700000000000)`               | `"$D1700000000000"`             |
| `$D`          | an invalid Date                            | `new Date(NaN)`                         | `"$D"`                          |
| `$B<base64>`  | an ArrayBuffer                             | `new Uint8Array([1, 2, 3]).buffer`      | `"$BAQID"`                      |
| `$U<href>`    | a URL                                      | `new URL('https://example.com/a?b=1')`  | `"$Uhttps://example.com/a?b=1"` |
| `$Q<text>`    | a URLSearchParams                          | `new URLSearchParams('a=1&b=2')`        | `"$Qa=1&b=2"`                   |
| `$T<n><text>` | a Temporal value                           | `Temporal.PlainDate.from('2024-03-15')` | `"$T22024-03-15"`               |
| `$R<n>`       | a reference, see [References](#references) |                                         |                                 |
| `$P<n>`       | a promise, see [Promises](#promises)       |                                         |                                 |

`$u`, `$N`, `$I`, `$i` and `$z` are exactly two characters. Anything after them, as in `"$uu"`, is rejected.

`undefined` is written wherever it appears, including as an object property, so `{ a: undefined }` becomes `{"a":"$u"}`. That is how `devalue` tells a missing property apart from one that is set to `undefined`.

### Dates

A Date is `$D` followed by its time in milliseconds since 1970, which is what `getTime()` returns. The writer writes it as plain digits with an optional leading `-`, and it is at most 8,640,000,000,000,000, the largest time a Date can hold. An invalid date is just `"$D"`.

```js
stringify(new Date(-1)); // "$D-1"
stringify(new Date(NaN)); // "$D"
```

The reader reads the digits after `$D`, with an optional leading `-`, and doesn't check them further. Anything else gives an invalid Date, not an error: a leading zero as in `"$D05"`, text such as `"$D2020-01-01"`, or a time past the largest a Date can hold. A writer should only write plain digits.

### ArrayBuffers

An ArrayBuffer is `$B` followed by its bytes in standard base64, with `=` padding.

### Temporal

A Temporal value is `$T`, then one digit that says which Temporal type it is, then the value's `toString()` text. The reader passes that text to the type's `from` method, so a global `Temporal` has to exist where the value is read.

| Digit | Type                      | Example output                                  |
| ----- | ------------------------- | ----------------------------------------------- |
| 0     | `Temporal.Duration`       | `"$T0PT1H30M"`                                  |
| 1     | `Temporal.Instant`        | `"$T12024-03-15T12:00:00Z"`                     |
| 2     | `Temporal.PlainDate`      | `"$T22024-03-15"`                               |
| 3     | `Temporal.PlainTime`      | `"$T312:30:45"`                                 |
| 4     | `Temporal.PlainDateTime`  | `"$T42024-03-15T12:30:45"`                      |
| 5     | `Temporal.PlainMonthDay`  | `"$T503-15"`                                    |
| 6     | `Temporal.PlainYearMonth` | `"$T62024-03"`                                  |
| 7     | `Temporal.ZonedDateTime`  | `"$T72024-03-15T12:00:00+00:00[Europe/London]"` |

## Tagged values

Values that are made of other values, such as a `Map`, are written as a tagged array: the tag `"$:Name"` followed by exactly one payload. The payload is written by the same rules as everything else, so it can hold markers, references and other tagged values.

The built-in tags are:

| Tag             | Payload                                                            |
| --------------- | ------------------------------------------------------------------ |
| `$:Map`         | an array `[key, value, key, value, ...]`                           |
| `$:Set`         | an array `[value, ...]`                                            |
| `$:Object`      | a primitive, for a boxed primitive such as `Object('hi')`          |
| `$:null`        | an object, for an object with a `null` prototype                   |
| `$:Uint8Array`… | the buffer, or `[buffer, byteOffset, length]` for part of a buffer |

```js
stringify(
	new Map([
		['a', 1],
		[2, 'b']
	])
); // ["$:Map",["a",1,2,"b"]]
stringify(new Map()); // ["$:Map",[]]
stringify(new Set(['x', 'y'])); // ["$:Set",["x","y"]]
stringify(Object.assign(Object.create(null), { a: 1 })); // ["$:null",{"a":1}]
```

### Boxed primitives

`$:Object` holds a boxed number, string, boolean or BigInt, and its payload is that primitive. The reader passes the payload to `Object()` without checking it, so a writer should only write primitives there.

```js
stringify([Object('hi'), Object(1), Object(false), Object(5n)]);
// [["$:Object","hi"],["$:Object",1],["$:Object",false],["$:Object","$n5"]]
```

### Typed arrays and DataView

These tags all work the same way: `Int8Array`, `Uint8Array`, `Uint8ClampedArray`, `Int16Array`, `Uint16Array`, `Float16Array`, `Int32Array`, `Uint32Array`, `Float32Array`, `Float64Array`, `BigInt64Array`, `BigUint64Array` and `DataView`.

The whole underlying buffer is always written, even when the view only covers part of it. When the view covers the whole buffer, the payload is the buffer:

```js
const buffer = new Uint8Array([1, 2, 3, 4]).buffer;

stringify(new Uint8Array(buffer)); // ["$:Uint8Array","$BAQIDBA=="]
```

When it covers only part, the payload is `[buffer, byteOffset, length]`. `length` counts elements, except for a DataView, where it counts bytes:

```js
stringify(new Uint8Array(buffer, 1, 2)); // ["$:Uint8Array",["$BAQIDBA==",1,2]]
stringify(new DataView(buffer, 1, 2)); // ["$:DataView",["$BAQIDBA==",1,2]]
stringify(new Float64Array(new ArrayBuffer(32), 8, 2));
// ["$:Float64Array",["$BAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=",8,2]]
```

The buffer is either a `$B` marker or a reference to an earlier ArrayBuffer. This is how two views share one buffer:

```js
stringify([new Uint8Array(buffer), new Uint16Array(buffer)]);
// ["$G",[["$:Uint8Array","$BAQIDBA=="],["$:Uint16Array","$R2"]]]
```

### Custom types

Custom types are what tagged arrays are for. On the writing side you pass reducers to `stringify`. Each reducer is named after a type and returns something truthy for the values it handles. The value is then written as `["$:Name", whatever the reducer returned]`. Reducers are tried in order, before any built-in handling, and the first truthy result wins. They are only tried on objects and functions: strings, numbers, booleans, BigInts, `null` and `undefined` are always written as themselves.

```js
class Vector {
	constructor(x, y) {
		this.x = x;
		this.y = y;
	}
}

stringify(new Vector(30, 40), { Vector: (v) => v instanceof Vector && [v.x, v.y] });
// ["$:Vector",[30,40]]

parse('["$:Vector",[30,40]]', { Vector: ([x, y]) => new Vector(x, y) });
// Vector { x: 30, y: 40 }
```

On the reading side, `parse` needs a reviver with the same name, which is given the payload after it has been read. A tag with no reviver and no built-in meaning is an error (`Unknown type Name`).

A reviver is called once, with the whole payload. That means a custom value's payload can't refer back to the custom value itself, because the value doesn't exist until the reviver returns: the reader throws `Invalid circular reference`. A type whose values can contain themselves needs a two-stage reviver instead. `create` makes the value before its payload is read, so a reference to it from inside the payload is that value, and `fill` is given the value and the whole payload:

```js
class Node {
	constructor(name) {
		this.name = name;
		this.next = null;
	}
}

const node = new Node('a');
node.next = node;

stringify(node, { Node: (n) => n instanceof Node && { name: n.name, next: n.next } });
// ["$G",["$:Node",{"name":"a","next":"$R0"}]]

parse('["$G",["$:Node",{"name":"a","next":"$R0"}]]', {
	Node: {
		create: () => new Node(''),
		fill: (n, payload) => {
			n.name = payload.name;
			n.next = payload.next;
		}
	}
});
// <ref *1> Node { name: 'a', next: [Circular *1] }
```

In a cycle through several custom types, only the ones that are referred to before their payload is complete need to be two-stage.

### Revivers named after built-in types

A reviver named after a built-in type takes that type over. It is given what the type was written as:

| Reviver name                                                         | Is given                                                                        |
| -------------------------------------------------------------------- | ------------------------------------------------------------------------------- |
| `Map`                                                                | the array `[key, value, key, value, ...]`                                       |
| `Set`                                                                | the array `[value, ...]`                                                        |
| `Object`                                                             | the primitive                                                                   |
| `null`                                                               | a plain object with the same properties                                         |
| `Uint8Array`, `DataView` and the other views                         | the `ArrayBuffer`, or `[buffer, byteOffset, length]`                            |
| `Date`                                                               | the time in milliseconds, such as `1700000000000`, or `NaN` for an invalid date |
| `BigInt`                                                             | the digits as a string                                                          |
| `ArrayBuffer`                                                        | the base64 text                                                                 |
| `URL`, `URLSearchParams`, `Temporal.Duration`, `Temporal.Instant`, … | the text after the marker                                                       |

This works because every tagged array has exactly one payload. A built-in is read the same way as a custom type, and it is numbered the same way too (see below), so references after it point at the same values whether or not a reviver takes it over.

## Regular expressions and sparse arrays

By default the format has no way to write a regular expression or a sparse array. Both are rare in application data, and both can surprise the code that receives them:

- **A regular expression is code, not data.** Some patterns take exponential time on the right input. `/(a+)+$/` tested against 32 `a`s followed by a `b` runs for minutes, and each extra `a` doubles the time. A payload that delivers a pattern, if the receiver runs it on input someone else controls, lets that someone tie up the process.
- **A sparse array is an array with holes:** slots that have never been set, as in `[1, , 3]`. Holes behave differently from `undefined`. `forEach` and `map` skip them, `in` says they aren't there, and `JSON.stringify` writes them as `null`. Its length is just a number, so a tiny payload can describe an array with a length of four billion. Ordinary code that loops up to `length` or copies the array then does billions of steps. Reading one also means setting elements by index, and readers that didn't check those indices have let a payload set `__proto__` and replace an array's prototype.

So they are left out unless you ask for them. Without them, the writers (`stringify`, `stringifyAsync` and `uneval`) throw:

```js
stringify(/ab+c/gi); // throws DevalueError: Cannot stringify a RegExp
stringify([1, , 3]); // throws DevalueError: Cannot stringify a sparse array
```

### Opting in

> [!WARNING]
> You should almost never pass these revivers to `parse` or `unflatten` when the payload comes from a source you don't trust, such as a request body. The revivers guard against the worst attacks, but they can't make the result safe for the code that uses it: a regular expression from an attacker can still tie up your process when you run it, and a sparse array can still claim a length of billions. Use them for data you produced yourself, such as a server sending values to its own client.

devalue exports a reducer and a reviver for each type. They write the type as an ordinary custom type, so the format itself stays the same:

| Type         | Tagged array                                            | Reducer              | Reviver              |
| ------------ | ------------------------------------------------------- | -------------------- | -------------------- |
| RegExp       | `["$:RegExp", [source, flags]]`                         | `regexpReducer`      | `regexpReviver`      |
| sparse array | `["$:SparseArray", [length, start, [value, ...], ...]]` | `sparseArrayReducer` | `sparseArrayReviver` |

`unsafeReducers` and `unsafeRevivers` hold both, under the names `RegExp` and `SparseArray`. For `uneval` there are `regexpReplacer`, `sparseArrayReplacer` and `unsafeReplacer`.

```js
import { stringify, parse, unsafeReducers, unsafeRevivers, regexpReducer } from 'devalue';

stringify(/ab+c/gi, unsafeReducers); // ["$:RegExp",["ab+c","gi"]]
parse('["$:RegExp",["ab+c","gi"]]', unsafeRevivers); // /ab+c/gi

// or just one of them
stringify([/x/g], { RegExp: regexpReducer }); // [["$:RegExp",["x","g"]]]
```

A reader without these revivers sees an ordinary custom type it doesn't know, and throws `Unknown type RegExp` or `Unknown type SparseArray`.

Because they are custom types, they are numbered like any other custom value. The value takes one number, and its payload array takes the next. So here 1 is the RegExp and 2 is its payload:

```js
const rx = /ab+c/gi;
stringify([rx, rx], unsafeReducers); // ["$G",[["$:RegExp",["ab+c","gi"]],"$R1"]]
```

### `$:RegExp`

The payload is `[source, flags]`, which the reviver passes to `new RegExp(source, flags)`. A RegExp with no flags has `""` as its flags:

```js
stringify(/a\/b/, unsafeReducers); // ["$:RegExp",["a\\/b",""]]
```

### `$:SparseArray`

The payload is the array's length, followed by each run of slots that are set: the index the run starts at, then an array of its values. Only arrays with at least one hole use it. An array with no holes is written as an ordinary array, even when these reducers are passed.

```js
stringify([1, , 3], unsafeReducers); // ["$:SparseArray",[3,0,[1],2,[3]]]
stringify([1, 2, 3, , 5, 6], unsafeReducers); // ["$:SparseArray",[6,0,[1,2,3],4,[5,6]]]
stringify(new Array(3), unsafeReducers); // ["$:SparseArray",[3]]

const sparse = [];
sparse[2] = 'c';
sparse[900] = 'z';
stringify(sparse, unsafeReducers); // ["$:SparseArray",[901,2,["c"],900,["z"]]]
```

Writing runs keeps the output small both for an array with a few holes, which is a couple of runs, and for an array that is mostly holes, which lists only what is set. Either way the writer never visits the holes, so `x[1e6] = 1` costs the same as `x[1] = 1`.

`sparseArrayReviver` is a two-stage reviver (see [Custom types](#custom-types)). It creates an empty array before the payload is read, so a sparse array can contain itself:

```js
const self = [];
self[5] = self;
stringify(self, unsafeReducers); // ["$G",["$:SparseArray",[6,5,["$R0"]]]]
```

What the reviver checks:

- Every run has to be an array. Its length is then bounded by the size of the input, where a number in the payload could claim a billion values: `["$:SparseArray",[5,0,{"length":1000000000}]]` and `["$:SparseArray",[5,1]]` are rejected with `Invalid input`.
- Every index a run covers has to be a valid array index, a whole number from 0 to 2³² − 2. Anything else is rejected with `Invalid input`, which is what stops a payload from setting `__proto__` or any other property: `["$:SparseArray",[5,"__proto__",[{}]]]`, `["$:SparseArray",[5,-1,[1]]]`, `["$:SparseArray",[5,1.5,[1]]]` and `["$:SparseArray",[5,4294967294,[1,2]]]` are all rejected.
- The length is set with `array.length`, so a length that isn't a valid array length throws a `RangeError`, as in `["$:SparseArray",[-3]]`.
- The length comes from the input and isn't limited by the input's size, so the reviver doesn't allocate storage for it. `["$:SparseArray",[4294967295]]` is read straight away.
- Nothing else is checked. The writer writes runs below the length, in increasing order and without overlap. If a payload breaks that rule, the array decides what happens: an index past the length makes the array longer, and an index written twice keeps the last value.

## References

### What they are for

JSON has no way to say "this is the same object as that one". Without references, a value used twice would come back as two separate copies, and a value that contains itself could not be written at all. A reference such as `"$R1"` says "the same value as numbered value 1".

```js
const shared = { a: 1 };
stringify([shared, shared]);
// ["$G",[{"a":1},"$R1"]]

const obj = { message: 'hello' };
obj.self = obj;
stringify(obj);
// ["$G",{"message":"hello","self":"$R0"}]
```

### The `$G` wrapper

A root that contains a reference is wrapped as `["$G", value]`. This tells the reader to number the values in that root. A root without references is not wrapped, so the reader skips the numbering work:

```js
// two equal objects, but not the same one: nothing is referred to, so no wrapper
stringify([{ a: 1 }, { a: 1 }]);
// [{"a":1},{"a":1}]

// the same object twice: the second is a reference, so the root is wrapped
const obj = { a: 1 };
stringify([obj, obj]);
// ["$G",[{"a":1},"$R1"]]
```

`$G` is only allowed as the very top of a root, with exactly one value after it. A reader also accepts a wrapped root that has no references in it.

### Which values get a number

Within a wrapped root, the reader numbers values in the order it meets them as it reads through the JSON, starting with the root value itself at 0. A value is numbered when the reader reaches it, before its contents, which is why a value can refer to itself or to anything that contains it.

These get a number:

- Every object, including arrays, Dates, URLs, URLSearchParams, Temporal values, ArrayBuffers (`$B`), Maps, Sets, boxed primitives, null-prototype objects, typed arrays and DataViews.
- Every custom value.
- Every string at least 32 characters long (`MIN_SHARED_STRING`, counted in UTF-16 code units, as JavaScript's `length` counts them). The first time such a string appears it is written out. After that it is a reference.
- The payload inside a tagged array, if it is an object or array. It takes the number right after its owner. So the array inside `["$:Map", [...]]`, the array inside `["$:Set", [...]]`, the `[buffer, byteOffset, length]` array of a partial view and the object inside `["$:null", {...}]` each take one number. A custom type's payload is numbered in the same way.

These do not get a number: numbers, booleans, `null`, strings shorter than 32 characters, `$u`, `$N`, `$I`, `$i`, `$z`, BigInts, the `$G` array itself, and promises (`$P`).

The order follows the JSON text, with one detail for writers in other languages. JavaScript always lists an object's array-index keys (`"0"`, `"1"`, … up to 2³² − 2) first, in ascending order, and then the other keys in the order they were added. `JSON.parse` keeps that order, so the reader meets index keys first. A writer has to put them first too:

```js
const first = { n: 1 };
const second = { n: 2 };
stringify({ b: first, 1: second, again: [first, second] });
// ["$G",{"1":{"n":2},"b":{"n":1},"again":["$R2","$R1"]}]
```

### Numbering examples

Plain objects, arrays and dates. 0 is the root, 1 is `a`, 2 is `b`, 3 is `c`:

```js
const a = { name: 'devalue' };
const b = new Date(0);
const c = [a];
stringify({ a, b, c, again: [a, b, c] });
// ["$G",{"a":{"name":"devalue"},"b":"$D0","c":["$R1"],"again":["$R1","$R2","$R3"]}]
```

Long strings. 0 is the array, 1 is the string:

```js
stringify(['x'.repeat(32), 'x'.repeat(32)]); // ["$G",["xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx","$R1"]]
stringify(['x'.repeat(31), 'x'.repeat(31)]); // ["xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx","xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx"]
```

A long string that starts with `$` is written once in its escaped form and then referred to:

```js
const s = '$' + 'x'.repeat(40);
stringify({ a: s, b: s });
// ["$G",{"a":"$$xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx","b":"$R1"}]
```

A Map's payload takes a number. 0 is the outer array, 1 is the Map, 2 is its entries array and 3 is `shared` (`'k'` is too short to be numbered):

```js
const shared = { a: 1 };
const map = new Map([['k', shared]]);
stringify([map, shared, map]);
// ["$G",[["$:Map",["k",{"a":1}]],"$R3","$R1"]]
```

A null-prototype object's inner object takes a number. 1 is the `$:null` value, 2 is the `{"a":1}` inside it and 3 is `shared`:

```js
stringify([Object.assign(Object.create(null), { a: 1 }), shared, shared]);
// ["$G",[["$:null",{"a":1}],{"a":1},"$R3"]]
```

A custom value and its payload. 1 is the Vector, 2 is its payload `[1,2]` and 3 is `shared`:

```js
const v = new Vector(1, 2);
stringify([v, shared, shared, v], { Vector: (x) => x instanceof Vector && [x.x, x.y] });
// ["$G",[["$:Vector",[1,2]],{"a":1},"$R3","$R1"]]
```

A partial view. 1 is the first view, 2 is its `[buffer, byteOffset, length]` array, 3 is the buffer and 4 is the second view:

```js
const buffer = new Uint8Array([1, 2, 3, 4]).buffer;
stringify([new Uint8Array(buffer, 1, 2), new Uint8Array(buffer, 1, 2)]);
// ["$G",[["$:Uint8Array",["$BAQIDBA==",1,2]],["$:Uint8Array",["$R3",1,2]]]]
```

A box comes before the primitive inside it. 1 is the box and 2 is the long string:

```js
stringify([Object(long), long]);
// ["$G",[["$:Object","xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx"],"$R2"]]
```

### How a reference is written

A reference is `$R` followed by the number in plain decimal digits, with no leading zeros, no sign and no decimal point. It always points to a value that has already been numbered, which means earlier in the text, or a value that contains the reference. A forward reference is rejected.

If a custom value's payload refers back to the custom value itself, the reader throws `Invalid circular reference`, unless its reviver is a two-stage one (see [Custom types](#custom-types)).

### Writing without references

With `{ references: false }`, `stringify` never writes `$R` or `$G`. A shared value is written out in full each time it appears, and a circular value throws `Cannot stringify a circular reference when references is false`.

```js
const shared = { a: 1 };
stringify([shared, shared], undefined, { references: false });
// [{"a":1},{"a":1}]
```

`parse` with `{ references: false }` rejects any `$G` before it reads it, and rejects the same `$P` appearing twice, with `Cannot parse a repeated reference when references is false`. A value read this way is never larger than its text, which matters for untrusted input: a few bytes of `$R` could otherwise stand for a large shared value that later code walks many times.

## Promises

### Layout

`stringify` throws if it meets a promise or any other thenable. `stringifyAsync` writes it instead. If the value contains at least one promise, the output is:

```
["$A", root, id, result, id, result, ...]
```

- `root` is the main root, with `"$P1"`, `"$P2"`, … where the promises were.
- Each `id, result` pair says that promise `id` resolved to `result`.
- Promises are numbered from 1, in the order the writer finds them. A promise inside a result is found when that result is written.
- The pairs come in the order the promises settled, not in number order.
- The same promise in two places gets one number and comes back as one promise.

```js
await stringifyAsync({ a: 1, user: Promise.resolve({ name: 'Ada' }), b: 2 });
// ["$A",{"a":1,"user":"$P1","b":2},1,{"name":"Ada"}]

await stringifyAsync(Promise.resolve([1, 2]));
// ["$A","$P1",1,[1,2]]

await stringifyAsync({ outer: Promise.resolve({ inner: Promise.resolve('x') }) });
// ["$A",{"outer":"$P1"},1,{"inner":"$P2"},2,"x"]

const delay = (ms, v) => new Promise((f) => setTimeout(() => f(v), ms));
await stringifyAsync({ slow: delay(20, { n: 1 }), fast: delay(1, { n: 2 }) });
// ["$A",{"slow":"$P1","fast":"$P2"},2,{"n":2},1,{"n":1}]

const p = Promise.resolve({ a: 1 });
await stringifyAsync({ x: p, y: p });
// ["$A",{"x":"$P1","y":"$P1"},1,{"a":1}]
```

A promise that has already resolved is still written as a promise. A value with no promises in it is written exactly as `stringify` writes it, with no `$A`.

With `{ references: false }`, each place a promise appears gets its own number, and its result is written once for each place:

```js
await stringifyAsync([p, p], undefined, { references: false });
// ["$A",["$P1","$P2"],1,{"a":1},2,{"a":1}]
```

### References across roots

The main root and each result are separate roots. Each one is wrapped in `$G` only if something refers to a value in it, and each numbers its own values from 0. A plain `"$R<n>"` always means value `n` of the root it is in.

To point into another root, a reference names that root: `"$R<id>:<n>"` means value `n` of what promise `id` resolved to. The main root is id 0. A reference can only point into a root that came earlier in the output, and that root has to be wrapped.

```js
const author = { id: 1 };
await stringifyAsync({ author, post: Promise.resolve({ author }) });
// ["$A",["$G",{"author":{"id":1},"post":"$P1"}],1,{"author":"$R0:1"}]

// b settles first, so author is written there, and a refers back to it
await stringifyAsync({ a: delay(10, { author }), b: delay(1, [author]) });
// ["$A",{"a":"$P1","b":"$P2"},2,["$G",[{"id":1}]],1,{"author":"$R2:1"}]

const value = { name: 'root' };
value.self = Promise.resolve(value);
await stringifyAsync(value);
// ["$A",["$G",{"name":"root","self":"$P1"}],1,"$R0:0"]
```

The main root in the first example is wrapped because the result refers into it. A writer only knows that once the later result has been written.

### Rejections and errors

The format has no way to say that a promise rejected. Instead, `stringifyAsync` fails:

- If any promise rejects, `stringifyAsync` rejects with that same reason straight away, without waiting for the other promises.
- If a promise resolves to something that cannot be written, such as a function, it rejects with a `DevalueError`. The error's `path` runs through the promise, for example `.bad` or `.foo.array[0]`.
- Only the first failure is reported. `stringifyAsync` attaches to every promise as soon as it finds it, so a promise that rejects later never shows up as an unhandled rejection. This also holds when the first walk throws before every promise has settled.

`stringifyAsync` reads everything that is not behind a promise straight away, and reads what a promise resolved to when it settles. Changing the value afterwards does not change the output.

### Reading promises

`parse` and `unflatten` stay synchronous. They read the main root, put a new promise wherever there is a `$P`, then read each result and resolve its promise with it. By the time `parse` returns, every promise in the value has already been fulfilled. Awaiting one still takes a tick, as it does for any promise, but it never waits for anything.

```js
const result = parse('["$A",{"a":1,"user":"$P1","b":2},1,{"name":"Ada"}]');
// { a: 1, user: Promise { { name: 'Ada' } }, b: 2 }
```

The reader can stay synchronous because the whole text is already there. Keeping it synchronous also means `parse` can be used in exactly the same places as before. A thenable comes back as a native promise. A result whose id no `$P` uses is read and then thrown away.

### Streaming

The layout is designed so that it could be streamed. The main root comes first, results follow in the order they settle, and every reference points backwards. A writer could send the root as soon as it has walked it and send each `id, result` pair when its promise settles. A reader could then resolve each promise as its pair arrives.

`devalue` does not do this today. `stringifyAsync` returns one string once every promise has settled, and `parse` needs the whole text. A streaming writer would also have to decide about `$G` up front, because whether an earlier root needs it depends on later results. Wrapping every root works, since a reader accepts a wrapped root with no references in it. The exception is `references: false`, where `$G` is never allowed.

## What a reader rejects

Unless noted, the reader throws `Error('Invalid input')`. The reader checks what keeps it correct and safe, and does not try to catch every way a writer could get things wrong.

### Text that is not JSON

`parse` uses `JSON.parse`, so an empty string or broken JSON throws a `SyntaxError`.

### Unknown or badly formed markers

- An unknown marker, such as `"$?"`, or a two-character marker with more after it, such as `"$uu"`.
- `"$T"` or `"$T9x"`: a Temporal digit that is missing or outside 0 to 7.

### Markers in the wrong place

- `$G` anywhere except the top of a root, or with other than one value: `["$G"]`, `["$G",1,2]`, `[["$G",{}]]`, `["$G",["$G",{}]]`.
- `$A` anywhere except the very top: `[["$A",1]]`.
- `$P` when there is no `$A`: `"$P1"`, `["$P1"]`.

### Bad references

- A reference in a root that is not wrapped: `[{},"$R1"]`.
- A reference forward, or to a number that does not exist: `["$G",["$R1",{}]]`, `["$G",[{},"$R4294967296"]]`.
- A number that is not plain digits: `"$R01"`, `"$R1.5"`, `"$R-1"`, `"$R 1"`, `"$R1e0"`, `"$R"`.
- A reference into a root that is missing, comes later or is not wrapped: `["$G",[{},"$R0:1"]]` (no `$A`), `["$A",{"a":{},"p":"$P1"},1,["$R0:1"]]` (main root not wrapped), `["$A",["$G",{"a":"$R1:0","p":"$P1"}],1,["$G",[{}]]]` (root 1 comes later).
- A custom value that refers to itself before its payload exists: `["$G",["$:Custom","$R0"]]` throws `Invalid circular reference`.
- A boxed primitive or typed array that refers to itself from inside its payload, such as `["$G",["$:Object","$R0"]]` or `["$G",["$:Uint8Array","$R0"]]`, throws `Invalid circular reference` too.

### Tagged arrays with the wrong shape

- More or fewer than one payload: `["$:Map","a",1]`, `["$:Set","a","b"]`, `["$:Object",1,2]`, `["$:Custom",1,2]`.
- A Map payload that is not an array, or has a key with no value: `["$:Map",{"a":1}]`, `["$:Map",[1]]`.
- A Set payload that is not an array: `["$:Set","a"]`.
- A `$:null` payload that is not a plain object.
- An unknown tag with no reviver: `["$:Nope",1]` throws `Unknown type Nope`.

### Checks that keep the reader safe

- **Typed arrays only accept a real buffer.** Without this check, `["$:Uint8Array",1000000000]` would make the typed array constructor allocate a gigabyte. The default `fromViewInfo` operation checks that what it is given really is an ArrayBuffer, and throws a `TypeError` for anything else: `["$:Uint8Array",1000000000]`, `["$:Uint8Array",{"length":2}]`, `["$:Uint8Array","AQID"]`, a reference to a non-buffer `["$G",[{},["$:Uint8Array","$R1"]]]` and a reference to itself `["$G",["$:Uint8Array","$R0"]]`. The reader rejects bounds after the tag, `["$:Uint8Array","$BAQID",0,1]`, and bounds of the wrong length, `["$:Uint8Array",["$BAQID",0]]`. Offsets or lengths outside the buffer are caught by the typed array constructor, which throws a `RangeError`. A custom `fromViewInfo` is responsible for its own check.
- **No `__proto__` keys.** Any object with a `__proto__` key, at any depth and inside `$:null` too, throws `Cannot parse an object with a __proto__ property`. This prevents prototype pollution. The writer refuses such objects as well (`Cannot stringify objects with __proto__ keys`).
- **Sparse arrays aren't read by default.** If you opt in, `sparseArrayReviver` does the checking: only runs that are arrays, only valid array indices, and no storage allocated for the length (see [`$:SparseArray`](#sparsearray)).
- **Promise ids are whole numbers of at least 1.** 0 is the main root, so a result for promise 0 would replace the root that `"$R0:n"` points into. Rejected: `["$A",{"a":1},0,{"b":2}]`, `-1`, `1.5`, `"1"`, `null` as an id, and `"$P0"`, `"$P"`, `"$P01"`, `"$P-1"` as placeholders.
- **Every promise gets a result, and never another promise.** A `$P` with no result would leave whoever awaits it waiting forever: `["$A","$P1"]`, `["$A",["$P1","$P2"],1,5]`. A result that reads as a promise, or as anything else with a `then` method, is rejected, however it was written: bare, through a box (`Object()` of a promise is the promise itself), or through a reviver. A promise resolved with itself would reject with nobody watching, and two resolved with each other would never settle: `["$A","$P1",1,"$P1"]`, `["$A","$P1",1,["$G","$P1"]]`, `["$A","$P1",1,"$P2",2,"$P1"]`, `["$A","$P1",1,["$:Object","$P2"],2,["$:Object","$P1"]]`.
- **`$A` has the right shape.** It needs a root plus whole `id, result` pairs: `["$A"]`, `["$A","$P1",1]` and `["$A","$P1",1,5,2]` are rejected.

### Markers that are read loosely

Some markers are passed straight to a JavaScript constructor, which decides what to accept. A writer should not rely on any of this:

- `$n` text goes to `BigInt()`. `"$n"` reads as `0n`, `"$n0x10"` as `16n`, and `"$nabc"` throws `BigInt`'s own `SyntaxError`.
- `$U` text goes to `new URL()`, which throws a `TypeError` for an invalid URL.
- `$B` text goes to the platform's base64 decoder, which may be lenient.
- `$T` needs a global `Temporal`, or reading throws a `ReferenceError`.

## Worked example

This value has a cycle, a Map, a Date, a custom type, a BigInt and a promise:

```js
class Point {
	constructor(x, y) {
		this.x = x;
		this.y = y;
	}
}

const ada = { name: 'Ada' };
const team = {
	lead: ada,
	joined: new Date(1700000000000),
	roles: new Map([[ada, 'admin']]),
	home: new Point(3, 4),
	stats: Promise.resolve({ lead: ada, score: 10n })
};
ada.team = team;

await stringifyAsync(team, { Point: (v) => v instanceof Point && [v.x, v.y] });
```

The output, all on one line:

```text
["$A",["$G",{"lead":{"name":"Ada","team":"$R0"},"joined":"$D1700000000000","roles":["$:Map",["$R1","admin"]],"home":["$:Point",[3,4]],"stats":"$P1"}],1,{"lead":"$R0:1","score":"$n10"}]
```

The same output spread out, with the number of each numbered value:

```
["$A",                                  there is a promise, so the output is [$A, root, id, result]
  ["$G",                                the main root contains references, so it is wrapped
    {                                   #0  team
      "lead": {                         #1  ada
        "name": "Ada",
        "team": "$R0"                   ada.team is team (#0): the cycle
      },
      "joined": "$D1700000000000",      #2  the Date, as milliseconds
      "roles": ["$:Map",                #3  the Map
        [                               #4  the Map's payload: [key, value]
          "$R1",                        the key is ada (#1)
          "admin"
        ]
      ],
      "home": ["$:Point",               #5  the custom value
        [3, 4]                          #6  its payload, what the reducer returned
      ],
      "stats": "$P1"                    promise 1 goes here (promises are not numbered)
    }
  ],
  1,                                    what promise 1 resolved to:
  {                                     a new root, not wrapped, since nothing refers into it
    "lead": "$R0:1",                    value #1 of the main root (0), which is ada
    "score": "$n10"                     the BigInt 10n
  }
]
```

Reading it back:

```js
const result = parse(text, { Point: ([x, y]) => new Point(x, y) });

result.lead.team === result; // true
result.roles.get(result.lead); // 'admin'
result.home instanceof Point; // true
result.joined.toISOString(); // '2023-11-14T22:13:20.000Z'
(await result.stats).lead === result.lead; // true
(await result.stats).score; // 10n
```
