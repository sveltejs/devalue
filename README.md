# devalue

Like `JSON.stringify`, but handles

- cyclical references (`obj.self = obj`)
- repeated references (`[value, value]`)
- `undefined`, `Infinity`, `NaN`, `-0`
- dates
- `Map` and `Set`
- `BigInt`
- `ArrayBuffer` and Typed Arrays
- `URL` and `URLSearchParams`
- `Temporal`
- custom types via replacers, reducers and revivers
- regular expressions, [if you opt in](#regular-expressions)
- promises (via `stringifyAsync`)
- streamed promises (via `unevalStream`)

Try it out [here](https://svelte.dev/repl/138d70def7a748ce9eda736ef1c71239?version=3.49.0).

## Goals:

- Performance
- Security (see [XSS mitigation](#xss-mitigation))
- Compact output

## Non-goals:

- Human-readable output
- Stringifying functions
- Stability of serialization mechanisms between versions (i.e. if you `devalue.stringify` with one version and `devalue.parse` with another, things may break)

## Usage

There are two ways to use `devalue`:

### `uneval`

This function takes a JavaScript value and returns the JavaScript code to create an equivalent value — sort of like `eval` in reverse:

```js
import * as devalue from 'devalue';

let obj = { message: 'hello' };
devalue.uneval(obj); // '{message:"hello"}'

obj.self = obj;
devalue.uneval(obj); // '(function(){let a={};a.message="hello";a.self=a;return a}())'
```

Use `uneval` when you want the most compact possible output and don't want to include any code for parsing the serialized value. The result is suitable for embedding in a `<script>` element or a generated JavaScript module, for example.

### `stringify` and `parse`

These two functions are analogous to `JSON.stringify` and `JSON.parse`:

```js
import * as devalue from 'devalue';

let obj = { message: 'hello' };

let stringified = devalue.stringify(obj); // '{"message":"hello"}'
devalue.parse(stringified); // { message: 'hello' }

obj.self = obj;

stringified = devalue.stringify(obj); // '{"message":"hello","self":"$R0"}'
devalue.parse(stringified); // { message: 'hello', self: [Circular] }
```

Use `stringify` and `parse` when evaluating JavaScript isn't an option (such as when sending untrusted data from client to server).

#### Parsing untrusted input

Because `parse` preserves repeated and cyclical references, a small payload can describe a value that is expensive for other code to work with. An array that is referenced a thousand times costs a few bytes each time in the payload, but code that copies or walks the parsed value — a schema validator, `JSON.stringify`, `structuredClone` — handles the whole array every time it is reached.

Therefore, when parsing untrusted input (for example, data from the client being sent back to the server), use the `allowReferences: false` option. It rejects any payload that contains a reference, so the result has no repeated or cyclical values and what `parse` builds is no larger than the payload describes, just like with `JSON.parse`. On the sending side, pass the same option to `stringify` or `stringifyAsync`. Repeated values are then written out in full each time, and cyclical values throw:

```js
// client
const serialized = devalue.stringify(data, undefined, { allowReferences: false });

// server
const value = devalue.parse(serialized, undefined, { allowReferences: false });
```

The option is also accepted by `unflatten`. Custom revivers and `operations` are not constrained by it: a reviver that returns something larger than its input, or the same object each time, is not covered, so avoid such revivers when parsing untrusted input.

### `stringifyAsync`

`stringifyAsync` is an async version of `stringify` that can handle promises:

```js
import * as devalue from 'devalue';

let obj = {
  quick: 'data',
  slow: fetch('/api/slow').then((r) => r.json())
};

let stringified = await devalue.stringifyAsync(obj);

let data = devalue.parse(stringified); // { quick: 'data', slow: Promise }
await data.slow; // { ... }
```

A promise goes in and a promise comes out: wherever the value held a promise, the parsed value holds a promise for what it resolved to. `parse` and `unflatten` are still synchronous, and every promise they return has already been fulfilled. The same promise in two places comes back as one promise, a thenable comes back as a native promise, and a value with no promises in it is written exactly as `stringify` writes it.

`stringifyAsync` attaches to each promise as soon as it finds it, so one that rejects while another is still pending is not left unhandled. Promises inside what another promise resolved to are found when that promise settles. It rejects with the first failure it sees, whether that is a promise that rejects or a value that cannot be serialized. Everything that is not behind a promise is read straight away, and what a promise resolved to is read when it settles, so changing the value afterwards has no effect on the output.

### `unevalStream`

`unevalStream` is a streaming version of `uneval`. It synchronously returns a `head` statement that recreates the value with every promise _pending_, and a `tail` of statements that settle those promises as they settle on the server. Unlike `uneval`, it needs a small client runtime, `devalue/uneval-stream/client`, which you bundle with your client code:

```js
// server
const { head, tail } = devalue.unevalStream({
  quick: 'data',
  slow: fetch('/api/slow').then((r) => r.json())
});

res.write(`<script>${head}</script>`);
for await (const block of tail) res.write(`<script>${block}</script>`);
```

```js
// client (bundled, and loaded whenever)
import { install } from 'devalue/uneval-stream/client';

install({
  receive(id, value) {
    window.data = value;
  }
});
```

Each payload pushes a message onto a queue at `globalThis.__d`, so it doesn't matter whether `install` runs before, between or after them. Messages are handled in order, each one synchronously: `receive(id, value)` is called with the revived value as soon as the head is handled, and its promises settle as the blocks are handled. `done(id)`, if you pass it, is called once the stream's last block has been handled.

Evaluate `head` once, then each block once, in the order they're produced, in the same realm. Concatenating them into a single script also works. Evaluating them out of order is undefined behaviour. A settled value may contain further promises, which later blocks settle.

- every promise is pending in `head`, regardless of timing
- object identity is preserved across `head` and every block
- the replacer is called at most once per object for the whole stream
- several streams can share a queue, and are kept apart by `id`

#### Client options

| Option    | Description                                                                                                                                                             |
| --------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `receive` | `(id, value) => void`, called with each revived value as soon as its message is handled: once per stream's head, or once per `uneval` for a [`Session`](#session).      |
| `done`    | `(id) => void`, called once per stream after its last block has been handled (including after an abort). Every promise in it has settled, and nothing more will arrive. |
| `target`  | The object that holds the queue. Defaults to `globalThis`.                                                                                                              |
| `key`     | The property of `target` that holds the queue. Defaults to `'__d'`.                                                                                                     |

`target[key]` must be the same place as the server's `scope`. Calling `install` again on the same place (from the same or another copy of the module, for example after HMR) replaces `receive` and `done`, and keeps the streams in flight. `install` throws if the place holds something other than a queue.

#### Options

| Option           | Description                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| ---------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `id`             | Session key (returned as `id`). Random by default; pass a stable value when `head` must be byte-identical across runs, unique on the page while the stream is running.                                                                                                                                                                                                                                                                                                        |
| `scope`          | Trusted, assignable expression that holds the client queue. Defaults to `globalThis.__d`. Must be the same place as `install`'s `target[key]`.                                                                                                                                                                                                                                                                                                                                |
| `signal`         | An `AbortSignal` that stops the tail. The next `next()` yields one final block that rejects every promise still pending on the client with a generic `Error` and ends the stream, so `done` is called, then the tail is done. If the signal is already aborted, or aborts during the head emission, `unevalStream` throws `signal.reason`.                                                                                                                                    |
| `transformError` | `(error) => unknown`, called with a rejection reason, or with the error that kept a resolved value from serializing. Its result (or what its returned promise resolves to) is what the client promise rejects with. As with a replacer, returning `undefined`, `null` or `false` keeps the default: a generic `Error`, so server errors never reach the client unless you opt in. Throwing, rejecting, or returning something that can't be serialized also falls back to it. |

#### Constraints

Don't mutate the input until the tail has finished, and don't mutate the revived value until every block has been evaluated — blocks address existing objects by path.

Only native promises are streamed. Other thenables need a replacer that rebuilds them around a native promise:

```js
devalue.unevalStream(value, (v, js) => {
  if (v instanceof MyThenable) return js`new MyThenable(${Promise.resolve(v)})`;
});
```

#### Versioning

The output of `unevalStream` and `devalue/uneval-stream/client` speak a protocol, and can come from different deployments or caches. They have to come from the same major version of devalue, so update both together.

### `Session`

`unevalStream` decides what goes in each block. If you need to decide that yourself — to send more values after the head, to choose which settled promises go in which payload, or to handle errors per value — use a `Session`, which is what `unevalStream` is built on. It serializes any number of values, in order, against everything it has already sent, and only produces output when you ask for it:

```js
const session = new devalue.Session({ id: 'data' });

res.write(`<script>${session.uneval({ user: getUser() })}</script>`);

// later values can refer to objects and promises from earlier ones
res.write(`<script>${session.uneval({ posts: getPosts() })}</script>`);

while (session.pending > 0) {
  await session.changed();
  const { code, errors } = session.flush();
  for (const { error } of errors) console.warn(error);
  if (code) res.write(`<script>${code}</script>`);
}

res.write(`<script>${session.end()}</script>`);
```

The client is the same `install` as for `unevalStream`. `receive` is called once per `uneval`, and `done` once `end`'s statement has been handled.

| Member    | Description                                                                                                                                                                                                                                                                                                                                                                             |
| --------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `uneval`  | `(value) => string`. A statement that recreates `value` on the client and passes it to `receive`. Promises inside it become pending promises on the client. Throws if `value` can't be serialized, in which case nothing about it is recorded, so the session can carry on.                                                                                                             |
| `flush`   | `() => { code, errors }`. `code` is a statement that settles every promise that has settled since the last flush, or `''`. Settled values may contain further promises, which become pending. `errors` lists the promises that resolved to something that can't be serialized, with the errors that kept them from serializing; they reject on the client, as `transformError` decides. |
| `changed` | `() => Promise<void>`. Resolves once there's something to flush (immediately, if there already is), or once the session has ended. It doesn't flush anything itself, so it's safe to race against other promises, or to abandon.                                                                                                                                                        |
| `pending` | The number of promises sent to the client that a `flush` hasn't settled yet.                                                                                                                                                                                                                                                                                                            |
| `end`     | `() => string`. The final statement: it rejects every promise still pending on the client and ends the stream, so `done` is called. Settlements that haven't been flushed are dropped, so call `flush` first. The session can't be used afterwards.                                                                                                                                     |
| `id`      | The session key, which `receive` and `done` are called with.                                                                                                                                                                                                                                                                                                                            |

`new Session(options)` takes `id`, `scope` and `transformError`, as `unevalStream` does, and `replacer`. A promise that has already settled when it's passed to `uneval` can be flushed after a microtask. Evaluate the statements once each, in the order they were produced, and don't mutate the values you've passed in until the session has ended.

### `flatten` and `unflatten`

When devalued data is one part of a larger JSON document, use `flatten`. It turns your value into plain JSON-compatible data, with dates, Maps, repeated references and so on encoded the same way `stringify` encodes them. You can then put it inside a larger object and serialize the whole thing with `JSON.stringify`, or pass it to something like `Response.json`. On the other side, `unflatten` turns it back into the original value:

```js
import * as devalue from 'devalue';

const input = { message: 'hello', when: new Date(0) };
const json = JSON.stringify({
  type: 'data',
  data: devalue.flatten(input) // { message: 'hello', when: '$D0' }
});

const data = devalue.unflatten(JSON.parse(json).data); // { message: 'hello', when: Date }
```

`flatten` takes the same reducers and options as `stringify`, and `flattenAsync` does what `stringifyAsync` does. A few things to know:

- **The result isn't a copy.** Parts of the value that need no change are returned as they are, and plain data is returned as itself. Don't change the value until the result has been turned into text. With `flattenAsync`, that includes while it is pending.
- **Nothing is escaped for HTML.** `stringify` escapes `<`, U+2028 and U+2029 so its output can go straight into a `<script>`. If you put the result of `flatten` into HTML, that escaping is up to you.
- **Keep key order.** References count values in the order they appear, so the result has to be written with its keys in order, as `JSON.stringify` does. A serializer that sorts keys breaks them.
- **Large buffers are faster through `stringify`.** It splices their base64 text in after `JSON.stringify` has run, where `flatten` has to leave it for `JSON.stringify` to scan.

### Binary data

Node.js `Buffer` values are serialized as `Uint8Array`s containing only the Buffer's visible bytes. Their backing stores are copied, since small Buffers can share an allocation pool containing unrelated, sensitive data. Repeated references to the same Buffer are preserved, but distinct Buffers are given separate backing stores.

For ordinary typed arrays and `DataView`s, devalue serializes the **entire backing `ArrayBuffer`**, preserving shared views and byte offsets. This includes bytes outside a `subarray` or subview. Only serialize these views if their entire backing store is safe to disclose, or copy the intended bytes first:

```js
const copy = new Uint8Array(new Uint8Array(view.buffer, view.byteOffset, view.byteLength));
const serialized = devalue.stringify(copy);
```

This also applies if you explicitly pass `buf.buffer`, or create an ordinary typed array or `DataView` over a Node Buffer's backing store — these values cannot be identified as Node Buffers. To copy a Buffer's contents into an independent typed array, use `new Uint8Array(buf)`.

## Custom types

You can serialize and deserialize custom types by passing a second argument to `stringify` containing an object of types and their _reducers_, and a second argument to `parse` or `unflatten` containing an object of types and their _revivers_:

```js
class Vector {
  constructor(x, y) {
    this.x = x;
    this.y = y;
  }

  magnitude() {
    return Math.sqrt(this.x * this.x + this.y * this.y);
  }
}

const stringified = devalue.stringify(new Vector(30, 40), {
  Vector: (value) => value instanceof Vector && [value.x, value.y]
});

console.log(stringified); // ["$:Vector",[30,40]]

const vector = devalue.parse(stringified, {
  Vector: ([x, y]) => new Vector(x, y)
});

console.log(vector.magnitude()); // 50
```

If a function passed to `stringify` returns a truthy value, it's treated as a match. Reducers are only called on objects and functions, never on strings, numbers, booleans, BigInts, `null` or `undefined`.

A reviver is called once, with the whole payload, so a custom value that contains itself (directly or through other values) can't be revived by a plain function: `parse` throws `Invalid circular reference`. For those types, use a two-stage reviver. `create` makes the value before its payload is read, so anything inside the payload that refers back to it gets that value, and `fill` completes it:

```js
const node = devalue.parse(stringified, {
  Node: {
    create: () => new Node(),
    fill: (node, payload) => {
      node.name = payload.name;
      node.next = payload.next;
    }
  }
});
```

A reviver is only ever given values of its own custom type. Built-in types such as `Map` and `Date` are always read as themselves, so a custom type can have any name, including `Map` or `Date`, without being mixed up with the built-in one.

You can also use custom types with `uneval` by specifying a custom replacer:

```js
devalue.uneval(vector, (value, js) => {
  if (value instanceof Vector) {
    return js`new Vector(${value.x},${value.y})`;
  }
}); // `new Vector(30,40)`
```

The replacer must return a source created with the supplied `js` tag, or `undefined`, `null` or `false` to serialize the value normally. Each value "hole" is recursively serialized. Identifier-like words in the literal template strings (including nested templates) are reserved, so generated variables cannot shadow your constructors, helpers or local bindings.

Note that any variables referenced in the resulting JavaScript (like `Vector` in the example above) must be in scope when it runs.

A replacement written as one expression can't refer to the value it makes, so `uneval` throws for a custom value that contains itself, directly or through other custom values. (A cycle that goes through a plain object, array, `Map` or `Set` works either way.) For those types, return `{ create, fill }`. `create` is an expression that makes the value. `fill` is a function that is given `self`, a reference to the value `create` made, and returns a statement that completes it, run straight after:

```js
devalue.uneval(node, (value, js) => {
  if (value instanceof Node) {
    return {
      create: js`new Node(${value.name})`,
      fill: (self) => js`${self}.next = ${value.next}`
    };
  }
}); // `(function(){let a=new Node("a");a.next = a;return a}())`
```

### Regular expressions

Regular expressions are not supported by default: `uneval`, `stringify` and `stringifyAsync` throw on them. A pattern is code rather than data, and some patterns take exponential time on the right input. If you need them, devalue exports helpers that add them back as a custom type, under the name `RegExp`:

```js
const source = devalue.uneval(value, devalue.regexpReplacer);

const stringified = devalue.stringify(value, { RegExp: devalue.regexpReducer });
const value = devalue.parse(stringified, { RegExp: devalue.regexpReviver });
```

Only opt in if the code receiving these values can handle them safely. In particular, don't run a regular expression from an untrusted source against a string from an untrusted source.

### Sparse arrays

Sparse arrays (arrays with holes, such as `[1, , 3]`) are not supported: `uneval`, `stringify` and `stringifyAsync` throw on them.

## Custom operations

Every introspection `stringify` performs on the value being serialized — property reads, prototype method calls, iteration, type classification — goes through an operations interface that you can override via the `operations` option. Omitted members fall back to the defaults (exported as `defaultStringifyOperations`), which behave exactly as devalue always has.

This is useful in two situations:

**Side-effect-free serialization.** By default, serializing a value can execute user code: getters and proxy traps fire during property reads, `Object.prototype.toString` consults (potentially getter-defined) `Symbol.toStringTag`, and patched prototype methods like `Date.prototype.getTime` or `Map.prototype[Symbol.iterator]` are invoked. Deterministic or sandboxed runtimes can replace these operations with implementations based on captured intrinsics and property descriptors:

```js
const originalGetTime = Date.prototype.getTime;

const stringified = devalue.stringify(value, undefined, {
  operations: {
    // use a captured intrinsic instead of a (possibly patched) prototype method
    timeOf: (date) => originalGetTime.call(date),

    // read through descriptors so getters are never invoked
    get: (object, key) => {
      const descriptor = Object.getOwnPropertyDescriptor(object, key);
      if (descriptor?.get) throw new Error(`refusing to invoke getter for "${key}"`);
      return descriptor?.value;
    }
  }
});
```

**Foreign-runtime serialization.** The `stringify` algorithm never touches the value directly, so "value" can be an opaque handle to something living in another JavaScript runtime — a `node:vm` context, a WASM-hosted engine, a remote process — as long as the operations know how to inspect it. Implement `typeOf`/`tagOf` for classification, `toPrimitive`/`get`/`entriesOf`/etc. for extraction, and `identify` to key deduplication and cycle detection on the underlying value's identity rather than the handle's:

```js
const stringified = devalue.stringify(rootHandle, undefined, {
  operations: {
    identify: (handle) => handle.pointer,
    typeOf: (handle) => handle.typeOf(),
    get: (handle, key) => handle.getProperty(key)
    // ... see StringifyOperations for the full interface
  }
});
```

Reducers compose with custom operations: they receive the raw value/handle, and whatever they return is serialized through the same operations.

### Customizing `parse`

The mirror image: `parse` and `unflatten` build every value through construction operations (`ParseOperations`, defaults exported as `defaultParseOperations`), so you can control what gets created. The members mirror `StringifyOperations` with the host/value-space boundary running the other way: each `fromXxx` inverts the corresponding `toXxx`, `fromXxxInfo` inverts `xxxInfo`, and the bare-verb mutators invert the bare-verb accessors (`set`/`get`, `addValue`/`valuesOf`, `addEntry`/`entriesOf`, `box`/`unbox`).

**Cross-realm revival.** By default the revived value is built from the intrinsics of whichever realm devalue is running in, so `instanceof` checks fail elsewhere. Constructing from a target realm's intrinsics fixes that:

```js
const revived = devalue.parse(serialized, undefined, {
  operations: {
    fromTime: (time) => new sandbox.Date(time),
    createMap: () => new sandbox.Map(),
    createObject: () => sandbox.makeObject()
  }
});
```

**Foreign-runtime revival.** `parse` never inspects the values it creates — it only passes them back into other operations, including `isThenable` for what each promise resolved to — so the operations can build values inside another runtime and return opaque handles:

```js
const rootHandle = devalue.parse(serialized, undefined, {
  operations: {
    fromPrimitive: (primitive) => vm.toHandle(primitive),
    createObject: () => vm.newObject(),
    set: (handle, key, value) => handle.setProp(key, value)
    // ... see ParseOperations for the full interface
  }
});
```

Containers are created empty and populated afterwards (`createMap` then `addEntry`, `createObject` then `set`, and so on) — that ordering is what allows cyclic values to be revived, since the empty container is cached before its contents are built.

Revivers compose the same way reducers do: they receive whatever the operations built, and their return value is used as-is.

## Error handling

If `uneval` or `stringify` encounters a function or a non-POJO that isn't handled by a custom replacer/reducer, it will throw an error. You can find where in the input data the offending value lives by inspecting `error.path`:

```js
try {
  const map = new Map();
  map.set('key', function invalid() {});

  uneval({
    object: {
      array: [map]
    }
  });
} catch (e) {
  console.log(e.path); // '.object.array[0].get("key")'
}
```

## XSS mitigation

Say you're server-rendering a page and want to serialize some state, which could include user input. `JSON.stringify` doesn't protect against XSS attacks:

```js
const state = {
  userinput: `</script><script src='https://evil.com/mwahaha.js'>`
};

const template = `
<script>
  // NEVER DO THIS
  var preloaded = ${JSON.stringify(state)};
</script>`;
```

Which would result in this:

```html
<script>
  // NEVER DO THIS
  var preloaded = {"userinput":"
</script>
<script src="https://evil.com/mwahaha.js">
  "};
</script>
```

Using `uneval` or `stringify`, we're protected against that attack:

```js
const template = `
<script>
  var preloaded = ${uneval(state)};
</script>`;
```

```html
<script>
  var preloaded = {
    userinput:
      "\\u003C\\u002Fscript\\u003E\\u003Cscript src='https:\\u002F\\u002Fevil.com\\u002Fmwahaha.js'\\u003E"
  };
</script>
```

This, along with the fact that `uneval` and `stringify` bail on functions and non-POJOs, stops attackers from executing arbitrary code. Strings generated by `uneval` can be safely deserialized with `eval` or `new Function`:

```js
const value = (0, eval)('(' + str + ')');
```

## Other security considerations

While `uneval` prevents the XSS vulnerability shown above, meaning you can use it to send data from server to client, **you should not send user data from client to server** using the same method. Since it has to be evaluated, an attacker that successfully submitted data that bypassed `uneval` would have access to your system.

When using `eval`, ensure that you call it _indirectly_ so that the evaluated code doesn't have access to the surrounding scope:

```js
{
  const sensitiveData = 'Setec Astronomy';
  eval('sendToEvilServer(sensitiveData)'); // pwned :(
  (0, eval)('sendToEvilServer(sensitiveData)'); // nice try, evildoer!
}
```

Using `new Function(code)` is akin to using indirect eval.

## See also

- [lave](https://github.com/jed/lave) by Jed Schmidt
- [arson](https://github.com/benjamn/arson) by Ben Newman. The `stringify`/`parse` approach in `devalue` was inspired by `arson`
- [oson](https://github.com/KnorpelSenf/oson) by Steffen Trog
- [tosource](https://github.com/marcello3d/node-tosource) by Marcello Bastéa-Forte
- [serialize-javascript](https://github.com/yahoo/serialize-javascript) by Eric Ferraiuolo
- [jsesc](https://github.com/mathiasbynens/jsesc) by Mathias Bynens
- [superjson](https://github.com/blitz-js/superjson) by Blitz
- [next-json](https://github.com/iccicci/next-json) by Daniele Ricci

## License

[MIT](LICENSE)
