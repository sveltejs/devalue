# The devalue format

This document describes the text that `stringify` and `stringifyAsync` write and that `parse` and `unflatten` read, and the chunks that a stream is sent in (see [Streaming](#streaming)). It is written for someone who wants to build their own reader or writer, in JavaScript or in another language.

`unflatten` reads the same format from a value that has already been through `JSON.parse`, which is useful when devalue's output is one part of a larger JSON document. `flatten` and `flattenAsync` give that value on the writing side: `JSON.stringify` of their result is the text `stringify` writes, apart from the escaping described in [Characters escaped for HTML](#characters-escaped-for-html). Everything here applies to all of them.

Every example below was produced by running this repository's `stringify`, `stringifyAsync` or `stringifyStream`, and read back with its `parse` or `Reader`.

## Words used in this document

- **Output**: the whole JSON text that `stringify` or `stringifyAsync` returns, or the value `flatten` or `flattenAsync` returns, before it is turned into text.
- **Chunk**: one piece of a stream. Each chunk is a JSON array, and a stream is a sequence of them, read in order.
- **Marker**: a special string or array that starts with `$`, such as `"$u"` for `undefined`.
- **Tagged array**: a two-element array that stands for a value of type `Name`. Built-in types such as `Map` are written `["$#Name", payload]`, and your own classes are written `["$:Name", payload]`.
- **Payload**: the second element of a tagged array. It holds what the value is made of. For a custom type, this is what your reducer returned.
- **Root**: a top-level value being written. Usually there is only one, the value you passed in. With promises, what each promise resolved or rejected with is a root of its own, and a stream can send more roots as it goes.
- **Numbered value**: a value that the reader gives a number to, so that it can be pointed at later. Numbers count from 0, through the whole output.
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
// ["$u","$D0",["$#Map",["a",1]]]
```

Strings that really start with `$` get an extra `$` in front, so a reader never confuses them with markers. The reader removes it again.

```js
stringify({ price: '$5', literal: '$' });
// {"price":"$$5","literal":"$$"}

stringify(['$A', 1]);
// ["$$A",1]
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

Three more two-character markers are not values, and are only allowed in one place each. `"$E"` stands for a plain error, and only as the reason a promise in a stream rejected with (see [Rejections in a stream](#rejections-in-a-stream)). `"$."` and `"$!"` end a stream (see [Streaming](#streaming)). Anywhere else in a value they are rejected. A string such as `'$E'` is escaped like any other, as `"$$E"`.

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

Values that are made of other values, such as a `Map`, are written as a tagged array: a tag followed by exactly one payload. The payload is written by the same rules as everything else, so it can hold markers, references and other tagged values.

The tag says which kind of type it is:

- `"$#Name"` is a built-in type. The reader knows each of these names, and rejects any other.
- `"$:Name"` is a custom type, one you add with a reducer and a reviver. See [Custom types](#custom-types).

The built-in tags are:

| Tag             | Payload                                                            |
| --------------- | ------------------------------------------------------------------ |
| `$#Map`         | an array `[key, value, key, value, ...]`                           |
| `$#Set`         | an array `[value, ...]`                                            |
| `$#Object`      | a primitive, for a boxed primitive such as `Object('hi')`          |
| `$#null`        | an object, for an object with a `null` prototype                   |
| `$#Uint8Array`… | the buffer, or `[buffer, byteOffset, length]` for part of a buffer |

```js
stringify(
	new Map([
		['a', 1],
		[2, 'b']
	])
); // ["$#Map",["a",1,2,"b"]]
stringify(new Map()); // ["$#Map",[]]
stringify(new Set(['x', 'y'])); // ["$#Set",["x","y"]]
stringify(Object.assign(Object.create(null), { a: 1 })); // ["$#null",{"a":1}]
```

### Boxed primitives

`$#Object` holds a boxed number, string, boolean or BigInt, and its payload is that primitive. The reader passes the payload to `Object()` without checking it, so a writer should only write primitives there.

```js
stringify([Object('hi'), Object(1), Object(false), Object(5n)]);
// [["$#Object","hi"],["$#Object",1],["$#Object",false],["$#Object","$n5"]]
```

### Typed arrays and DataView

These tags all work the same way: `Int8Array`, `Uint8Array`, `Uint8ClampedArray`, `Int16Array`, `Uint16Array`, `Float16Array`, `Int32Array`, `Uint32Array`, `Float32Array`, `Float64Array`, `BigInt64Array`, `BigUint64Array` and `DataView`.

The whole underlying buffer is always written, even when the view only covers part of it. When the view covers the whole buffer, the payload is the buffer:

```js
const buffer = new Uint8Array([1, 2, 3, 4]).buffer;

stringify(new Uint8Array(buffer)); // ["$#Uint8Array","$BAQIDBA=="]
```

When it covers only part, the payload is `[buffer, byteOffset, length]`. `length` counts elements, except for a DataView, where it counts bytes:

```js
stringify(new Uint8Array(buffer, 1, 2)); // ["$#Uint8Array",["$BAQIDBA==",1,2]]
stringify(new DataView(buffer, 1, 2)); // ["$#DataView",["$BAQIDBA==",1,2]]
stringify(new Float64Array(new ArrayBuffer(32), 8, 2));
// ["$#Float64Array",["$BAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=",8,2]]
```

The buffer is either a `$B` marker or a reference to an earlier ArrayBuffer. This is how two views share one buffer:

```js
stringify([new Uint8Array(buffer), new Uint16Array(buffer)]);
// [["$#Uint8Array","$BAQIDBA=="],["$#Uint16Array","$R2"]]
```

### Custom types

Custom types are tagged arrays with the `$:` prefix. On the writing side you pass reducers to `stringify`. Each reducer is named after a type and returns something truthy for the values it handles. The value is then written as `["$:Name", whatever the reducer returned]`. Reducers are tried in order, before any built-in handling, and the first truthy result wins. They are only tried on objects and functions: strings, numbers, booleans, BigInts, `null` and `undefined` are always written as themselves.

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

On the reading side, `parse` needs a reviver with the same name, which is given the payload after it has been read. A `$:` tag with no reviver is an error (`Unknown type Name`).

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
// ["$:Node",{"name":"a","next":"$R0"}]

parse('["$:Node",{"name":"a","next":"$R0"}]', {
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

### Custom types with the same name as a built-in type

Built-in types and custom types use different prefixes, so they never get mixed up, and a custom type can have any name, including `Map`, `Date` or `Uint8Array`. Its values are written with `$:` and real Maps with `$#`:

```js
class Custom {}

stringify([new Custom(), new Map([[1, 2]])], { Map: (v) => v instanceof Custom && 1 });
// [["$:Map",1],["$#Map",[1,2]]]
```

A reviver is only ever given values of its own custom type. A reviver named `Map` gets the payload of `["$:Map", ...]`, and a real Map is still read as a Map.

## Regular expressions

By default the format has no way to write a regular expression. They are rare in application data, and a regular expression is code, not data. Some patterns take exponential time on the right input. `/(a+)+$/` tested against 32 `a`s followed by a `b` runs for minutes, and each extra `a` doubles the time. A payload that delivers a pattern, if the receiver runs it on input someone else controls, lets that someone tie up the process.

So without help, the writers (`stringify`, `stringifyAsync` and `uneval`) throw:

```js
stringify(/ab+c/gi); // throws DevalueError: Cannot stringify a RegExp
```

### Opting in

> [!WARNING]
> You should almost never pass `regexpReviver` to `parse` or `unflatten` when the payload comes from a source you don't trust, such as a request body. A regular expression from an attacker can still tie up your process when you run it. Use it for data you produced yourself, such as a server sending values to its own client.

devalue exports a reducer and a reviver that write a RegExp as an ordinary custom type, so the format itself stays the same:

| Type   | Tagged array                    | Reducer         | Reviver         |
| ------ | ------------------------------- | --------------- | --------------- |
| RegExp | `["$:RegExp", [source, flags]]` | `regexpReducer` | `regexpReviver` |

For `uneval` there is `regexpReplacer`.

```js
import { stringify, parse, regexpReducer, regexpReviver } from 'devalue';

stringify(/ab+c/gi, { RegExp: regexpReducer }); // ["$:RegExp",["ab+c","gi"]]
parse('["$:RegExp",["ab+c","gi"]]', { RegExp: regexpReviver }); // /ab+c/gi
```

The payload is `[source, flags]`, which the reviver passes to `new RegExp(source, flags)`. A RegExp with no flags has `""` as its flags:

```js
stringify(/a\/b/, { RegExp: regexpReducer }); // ["$:RegExp",["a\\/b",""]]
```

A reader without the reviver sees an ordinary custom type it doesn't know, and throws `Unknown type RegExp`.

Because it is a custom type, a RegExp is numbered like any other custom value. The value takes one number, and its payload array takes the next. So here 1 is the RegExp and 2 is its payload:

```js
const rx = /ab+c/gi;
stringify([rx, rx], { RegExp: regexpReducer }); // [["$:RegExp",["ab+c","gi"]],"$R1"]
```

## Sparse arrays

Sparse arrays aren't supported, and there is no helper to opt in. A sparse array is an array with holes: slots that have never been set, as in `[1, , 3]`. Holes behave differently from `undefined`. `forEach` and `map` skip them, `in` says they aren't there, and `JSON.stringify` writes them as `null`. Their length is just a number, so a tiny payload could describe an array with a length of four billion, and ordinary code that loops up to `length` would then do billions of steps. Reading one also means setting elements by index, and readers that didn't check those indices have let a payload set `__proto__` and replace an array's prototype.

The writers throw at the first hole:

```js
stringify([1, , 3]); // throws DevalueError: Cannot stringify a sparse array
```

If you need them anyway, write your own reducer and reviver. A tag such as `["$:SparseArray", ...]` is then an ordinary custom type, and without your reviver the reader throws `Unknown type SparseArray`. Your reviver has to make the checks above itself.

## References

### What they are for

JSON has no way to say "this is the same object as that one". Without references, a value used twice would come back as two separate copies, and a value that contains itself could not be written at all. A reference such as `"$R1"` says "the same value as numbered value 1".

```js
const shared = { a: 1 };
stringify([shared, shared]);
// [{"a":1},"$R1"]

const obj = { message: 'hello' };
obj.self = obj;
stringify(obj);
// {"message":"hello","self":"$R0"}
```

Only the same value met again is a reference. Two values that are equal but not the same one are each written out:

```js
stringify([{ a: 1 }, { a: 1 }]);
// [{"a":1},{"a":1}]
```

### Which values get a number

The reader numbers values in the order it meets them as it reads through the JSON, starting with the root value itself at 0. Nothing in the output says whether it has references in it, so a reader numbers values whether or not anything refers to them. A value is numbered when the reader reaches it, before its contents, which is why a value can refer to itself or to anything that contains it.

These get a number:

- Every object, including arrays, Dates, URLs, URLSearchParams, Temporal values, ArrayBuffers (`$B`), Maps, Sets, boxed primitives, null-prototype objects, typed arrays and DataViews.
- Every custom value.
- Every string at least 32 characters long (`MIN_SHARED_STRING`, counted in UTF-16 code units, as JavaScript's `length` counts them). The first time such a string appears it is written out. After that it is a reference.
- A custom type's payload, if it is an object, an array or a long string. It is numbered like any other value, right after the custom value it belongs to. A reducer can return a value that is also used elsewhere, so the payload may be the target of a reference.

A tagged array takes one number, for the value it stands for. A built-in type's payload is made fresh by the writer, so nothing else can ever point at it, and it doesn't take a number: not the array inside `["$#Map", [...]]` or `["$#Set", [...]]`, not the object inside `["$#null", {...}]`, and not the `[buffer, byteOffset, length]` array of a view of part of a buffer. What is inside that payload is numbered as usual: the objects among a Map's keys and values, the properties of a null-prototype object, a typed array's ArrayBuffer, or a long string in a box.

These do not get a number: numbers, booleans, `null`, strings shorter than 32 characters, `$u`, `$N`, `$I`, `$i`, `$z`, BigInts, promises (`$P`) and plain errors (`$E`).

The order follows the JSON text, with one detail for writers in other languages. JavaScript always lists an object's array-index keys (`"0"`, `"1"`, … up to 2³² − 2) first, in ascending order, and then the other keys in the order they were added. `JSON.parse` keeps that order, so the reader meets index keys first. A writer has to put them first too:

```js
const first = { n: 1 };
const second = { n: 2 };
stringify({ b: first, 1: second, again: [first, second] });
// {"1":{"n":2},"b":{"n":1},"again":["$R2","$R1"]}
```

### Numbering examples

Plain objects, arrays and dates. 0 is the root, 1 is `a`, 2 is `b`, 3 is `c`:

```js
const a = { name: 'devalue' };
const b = new Date(0);
const c = [a];
stringify({ a, b, c, again: [a, b, c] });
// {"a":{"name":"devalue"},"b":"$D0","c":["$R1"],"again":["$R1","$R2","$R3"]}
```

Long strings. 0 is the array, 1 is the string:

```js
stringify(['x'.repeat(32), 'x'.repeat(32)]); // ["xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx","$R1"]
stringify(['x'.repeat(31), 'x'.repeat(31)]); // ["xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx","xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx"]
```

A long string that starts with `$` is written once in its escaped form and then referred to:

```js
const s = '$' + 'x'.repeat(40);
stringify({ a: s, b: s });
// {"a":"$$xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx","b":"$R1"}
```

A Map takes one number, and its entries array doesn't. 0 is the outer array, 1 is the Map and 2 is `shared` (`'k'` is too short to be numbered):

```js
const shared = { a: 1 };
const map = new Map([['k', shared]]);
stringify([map, shared, map]);
// [["$#Map",["k",{"a":1}]],"$R2","$R1"]
```

A Set works the same way. 1 is the Set and 2 is `shared`:

```js
const set = new Set([shared]);
stringify([set, shared, set]);
// [["$#Set",[{"a":1}]],"$R2","$R1"]
```

A null-prototype object takes one number, and the object after its tag doesn't. 1 is the `$#null` value and 2 is `shared`, which is one of its properties:

```js
const bare = Object.assign(Object.create(null), { inner: shared });
stringify([bare, shared, bare]);
// [["$#null",{"inner":{"a":1}}],"$R2","$R1"]
```

A custom value and its payload both take a number. 1 is the Vector, 2 is its payload `[1,2]` and 3 is `shared`:

```js
const v = new Vector(1, 2);
stringify([v, shared, shared, v], { Vector: (x) => x instanceof Vector && [x.x, x.y] });
// [["$:Vector",[1,2]],{"a":1},"$R3","$R1"]
```

That is what lets a reducer return something that is used elsewhere too. Here the reducer returns `data` itself, so 1 is the Wrapper, 2 is `data` as its payload, and the second `data` refers to it:

```js
class Wrapper {
	constructor(data) {
		this.data = data;
	}
}

const data = { a: 1 };
stringify([new Wrapper(data), data], { Wrapper: (x) => x instanceof Wrapper && x.data });
// [["$:Wrapper",{"a":1}],"$R2"]
```

A view of part of a buffer. 1 is the first view and 2 is the buffer. The `[buffer, byteOffset, length]` array isn't numbered. 3 is the second view, which refers to the same buffer:

```js
const buffer = new Uint8Array([1, 2, 3, 4]).buffer;
stringify([new Uint8Array(buffer, 1, 2), new Uint8Array(buffer, 1, 2)]);
// [["$#Uint8Array",["$BAQIDBA==",1,2]],["$#Uint8Array",["$R2",1,2]]]
```

A box comes before the primitive inside it. 1 is the box and 2 is the long string:

```js
const long = 'x'.repeat(32);
stringify([Object(long), long]);
// [["$#Object","xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx"],"$R2"]
```

### How a reference is written

A reference is `$R` followed by the number in plain decimal digits, with no leading zeros, no sign and no decimal point. It always points to a value that has already been numbered, which means earlier in the text, or a value that contains the reference. A forward reference is rejected.

If a custom value's payload refers back to the custom value itself, the reader throws `Invalid circular reference`, unless its reviver is a two-stage one (see [Custom types](#custom-types)).

### Writing without references

With `{ allowReferences: false }`, `stringify` never writes `$R`. A shared value is written out in full each time it appears, and a circular value throws ``Cannot stringify a circular reference when `allowReferences` is `false` ``.

```js
const shared = { a: 1 };
stringify([shared, shared], undefined, { allowReferences: false });
// [{"a":1},{"a":1}]
```

`parse` with `{ allowReferences: false }` numbers nothing. It rejects the first `$R` it meets, whatever its number, and the same `$P` appearing twice, with ``Cannot parse a repeated reference when `allowReferences` is `false` ``. A value read this way is never larger than its text, which matters for untrusted input: a few bytes of `$R` could otherwise stand for a large shared value that later code walks many times.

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

With `{ allowReferences: false }`, each place a promise appears gets its own number, and its result is written once for each place:

```js
await stringifyAsync([p, p], undefined, { allowReferences: false });
// ["$A",["$P1","$P2"],1,{"a":1},2,{"a":1}]
```

### References across roots

The main root and each result are separate roots, but values are numbered through the whole output. The roots are read in the order they appear, and the first numbered value of a result takes the number after the last one of the root before it. So a reference is written the same way wherever it points: at a value earlier in its own root, in the main root, or in a result that came earlier in the output.

```js
// 0 is the main root and 1 is author. the result is 2
const author = { id: 1 };
await stringifyAsync({ author, post: Promise.resolve({ author }) });
// ["$A",{"author":{"id":1},"post":"$P1"},1,{"author":"$R1"}]

// b settles first, so its result comes first: the array is 1 and author is 2
await stringifyAsync({ a: delay(10, { author }), b: delay(1, [author]) });
// ["$A",{"a":"$P1","b":"$P2"},2,[{"id":1}],1,{"author":"$R2"}]

// 0 is the main root and 1 is one. the result is 2 and two is 3
const one = { n: 1 };
const two = { n: 2 };
await stringifyAsync({ one, p: Promise.resolve([two, two, one]) });
// ["$A",{"one":{"n":1},"p":"$P1"},1,[{"n":2},"$R3","$R1"]]

const value = { name: 'root' };
value.self = Promise.resolve(value);
await stringifyAsync(value);
// ["$A",{"name":"root","self":"$P1"},1,"$R0"]
```

A writer keeps one count for the whole output, and a reader keeps one list of numbered values.

### Rejections and errors

The `$A` layout has no way to say that a promise rejected. Instead, `stringifyAsync` fails as a whole:

- If any promise rejects, `stringifyAsync` rejects with that same reason straight away, without waiting for the other promises.
- If a promise resolves to something that cannot be written, such as a function, it rejects with a `DevalueError`. The error's `path` runs through the promise, for example `.bad` or `.foo.array[0]`.
- Only the first failure is reported. `stringifyAsync` attaches to every promise as soon as it finds it, so a promise that rejects later never shows up as an unhandled rejection. This also holds when the first walk throws before every promise has settled.

`stringifyAsync` reads everything that is not behind a promise straight away, and reads what a promise resolved to when it settles. Changing the value afterwards does not change the output.

A stream can say that a promise rejected, with a negative id and an optional `"$E"`. See [Rejections in a stream](#rejections-in-a-stream).

### Reading promises

`parse` and `unflatten` stay synchronous. They read the main root, put a new promise wherever there is a `$P`, then read each result and resolve its promise with it. By the time `parse` returns, every promise in the value has already been fulfilled. Awaiting one still takes a tick, as it does for any promise, but it never waits for anything.

```js
const result = parse('["$A",{"a":1,"user":"$P1","b":2},1,{"name":"Ada"}]');
// { a: 1, user: Promise { { name: 'Ada' } }, b: 2 }
```

The reader can stay synchronous because the whole text is already there. Keeping it synchronous also means `parse` can be used in exactly the same places as before. A thenable comes back as a native promise. A result whose id no `$P` uses is read, so its values take their numbers, and then thrown away.

### Streaming

A stream sends the same values as a sequence of chunks, written and read in order. Each chunk is a JSON array (one line of JSON when encoded as text, so newline-delimited framing works with no extra escaping).

#### Chunk layout

Every chunk is an array:

```
[start, id, value, id, value, ...]
```

The last element may be a marker that ends the stream, which makes the array's length even:

```
[start, id, value, ..., "$."]   the stream ended normally
[start, id, value, ..., "$!"]   the stream was cut short
[start, "$."]                   ended normally, with nothing else in this chunk
[start, "$!"]                   cut short, with nothing else in this chunk
```

`start` is a whole number of at least 0: how many numbered values the reader has read in all previous chunks. On the first chunk it is 0. A reader checks `start` against its own count and rejects the chunk if they differ, so a dropped, duplicated or reordered chunk fails straight away. When references are disabled (`allowReferences: false`), no values are numbered for `$R`, so `start` is always 0.

After `start` come `id, value` pairs, applied one at a time in order:

- `0, root`: a new root value. A stream may send one root in the first chunk or more roots in later chunks.
- `n, result` (`n >= 1`): resolves promise `n` with `result`. As in `$A`, `result` must not be a thenable.
- `-n, reason` (`-n <= -1`): rejects promise `n`; see [Rejections in a stream](#rejections-in-a-stream).

Every pair in a chunk is applied in order before any promise continuation runs.

#### Rejections in a stream

Unlike `$A`, a stream can say that a promise rejected, with a negative id (`-1` rejects promise 1, `-2` rejects promise 2, and so on). The reason is read and numbered like a result, and can hold references and promises of its own. Here the second chunk starts at 1, after the root, and the reason takes number 1:

```
[0,0,{"user":"$P1"}]
[1,-1,{"message":"Not found"},"$."]
```

When there is no reason to send, or the reason (or a resolved value) could not be written, the writer sends `"$E"` without advancing the value count, and the reader rejects the promise with a generic error. `"$E"` takes no number and is only allowed as the whole reason of a pair with a negative id; anywhere else it is rejected.

```
[0,0,{"user":"$P1"}]
[1,-1,"$E","$."]
```

A result for a positive id must not be a thenable, but a reason for a negative id is passed straight to `reject`, even if it is a promise (`reject`, unlike `resolve`, never waits for a thenable).

Negative ids are only part of the streaming chunk format; in `$A`, negative ids are rejected (see [What a reader rejects](#checks-that-keep-the-reader-safe)).

#### Ending a stream

A writer ends a stream by making `"$."` or `"$!"` the last element of its final chunk:

- `"$."` ends the stream normally. Every promise in the stream must already be settled; if any remain pending, the reader rejects the chunk. Otherwise the reader discards its reference and promise tables.
- `"$!"` aborts the stream. The reader rejects every promise that is still pending with a generic stream-aborted error and discards its tables.

Once a stream has ended (via `"$."`, `"$!"`, or a rejected chunk), no further chunks are valid.

#### References and promises across chunks

Values are numbered continuously across every root, result and reason in every chunk, in read order. A value can refer with `$R<n>` to anything numbered before it, whether earlier in the same chunk or in an earlier chunk. `$P<id>` can name any promise the stream has already placed, even one that has settled, and refers to the same promise.

#### Streaming without references

When references are disabled (`allowReferences: false`), values are not numbered for `$R`, so `start` is always 0. The writer writes shared values in full each time and rejects circular values. Promises still have ids, which are separate from value numbers: each occurrence of a promise gets a fresh id (`"$P1"`, `"$P2"`, ...), counting up strictly through the stream.

The reader keeps no value table (only currently pending promises) and rejects:

- a chunk whose `start` is not 0;
- any `$R`;
- a `$P<id>` whose id is not strictly greater than every promise id seen before;
- a settlement for a promise id that is not currently pending.

Because promise ids only increase, a promise cannot be referenced twice, and the reader can discard each promise as soon as it settles, keeping memory proportional only to currently pending promises.

#### Examples

A value with no promises is one chunk (`0` is the root):

```js
stringifyStream({ a: 1 });
// [0,0,{"a":1},"$."]
```

A promise and a cross-chunk reference (`0` is the root, `1` is `author`, so the second chunk starts at `2`):

```js
const author = { id: 1 };
stringifyStream({ author, post: Promise.resolve({ author }) });
// [0,0,{"author":{"id":1},"post":"$P1"}]
// [2,1,{"author":"$R1"},"$."]
```

A rejected promise, with a generic error (`"$E"`, no number) and with a serialized reason (takes number `1`):

```
[0,0,{"user":"$P1"}]
[1,-1,"$E","$."]

[0,0,{"user":"$P1"}]
[1,-1,{"message":"Not found"},"$."]
```

An aborted stream while promise `1` is still pending:

```
[0,0,{"user":"$P1"}]
[1,"$!"]
```

Multiple roots in one stream (`0` is the first root, `1` is `ada`, `2` is the second root referencing `ada`):

```
[0,0,{"user":{"name":"Ada"},"status":"online"}]
[2,0,{"event":"rename","user":"$R1"}]
[3,"$."]
```

Two roots in the same chunk have the same numbering: `[0,0,{"user":{"name":"Ada"},"status":"online"},0,{"event":"rename","user":"$R1"}]`.

Without references, `start` stays `0` and `shared` is written in full each time:

```js
const shared = { a: 1 };
stringifyStream({ one: shared, two: shared, later: Promise.resolve(shared) }, undefined, {
	allowReferences: false
});
// [0,0,{"one":{"a":1},"two":{"a":1},"later":"$P1"}]
// [0,1,{"a":1},"$."]
```

## What a reader rejects

Unless noted, the reader throws `Error('Invalid input')`. The reader checks what keeps it correct and safe, and does not try to catch every way a writer could get things wrong.

### Text that is not JSON

`parse` and a stream reader use `JSON.parse` for text input, so an empty string or broken JSON throws a `SyntaxError`.

### Unknown or badly formed markers

- An unknown marker, such as `"$?"`, or a two-character marker with more after it, such as `"$uu"`.
- `"$T"` or `"$T9x"`: a Temporal digit that is missing or outside 0 to 7.

### Markers in the wrong place

- `$A` anywhere except the very top: `[["$A",1]]`.
- `$P` outside `$A` or a stream: `"$P1"`, `["$P1"]`.
- `"$E"` anywhere except as the whole reason of a pair with a negative id in a stream: `"$E"`, `["$E"]`, `["$A",{"a":"$E"}]`, and in a stream chunk `[0,0,"$P1",-1,["$E"]]`. A string `'$E'` is written `"$$E"`, so it is never mistaken for one.
- `"$."` and `"$!"` anywhere except as the last element of a stream chunk: `"$."`, `["$!"]`, `["$A","$P1",1,"$."]`.

### Bad references

- A reference forward, or to a number that does not exist: `["$R1",{}]`, `[{},"$R4294967296"]`. A reference from the main root to a value in a result is a forward one, since results come later: `["$A",{"a":"$R3","p":"$P1"},1,[{}]]`.
- A number that is not plain digits: `"$R01"`, `"$R1.5"`, `"$R-1"`, `"$R 1"`, `"$R1e0"`, `"$R"`.
- A custom value that refers to itself before its payload exists: `["$:Custom","$R0"]` throws `Invalid circular reference`.
- A boxed primitive or typed array that refers to itself from inside its payload, such as `["$#Object","$R0"]` or `["$#Uint8Array","$R0"]`, throws `Invalid circular reference` too.

### Tagged arrays with the wrong shape

- More or fewer than one payload: `["$#Map","a",1]`, `["$#Set","a","b"]`, `["$#Object",1,2]`, `["$:Custom",1,2]`.
- A Map payload that is not an array, or has a key with no value: `["$#Map",{"a":1}]`, `["$#Map",[1]]`.
- A Set payload that is not an array: `["$#Set","a"]`.
- A `$#null` payload that is not a plain object.
- An unknown built-in tag: `["$#Nope",1]`.
- A custom tag with no reviver: `["$:Nope",1]` throws `Unknown type Nope`.

### Checks that keep the reader safe

- **Typed arrays only accept a real buffer.** Without this check, `["$#Uint8Array",1000000000]` would make the typed array constructor allocate a gigabyte. The default `fromViewInfo` operation checks that what it is given really is an ArrayBuffer, and throws a `TypeError` for anything else: `["$#Uint8Array",1000000000]`, `["$#Uint8Array",{"length":2}]`, `["$#Uint8Array","AQID"]`, a reference to a non-buffer `[{},["$#Uint8Array","$R1"]]` and a reference to itself `["$#Uint8Array","$R0"]`. The reader rejects bounds after the tag, `["$#Uint8Array","$BAQID",0,1]`, and bounds of the wrong length, `["$#Uint8Array",["$BAQID",0]]`. Offsets or lengths outside the buffer are caught by the typed array constructor, which throws a `RangeError`. A custom `fromViewInfo` is responsible for its own check.
- **No `__proto__` keys.** Any object with a `__proto__` key, at any depth and inside `$#null` too, throws ``Cannot parse an object with a `__proto__` property``. This prevents prototype pollution. The writer refuses such objects as well (`Cannot stringify objects with __proto__ keys`).
- **Promise ids in `$A` are whole numbers of at least 1.** Promises are numbered from 1, so there is no promise 0 for a result to belong to, and `$A` has no way to say that a promise rejected. Rejected: `["$A",{"a":1},0,{"b":2}]`, `-1`, `1.5`, `"1"`, `null` as an id, and `"$P0"`, `"$P"`, `"$P01"`, `"$P-1"` as placeholders.
- **Every promise gets a result, and never another promise.** A `$P` with no result would leave whoever awaits it waiting forever: `["$A","$P1"]`, `["$A",["$P1","$P2"],1,5]`. A result that reads as a promise, or as anything else with a `then` method, is rejected, however it was written: bare, through a box (`Object()` of a promise is the promise itself), or through a reviver. A promise resolved with itself would reject with nobody watching, and two resolved with each other would never settle: `["$A","$P1",1,"$P1"]`, `["$A","$P1",1,"$P2",2,"$P1"]`, `["$A","$P1",1,["$#Object","$P2"],2,["$#Object","$P1"]]`.
- **`$A` has the right shape.** It needs a root plus whole `id, result` pairs: `["$A"]`, `["$A","$P1",1]` and `["$A","$P1",1,5,2]` are rejected.

### Streaming chunks

A stream reader accepts negative ids to reject a promise (see [Rejections in a stream](#rejections-in-a-stream)), and otherwise reads values the same way as `$A`. It also rejects:

- A chunk that is not an array: `{"a":1}`, `5`.
- A `start` that is missing or wrong: missing (`[]`), not a whole number (`["0"]`, `[1.5]`), less than 0 (`[-1,"$."]`), not the number of values read so far (`[3,0,{}]` as the first chunk), or not 0 with `{ allowReferences: false }`.
- An id in a pair that is not a whole number: `[0,"0",{}]`, `[0,1.5,{}]`.
- A result or reason for a promise that the stream never placed, or that has already settled: `[0,1,"x"]` as the first chunk, or a second settlement for the same promise, as in `[0,0,"$P1",1,"x",1,"y"]`.
- `"$E"` inside a reason instead of as the whole reason: `[0,0,"$P1",-1,["$E"]]`.
- An even-length chunk whose last element is not `"$."` or `"$!"`: `[0,0,{},5]`.
- `"$."` while a promise is still pending: `[0,0,"$P1","$."]`.
- Any chunk after the stream has ended.
- With `{ allowReferences: false }`, a `$P<id>` whose id is not strictly greater than every promise id seen before: `[0,0,["$P2","$P1"]]` and `[0,0,["$P1","$P1"]]`.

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
["$A",{"lead":{"name":"Ada","team":"$R0"},"joined":"$D1700000000000","roles":["$#Map",["$R1","admin"]],"home":["$:Point",[3,4]],"stats":"$P1"},1,{"lead":"$R1","score":"$n10"}]
```

The same output spread out, with the number of each numbered value:

```
["$A",                                  there is a promise, so the output is [$A, root, id, result]
  {                                     #0  team, the main root
    "lead": {                           #1  ada
      "name": "Ada",
      "team": "$R0"                     ada.team is team (#0): the cycle
    },
    "joined": "$D1700000000000",        #2  the Date, as milliseconds
    "roles": ["$#Map",                  #3  the Map
      [                                 the Map's payload: [key, value], not numbered
        "$R1",                          the key is ada (#1)
        "admin"
      ]
    ],
    "home": ["$:Point",                 #4  the custom value
      [3, 4]                            #5  its payload, what the reducer returned
    ],
    "stats": "$P1"                      promise 1 goes here (promises are not numbered)
  },
  1,                                    what promise 1 resolved to:
  {                                     #6  a new root. numbers carry on from the main root
    "lead": "$R1",                      ada (#1), in the main root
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
