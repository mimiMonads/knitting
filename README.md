# knitting

[![JSR Version](https://jsr.io/badges/@vixeny/knitting)](https://jsr.io/@vixeny/knitting)
[![npm Version](https://img.shields.io/npm/v/knitting?logo=npm&logoColor=white)](https://www.npmjs.com/package/knitting)
[![Tests](https://github.com/mimiMonads/knitting/actions/workflows/test.yml/badge.svg?branch=main)](https://github.com/mimiMonads/knitting/actions/workflows/test.yml)
[![Coverage Workflow](https://github.com/mimiMonads/knitting/actions/workflows/coverage.yml/badge.svg?branch=main)](https://github.com/mimiMonads/knitting/actions/workflows/coverage.yml)
[![License](https://img.shields.io/badge/license-Apache--2.0-blue.svg)](https://www.apache.org/licenses/LICENSE-2.0)

Knitting is a worker pool for Node.js, Deno, and Bun, with a focus on HTTP servers
and request offloading. It runs JavaScript and TypeScript functions in threads or
separate processes. Calls use shared memory, and results come back as promises.

Website: [js.knitting.run](https://js.knitting.run/)

For agents, the website provides a compact documentation map in
[`llms.txt`](https://js.knitting.run/llms.txt) and full documentation in
[`llms-full.txt`](https://js.knitting.run/llms-full.txt).

Knitting specializes in:

- Offloading CPU-heavy work from HTTP request handlers.
- Parsing and validating request bodies.
- Server-side rendering and compression.
- Sharing large buffers between workers.
- Running tasks across threads and processes.

[Documentation](https://js.knitting.run/) · [API guide](docs/guide.md) · [Source map](map.md) · [Discord](https://discord.gg/qUguPADQnT)

## Install

```sh
npm install knitting
```

For Deno, use `deno add --npm knitting`.

## Example

Save this as `example.mjs`:

```js
import { createPool, isMain } from "knitting";

export const square = (value) => value * value;
export const greet = (name) => `hello ${name}`;

if (isMain) {
  const pool = createPool({ threads: 2 })({ square, greet });

  try {
    const [four, message] = await Promise.all([
      pool.call.square(2),
      pool.call.greet("knitting"),
    ]);
    console.log({ four, message });
  } finally {
    await pool.shutdown();
  }
}
```

Run it with Node.js, Bun, or Deno:

```sh
node example.mjs
bun example.mjs
deno run -A example.mjs
```

The result is `{ four: 4, message: "hello knitting" }`.

Export your functions so workers can load them. Keep pool creation inside
`if (isMain)` so workers don't create pools of their own. Call `shutdown()` when
you're done; `finally` makes sure it also runs if a task fails.

This example works on Node.js 22. Runtimes with `await using` can use it for
cleanup instead; see [pool cleanup](docs/guide.md#the-mental-model).
Deno's `-A` grants all permissions for the example.

## Features

- Typed function calls across threads and processes.
- Timeouts and cancellation.
- JSON, typed arrays, and shared buffers.
- Work stealing and scheduling options.
- [Browser support](BROWSER.md) for pages with cross-origin isolation enabled.

See the [API guide](docs/guide.md) for configuration and experimental backends.

## Runtime support

Knitting requires Node.js 22+, Deno 2+, or Bun 1+.
The [test workflow](https://github.com/mimiMonads/knitting/actions/workflows/test.yml)
covers Linux, macOS, and Windows; check it for tested versions and results.

Node.js native addons are packaged for 22 and 24 on Linux x64, macOS x64/arm64,
and Windows x64. Node.js 26 has an experimental FFI backend. See
[native support](docs/guide.md#platform-and-native-support) for details.

Permissions depend on the runtime and worker type. Read the
[permission guide](docs/guide.md#permissions) when setting up process isolation.

## Benchmarks

Shared memory can reduce the cost of sending work to a worker. How much it helps
depends on the task, payload, runtime, and pool settings.

```sh
./run.sh --json --bench=doorbell --runtime=node
```

See the [benchmarks](https://github.com/mimiMonads/knitting/blob/main/bench/README.md)
for commands, measurements, and reports. Compare repeated runs with the same
settings, and test your own workload before drawing conclusions.

## Development

Bun runs the build scripts. Install Node.js and Deno too if you want to test all
three runtimes.

```sh
bun install --frozen-lockfile
bun run build
npm run test:node
npm run test:bun
npm run test:deno
```

See [Contributing](https://github.com/mimiMonads/knitting/blob/main/CONTRIBUTING.md)
for native builds, browser tests, and pull requests. Report security issues using
the [security policy](https://github.com/mimiMonads/knitting/blob/main/SECURITY.md).

## License

[Apache-2.0](LICENSE).

## Standalone channels

`KnitChannel` exposes the worker frame codec as a two-ended shared-memory
connection. It does not start a worker or execute functions. The creator chooses
function names and their IDs; the peer may supply its own functions for lookup.
Each received message contains the numeric `id`, optional `name` and local
`fn`, and the `value` sent with it.

```ts
import { KnitChannel } from "knitting";

const square = (n: number) => n * n;
const channel = KnitChannel.create({
  functions: { square },
  // A named mapping lets an independent process reopen the same memory.
  memory: { mode: "create", name: "/my-knit-channel" },
});
const metadata = channel.toMetadata(); // Send this through your bootstrap/IPC.

// In the other process, after receiving metadata:
const peer = KnitChannel.connect(metadata, { functions: { square } });

// Send by registered function, name, numeric ID, or the typed proxy.
const sent = channel.to.square(4);
const message = await peer.next();
if (!message.done && message.value.fn) {
  console.log(message.value.fn(message.value.value as number)); // 16
}
await sent;
await peer.shutdown();
await channel.shutdown();
```

The example shows both endpoints together for clarity; normally the peer opens
metadata in another process. Metadata describes a mapping and does **not** pass
an OS file descriptor. Use a named mapping or arrange descriptor inheritance or
transfer separately. Only one peer may connect. Both endpoints may send and
receive, and `for await (const message of channel)` consumes incoming frames.
Functions are local references, never serialized or run automatically. Numeric
IDs can also be used without a function registry; unknown IDs have no name or
function. Register the same names on the peer to resolve `fn` there.

`send()` resolves when the peer has decoded the message, providing backpressure;
messages are delivered in order in each direction. Each direction can publish
up to 32 messages using the original worker codec, while further sends queue
locally. The channel recycles task shells and drains sends, decoded messages,
and acknowledgements through the original runtime’s coalesced JavaScript pump.
`next()` and `send()` wait asynchronously without occupying libuv workers.
Close both ends with
`await channel.shutdown()` to stop waits and release the local mapping where
the runtime supports explicit release; otherwise it is reclaimed with the
channel by the runtime. A pending send rejects if the channel closes before
receipt.

`waitAsync()` is an alias for `next()`: it waits for the next message or
closure without blocking the event loop.
The creator is responsible for unlinking a named mapping when it is no longer
needed, using `getDefaultProcessSharedBufferPrimitives().unlinkSharedMemory`.
The per-direction payload arena defaults to 256 KiB and can be changed with
`payloadBytes` (a multiple of 64); the worker codec limits a dynamic payload to
one eighth of that arena. Await promise values before sending. As with the worker
protocol, payloads must be supported by Knitting's codec and process-shared
buffers still need a valid descriptor or name in the receiving process.

A peer can opt into automatic cleanup when the creator ends the session:

```ts
// Peer: start watching without blocking your receive loop.
const stopped = peer.shutdownOnSignal();

// Creator: publishes the shutdown signal and closes its endpoint.
await channel.shutdownOnSignal();

// Peer: resolves after the signal is observed and the peer has shut down.
await stopped;
```

`shutdownOnSignal()` closes the creator and publishes the shutdown signal. On
the peer, it waits on the creator's shared shutdown word, even when no receive is
pending. The creator’s `shutdown()` publishes the same signal. The peer's
pending receives finish and unreceived sends reject. It does not terminate a process or unlink the mapping.
If a creator crashes without publishing shutdown, the peer needs its own
process-liveness or timeout policy.


`KnitChannel` currently supports Node.js on Linux and uses the native addon for
shared-memory mapping. It does not use native async futex waits.

For prompt wakeups after idle, reuse your existing process IPC or MessagePort
connection as a notification source. Supply `notifyPeer` on each endpoint and
route the corresponding notification to the receiving endpoint’s `wake()`:

```ts
// Host: peerProcess is the child using this channel’s metadata.
const channel = KnitChannel.create({
  memory: { mode: "create", name: "/my-knit-channel" },
  notifyPeer: () => peerProcess.send("knit:wake"),
});
peerProcess.on("message", (message) => {
  if (message === "knit:wake") channel.wake();
});

// Peer:
const peer = KnitChannel.connect(metadata, {
  notifyPeer: () => process.send!("knit:wake"),
});
process.on("message", (message) => {
  if (message === "knit:wake") peer.wake();
});
```

The notification carries no message payload. Shared atomic gates coalesce rings
and the receiver checks for publications again after arming to avoid missed
wakeups. A 1-second watchdog covers lost notifications, as in the original
process dispatcher. The caller owns the IPC connection and its listener cleanup;
use a distinct notification tag per channel when sharing one connection.

Without notification hooks, the channel uses the original dispatcher’s polling
and backoff pattern. `dispatcher.stallFreeLoops` defaults to 128 and
`dispatcher.maxBackoffMs` to 10. This fallback yields to other JavaScript work,
but an echo after idle can pay backoff on both endpoints. Use the notification
hooks for latency-sensitive workloads.

For dedicated processes or threads, `sendSync()` and `nextSync()` busy-wait on
the shared protocol. Both endpoints may use these methods:

```ts
// Creator, while the peer is running in a different process or thread:
channel.sendSync(square, 4, { timeoutMs: 1000 });
const response = channel.nextSync({ timeoutMs: 1000 });

// Peer:
for (;;) {
  const message = peer.nextSync();
  if (message.done) break;
  peer.sendSync(message.value.id, message.value.value, { timeoutMs: 1000 });
}
```

These methods block their calling thread and can use a full CPU core. The peer
must make progress on another process or thread; placing both endpoints on the
same event loop can deadlock. A receive timeout throws without closing the
channel. A send timeout closes the local endpoint because its published message
may still be in flight. An asynchronous send or receive already queued on the
same endpoint prevents a synchronous operation in that direction. Timeouts are
optional; without one, a wait can spin indefinitely if its peer disappears.
