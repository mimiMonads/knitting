import assert from "node:assert/strict";
import runtimeTest from "./_runner.ts";
import { KnitChannel } from "../src/channel/knit-channel.ts";
import {
  DEFAULT_NODE_FUTEX_ADDON,
  loadNodeFutexAddon,
} from "../src/connections/node.ts";
import {
  getDefaultProcessSharedBufferPrimitives,
  ProcessSharedBuffer,
} from "../src/connections/process-shared-buffer.ts";

// Deno's Node compatibility declarations omit inherited EventEmitter methods.
type NodeEvents = {
  on: (event: string, listener: (...args: any[]) => void) => void;
  once: (event: string, listener: (...args: any[]) => void) => void;
};

const square = (n: number) => n * n;
const greet = (name: string) => `hello ${name}`;
const functions = { square, greet };
const pair = () => {
  const owner = KnitChannel.create({ functions });
  const peer = KnitChannel.connect(owner.toMetadata(), { functions });
  return { owner, peer };
};

const nativeWaitAvailable = (() => {
  if (
    process.platform !== "linux" || !!process.versions.bun ||
    "Deno" in globalThis
  ) return false;
  try {
    return !!(loadNodeFutexAddon().waitU32Async ||
      loadNodeFutexAddon(DEFAULT_NODE_FUTEX_ADDON).waitU32Async);
  } catch {
    return false;
  }
})();
const channelAvailable = process.platform === "linux" &&
  !process.versions.bun && !("Deno" in globalThis);
const test = channelAvailable ? runtimeTest : runtimeTest.skip;

test("native wait resumes an otherwise idle event loop", {
  skip: !nativeWaitAvailable,
}, async () => {
  let addon = loadNodeFutexAddon();
  if (!addon.waitU32Async) addon = loadNodeFutexAddon(DEFAULT_NODE_FUTEX_ADDON);
  const word = new Int32Array(new SharedArrayBuffer(4));
  const wait = addon.waitU32Async!(word.buffer, 0, 0, 1000);
  const timeout = setTimeout(() => {}, 500);
  try {
    setTimeout(() => {
      Atomics.store(word, 0, 1);
      addon.wakeU32(word.buffer, 0, 1);
    }, 20);
    const start = performance.now();
    await wait;
    assert.ok(
      performance.now() - start < 250,
      "wait did not resume until another event",
    );
  } finally {
    clearTimeout(timeout);
  }
});

test("dispatcher preserves ordering, yields to timers, and closes cleanly", async () => {
  const owner = KnitChannel.create();
  const peer = KnitChannel.connect(owner.toMetadata());
  try {
    const receives = Array.from({ length: 12 }, () => peer.waitAsync());
    await new Promise((resolve) => setTimeout(resolve, 10));
    const sends = Array.from({ length: 12 }, (_, i) => owner.send(0, i));
    assert.deepEqual(
      (await Promise.all(receives)).map((r) => r.value?.value),
      Array.from({ length: 12 }, (_, i) => i),
    );
    await Promise.all(sends);
    const waiting = peer.waitAsync();
    await new Promise((resolve) => setTimeout(resolve, 5));
    owner.close();
    assert.equal((await waiting).done, true);
  } finally {
    await owner.shutdown();
    await peer.shutdown();
  }
});

test("channel exchanges frames by function, proxy, and numeric id in order", async () => {
  const { owner, peer } = pair();
  try {
    const sends = [
      owner.send(square, 3),
      owner.to.greet("Ada"),
      owner.send(42, { ok: true }),
    ];
    const first = await peer.next();
    const second = await peer.next();
    const third = await peer.next();
    assert.deepEqual(first.value, {
      id: 0,
      name: "square",
      fn: square,
      value: 3,
    });
    assert.deepEqual(second.value, {
      id: 1,
      name: "greet",
      fn: greet,
      value: "Ada",
    });
    assert.deepEqual(third.value, {
      id: 42,
      name: undefined,
      fn: undefined,
      value: { ok: true },
    });
    await Promise.all(sends);
    const reply = peer.send(greet, "back");
    assert.equal((await owner.next()).value?.value, "back");
    await reply;
  } finally {
    await owner.shutdown();
    await peer.shutdown();
  }
});

test("channel waits without blocking timers and close ends pending receives", async () => {
  const { owner, peer } = pair();
  try {
    const next = peer.next();
    await new Promise((resolve) => setTimeout(resolve, 15));
    const send = owner.send(7, "ready");
    assert.equal((await next).value?.value, "ready");
    await send;
    const waiting = peer.next();
    owner.close();
    assert.equal((await waiting).done, true);
  } finally {
    await owner.shutdown();
    await peer.shutdown();
  }
});

test("waitAsync receives the next message and wakes on closure", async () => {
  const { owner, peer } = pair();
  try {
    const next = peer.waitAsync();
    await new Promise((resolve) => setTimeout(resolve, 10));
    const send = owner.send(0, 1);
    assert.equal((await next).value?.value, 1);
    await send;
    const pending = peer.waitAsync();
    owner.close();
    assert.equal((await pending).done, true);
  } finally {
    await owner.shutdown();
    await peer.shutdown();
  }
});

test("channel rejects duplicate attachment, invalid targets and closed sends", async () => {
  const { owner, peer } = pair();
  try {
    assert.throws(
      () => KnitChannel.connect({ ...owner.toMetadata(), version: 0 } as any),
      /invalid channel metadata/,
    );
    assert.throws(
      () => KnitChannel.connect(owner.toMetadata()),
      /already connected/,
    );
    await assert.rejects(owner.send((n: number) => n, 1), /unknown/);
    await assert.rejects(owner.send(65536), /invalid id/);
    peer.close();
    await assert.rejects(owner.send(1), /closed/);
  } finally {
    await owner.shutdown();
    await peer.shutdown();
  }
});

for (const doorbell of [false, true]) {
  test(
    `named channel works between independently spawned processes (IPC doorbell: ${doorbell})`,
    {
      timeout: 10000,
      skip: !channelAvailable,
    },
    async () => {
      const { spawn } = await import("node:child_process");
      const primitives = getDefaultProcessSharedBufferPrimitives();
      const name = `kc_${Date.now().toString(36)}_${
        Math.random().toString(36).slice(2, 8)
      }`;
      const owner = KnitChannel.create({
        functions,
        memory: { mode: "create", name },
        dispatcher: { stallFreeLoops: 0 },
        notifyPeer: doorbell
          ? () => {
            if (child.connected) child.send(0, () => {});
          }
          : undefined,
      });
      const { fileURLToPath } = await import("node:url");
      const fixture = fileURLToPath(
        new URL("./fixtures/knit-channel-peer.ts", import.meta.url),
      );
      const isDeno = "Deno" in globalThis;
      const args = isDeno
        ? ["run", "-A", fixture]
        : ["--no-warnings", "--experimental-transform-types", fixture];
      const child = spawn(process.execPath, [
        ...args,
        JSON.stringify(owner.toMetadata()),
      ], {
        stdio: doorbell
          ? ["ignore", "pipe", "pipe", "ipc"]
          : ["ignore", "pipe", "pipe"],
      });
      const events = child as unknown as NodeEvents;
      if (doorbell) events.on("message", () => owner.wake());
      let stderr = "";
      child.stderr!.setEncoding("utf8");
      child.stderr!.on("data", (data) => stderr += data);
      const exited = new Promise<number | null>((resolve, reject) => {
        events.on("error", reject);
        events.on("exit", resolve);
      });
      try {
        const send = owner.send(square, 12);
        const result = await Promise.race([
          owner.next(),
          exited.then((code) => {
            throw new Error(`peer exited ${code}: ${stderr}`);
          }),
        ]);
        assert.equal(result.value?.value, 144);
        await send;
        assert.equal(await exited, 0, stderr);
      } finally {
        await owner.shutdown();
        child.kill();
        primitives.unlinkSharedMemory?.(name);
      }
    },
  );
}

test("concurrent receives preserve order and pending sends reject on close", async () => {
  const { owner, peer } = pair();
  try {
    const receives = Array.from({ length: 40 }, () => peer.next());
    const sends = Array.from({ length: 40 }, (_, i) => owner.send(0, i));
    assert.deepEqual(
      (await Promise.all(receives)).map((item) => item.value?.value),
      Array.from({ length: 40 }, (_, i) => i),
    );
    await Promise.all(sends);
    const unreceived = owner.send(0, "pending");
    await new Promise((resolve) => setTimeout(resolve, 10));
    peer.close();
    await assert.rejects(unreceived, /closed/);
  } finally {
    await owner.shutdown();
    await peer.shutdown();
  }
});

test(
  "sends during serialization preserve FIFO and acknowledgements under backpressure",
  { timeout: 5000 },
  async () => {
    for (const prefixCount of [0, 8]) {
      const { owner, peer } = pair();
      let nested: Promise<void> | undefined;
      try {
        const prefix = Array.from(
          { length: prefixCount },
          (_, index) => new Uint8Array(32000).fill(index),
        );
        const sends = prefix.map((value) => owner.send(7, value));
        const outerValue = { value: "x".repeat(32000) };
        sends.push(owner.send(7, {
          toJSON() {
            nested ??= owner.send(7, "nested");
            return outerValue;
          },
        }));
        const received = await Promise.all(
          Array.from({ length: prefixCount + 2 }, () => peer.next()),
        );
        assert.deepEqual(received.map((message) => message.value?.value), [
          ...prefix,
          outerValue,
          "nested",
        ]);
        assert.ok(nested);
        await Promise.all([...sends, nested]);
      } finally {
        await owner.shutdown();
        await peer.shutdown();
      }
    }
  },
);

test("bad payloads do not poison later sends", async () => {
  const { owner, peer } = pair();
  try {
    await assert.rejects(
      owner.send(0, new Uint8Array(40000)),
      /payload|KNT_ERROR/i,
    );
    const send = owner.send(0, "ok");
    assert.equal((await peer.next()).value?.value, "ok");
    await send;
  } finally {
    await owner.shutdown();
    await peer.shutdown();
  }
});

test("creator shutdown signals peer and releases its pending operations", async () => {
  const { owner, peer } = pair();
  try {
    const onSignal = peer.shutdownOnSignal();
    assert.equal(peer.shutdownOnSignal(), onSignal);
    const waiting = peer.next();
    const unreceived = peer.send(1, "pending");
    await new Promise((resolve) => setTimeout(resolve, 15));
    await owner.shutdownOnSignal();
    assert.equal((await waiting).done, true);
    await assert.rejects(unreceived, /closed/);
    await onSignal;
    await assert.rejects(peer.send(1), /closed/);
  } finally {
    await owner.shutdown();
    await peer.shutdown();
  }
});

test("stopping a peer cancels its signal wait", async () => {
  const { owner, peer } = pair();
  const waiting = peer.shutdownOnSignal();
  await peer.shutdown();
  await waiting;
  await owner.shutdown();
});

test("shutdownOnSignal releases the peer mapping once without any receive", async () => {
  let released = 0;
  let memory: SharedArrayBuffer;
  const owner = KnitChannel.create({
    creator: {
      createSharedMemory(options) {
        const size = typeof options === "number" ? options : options.size;
        memory = new SharedArrayBuffer(size);
        return {
          runtime: "node",
          fd: 7,
          size,
          byteLength: size,
          buffer: memory,
          sab: memory,
          kind: "shared-array-buffer",
        };
      },
    },
  });
  const peer = KnitChannel.connect(owner.toMetadata(), {
    mapper: {
      mapSharedMemory({ size }) {
        return {
          runtime: "node",
          fd: 7,
          size,
          byteLength: size,
          buffer: memory,
          sab: memory,
          kind: "shared-array-buffer",
          close: () => {
            released++;
          },
        };
      },
    },
  });
  try {
    const signalled = peer.shutdownOnSignal();
    await owner.shutdown();
    await signalled;
    assert.equal(released, 1);
    await peer.shutdown();
    assert.equal(released, 1);
  } finally {
    await owner.shutdown();
    await peer.shutdown();
  }
});

test("creator signals an idle peer in another process to shut down", {
  timeout: 10000,
  skip: process.platform === "darwin" && !!process.versions.bun,
}, async () => {
  const { spawn } = await import("node:child_process");
  const { fileURLToPath } = await import("node:url");
  const primitives = getDefaultProcessSharedBufferPrimitives();
  const name = `ks_${Date.now().toString(36)}_${
    Math.random().toString(36).slice(2, 8)
  }`;
  const owner = KnitChannel.create({ memory: { mode: "create", name } });
  const fixture = fileURLToPath(
    new URL("./fixtures/knit-channel-signal-peer.ts", import.meta.url),
  );
  const args = "Deno" in globalThis
    ? ["run", "-A", fixture]
    : process.versions.bun
    ? ["run", fixture]
    : ["--no-warnings", "--experimental-transform-types", fixture];
  const child = spawn(process.execPath, [
    ...args,
    JSON.stringify(owner.toMetadata()),
  ], { stdio: ["ignore", "pipe", "pipe"] });
  let stdout = "";
  let stderr = "";
  child.stdout.setEncoding("utf8");
  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (chunk) => {
    stderr += chunk;
  });
  let readyResolve!: () => void;
  const ready = new Promise<void>((resolve) => {
    readyResolve = resolve;
  });
  child.stdout.on("data", (chunk) => {
    stdout += chunk;
    if (stdout.includes("READY\n")) readyResolve();
  });
  const exit = new Promise<number | null>((resolve, reject) => {
    const events = child as unknown as NodeEvents;
    events.on("error", reject);
    events.on("exit", resolve);
  });
  try {
    await Promise.race([
      ready,
      exit.then((code) => {
        throw new Error(`peer exited before ready: ${code} ${stderr}`);
      }),
    ]);
    await owner.shutdownOnSignal();
    assert.equal(await exit, 0, stderr);
    assert.match(stdout, /STOPPED/);
  } finally {
    await owner.shutdown();
    child.kill();
    primitives.unlinkSharedMemory?.(name);
  }
});

test("shared-SAB endpoints drain publications and acknowledgements", async () => {
  let memory: SharedArrayBuffer;
  const owner = KnitChannel.create({
    creator: {
      createSharedMemory(options) {
        const size = typeof options === "number" ? options : options.size;
        memory = new SharedArrayBuffer(size);
        return {
          runtime: "node",
          fd: 7,
          size,
          byteLength: size,
          buffer: memory,
          sab: memory,
          kind: "shared-array-buffer",
        };
      },
    },
  });
  const peer = KnitChannel.connect(owner.toMetadata(), {
    mapper: {
      mapSharedMemory({ size }) {
        return {
          runtime: "node",
          fd: 7,
          size,
          byteLength: size,
          buffer: memory,
          sab: memory,
          kind: "shared-array-buffer",
        };
      },
    },
  });
  try {
    const received = peer.next();
    await new Promise((resolve) => setTimeout(resolve, 1));
    const sent = owner.send(1, "hello");
    assert.equal((await received).value?.value, "hello");
    await sent;
    const pending = Array.from({ length: 40 }, (_, i) => owner.send(1, i));
    const reads = Array.from({ length: 40 }, () => peer.next());
    const values = await Promise.all(reads);
    assert.deepEqual(
      values.map((item) => item.value?.value),
      Array.from({ length: 40 }, (_, i) => i),
    );
    await Promise.all(pending);
  } finally {
    await owner.shutdown();
    await peer.shutdown();
  }
});

test("synchronous channels exchange frames between busy processes", {
  timeout: 15000,
  skip: process.platform === "darwin" && !!process.versions.bun,
}, async () => {
  const { spawn } = await import("node:child_process");
  const { fileURLToPath } = await import("node:url");
  const primitives = getDefaultProcessSharedBufferPrimitives();
  const name = `kcs_${Date.now().toString(36)}_${
    Math.random().toString(36).slice(2, 8)
  }`;
  const owner = KnitChannel.create({
    functions,
    memory: { mode: "create", name },
  });
  const fixture = fileURLToPath(
    new URL("./fixtures/knit-channel-sync-peer.ts", import.meta.url),
  );
  const args = "Deno" in globalThis
    ? ["run", "-A", fixture]
    : process.versions.bun
    ? ["run", fixture]
    : ["--no-warnings", "--experimental-transform-types", fixture];
  const child = spawn(process.execPath, [
    ...args,
    JSON.stringify(owner.toMetadata()),
  ], { stdio: ["ignore", "ignore", "pipe"] });
  let stderr = "";
  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (data) => {
    stderr += data;
  });
  const exited = new Promise<number | null>((resolve, reject) => {
    const events = child as unknown as NodeEvents;
    events.on("error", reject);
    events.on("exit", resolve);
  });
  try {
    for (let index = 0; index < 100; index++) {
      const value = new Uint8Array([index, 42]);
      owner.sendSync(square, value, { timeoutMs: 5000 });
      const reply = owner.nextSync({ timeoutMs: 5000 });
      assert.equal(reply.done, false);
      assert.equal(reply.value?.id, 0);
      assert.deepEqual(reply.value?.value, value);
    }
    const mixedValues = [
      0,
      -0,
      NaN,
      Infinity,
      -Infinity,
      1.25,
      Number.MAX_SAFE_INTEGER,
      "x".repeat(5000),
      { kind: "mixed", n: 7 },
      new Uint8Array(6000).fill(9),
      42,
    ];
    for (const value of mixedValues) {
      owner.sendSync(7, value, { timeoutMs: 5000 });
      const reply = owner.nextSync({ timeoutMs: 5000 });
      assert.equal(reply.value?.id, 7);
      assert.deepEqual(reply.value?.value, value);
    }
    const payloadName = `kcp_${Date.now().toString(36)}_${
      Math.random().toString(36).slice(2, 8)
    }`;
    const shared = ProcessSharedBuffer.create({
      size: 64,
      mode: "create",
      name: payloadName,
    });
    try {
      owner.sendSync(7, shared, { timeoutMs: 5000 });
      const reply = owner.nextSync({ timeoutMs: 5000 });
      assert.ok(reply.value?.value instanceof ProcessSharedBuffer);
      assert.deepEqual(reply.value.value.toMetadata(), shared.toMetadata());
    } finally {
      shared.descriptor.mapping?.close?.();
      primitives.unlinkSharedMemory?.(payloadName);
    }
    const asynchronousSend = owner.send(7, 123.5);
    const asynchronousReply = owner.next();
    assert.equal((await asynchronousReply).value?.value, 123.5);
    await asynchronousSend;
    owner.sendSync(7, -7, { timeoutMs: 5000 });
    assert.equal(owner.nextSync({ timeoutMs: 5000 }).value?.value, -7);
    await owner.shutdown();
    assert.equal(await exited, 0, stderr);
  } finally {
    await owner.shutdown();
    child.kill();
    primitives.unlinkSharedMemory?.(name);
  }
});

test("synchronous waits time out and reject conflicts with pending async operations", async () => {
  const { owner, peer } = pair();
  try {
    assert.throws(() => peer.nextSync({ timeoutMs: 3 }), /receive timed out/);
    assert.throws(() => peer.nextSync({ timeoutMs: -1 }), /timeoutMs/);
    const read = peer.next();
    assert.throws(() => peer.nextSync({ timeoutMs: 0 }), /another receive/);
    const send = owner.send(1, "pending");
    assert.throws(
      () => owner.sendSync(1, "conflict", { timeoutMs: 0 }),
      /another send/,
    );
    assert.equal((await read).value?.value, "pending");
    await send;
    assert.throws(
      () => owner.sendSync(1, "no reader", { timeoutMs: 3 }),
      /send timed out/,
    );
    assert.equal((await owner.next()).done, true);
    await assert.rejects(owner.send(1), /closed/);
  } finally {
    await owner.shutdown();
    await peer.shutdown();
  }
});

test("synchronous encoder failures settle safely before later sends", async () => {
  const { owner, peer } = pair();
  try {
    assert.throws(
      () => owner.sendSync(0, new Uint8Array(40000), { timeoutMs: 10 }),
      /could not encode/,
    );
    await assert.rejects(
      owner.send(0, "early"),
      /encoding error is still settling/,
    );
    await Promise.resolve();
    const sent = owner.send(0, "ok");
    assert.equal((await peer.next()).value?.value, "ok");
    await sent;
  } finally {
    await owner.shutdown();
    await peer.shutdown();
  }
});

for (const peerMode of ["sync", "async"] as const) {
  test(
    `dispatcher works with a ${peerMode} peer sharing a SAB across threads`,
    {
      timeout: 15000,
      skip: !!process.versions.bun || "Deno" in globalThis,
    },
    async () => {
      const { Worker } = await import("node:worker_threads");
      let memory: SharedArrayBuffer;
      const owner = KnitChannel.create({
        creator: {
          createSharedMemory(options) {
            const size = typeof options === "number" ? options : options.size;
            memory = new SharedArrayBuffer(size);
            return {
              runtime: "node",
              fd: 7,
              size,
              byteLength: size,
              buffer: memory,
              sab: memory,
              kind: "shared-array-buffer",
            };
          },
        },
      });
      const worker = new Worker(
        new URL("./fixtures/knit-channel-thread-peer.ts", import.meta.url),
        {
          workerData: {
            buffer: memory!,
            metadata: owner.toMetadata(),
            mode: peerMode,
          },
          execArgv: ["--no-warnings", "--experimental-transform-types"],
        },
      );
      let readyResolve!: () => void;
      const ready = new Promise<void>((resolve) => {
        readyResolve = resolve;
      });
      let statsResolve!: (count: number) => void;
      const stats = new Promise<number>((resolve) => {
        statsResolve = resolve;
      });
      const events = worker as unknown as NodeEvents;
      events.on("message", (message: { type: string; woken?: number }) => {
        if (message.type === "ready") readyResolve();
        if (message.type === "stats") statsResolve(message.woken!);
      });
      const exited = new Promise<number>((resolve, reject) => {
        events.on("error", reject);
        events.on("exit", resolve);
      });
      try {
        await Promise.race([
          ready,
          exited.then((code) => {
            throw new Error(`worker exited early: ${code}`);
          }),
        ]);
        if (peerMode === "sync") {
          const reply = owner.next();
          await new Promise((resolve) => setTimeout(resolve, 1));
          const sent = owner.send(1, 123);
          assert.equal((await reply).value?.value, 123);
          await sent;
        } else {
          await new Promise((resolve) => setTimeout(resolve, 10));
          for (let i = 0; i < 20; i++) {
            owner.sendSync(1, i, { timeoutMs: 5000 });
            assert.equal(owner.nextSync({ timeoutMs: 5000 }).value?.value, i);
          }
          await stats;
        }
        await owner.shutdown();
        assert.equal(await exited, 0);
      } finally {
        await owner.shutdown();
        await worker.terminate();
      }
    },
  );
}

test("closed endpoints do not touch shared control words after their mapping is released", async () => {
  const owner = KnitChannel.create();
  await owner.shutdown();
  const originalOr = Atomics.or;
  Atomics.or = (() => {
    throw new Error("closed mapping touched");
  }) as typeof Atomics.or;
  try {
    assert.equal((await owner.next()).done, true);
    await assert.rejects(owner.send(1, 1), /closed/);
  } finally {
    Atomics.or = originalOr;
  }
});

test("FIFO survives repeated slot wraparound with mixed payloads and receive styles", async () => {
  const { owner, peer } = pair();
  try {
    for (let round = 0; round < 20; round++) {
      const values = Array.from({ length: 97 }, (_, index) => {
        const n = round * 97 + index;
        return index % 3 === 0
          ? `message-${n}-é`
          : index % 3 === 1
          ? { n }
          : new Uint8Array([n & 255, 42]);
      });
      const sends = values.map((value) => owner.send(7, value));
      const received = [];
      for (let index = 0; index < values.length; index++) {
        // nextSync can consume a decoded batch after an async receive. Fall
        // back to next() when the event loop must publish the queued remainder.
        const message = index % 32 === 1
          ? peer.nextSync({ timeoutMs: 1000 })
          : await peer.next();
        received.push(message.value?.value);
      }
      assert.deepEqual(received, values);
      await Promise.all(sends);
    }
  } finally {
    await owner.shutdown();
    await peer.shutdown();
  }
});

test("channel progresses while the libuv worker pool is occupied", {
  timeout: 10000,
}, async () => {
  const { spawn } = await import("node:child_process");
  const { fileURLToPath } = await import("node:url");
  const child = spawn(process.execPath, [
    "--no-warnings",
    "--experimental-transform-types",
    fileURLToPath(
      new URL("./fixtures/knit-channel-libuv-peer.ts", import.meta.url),
    ),
  ], {
    env: { ...process.env, UV_THREADPOOL_SIZE: "1" },
    stdio: ["ignore", "ignore", "pipe"],
  });
  let stderr = "";
  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (chunk) => {
    stderr += chunk;
  });
  try {
    const code = await new Promise<number | null>((resolve, reject) => {
      const events = child as unknown as NodeEvents;
      events.once("error", reject);
      events.once("exit", resolve);
    });
    assert.equal(code, 0, stderr);
  } finally {
    child.kill();
  }
});

test("shutdown resolves decoded sends and rejects queued sends", async () => {
  const { owner, peer } = pair();
  const settled: Promise<unknown>[] = [];
  try {
    // Keep rejection handlers installed before shutdown, including for queued
    // work beyond the codec's 32 slots.
    for (let index = 0; index < 65; index++) {
      settled.push(owner.send(0, index).then(() => "received", () => "closed"));
    }
    assert.equal((await peer.next()).value?.value, 0);
    await owner.shutdown();
    const results = await Promise.all(settled);
    assert.deepEqual(results.slice(0, 32), new Array(32).fill("received"));
    assert.deepEqual(results.slice(32), new Array(33).fill("closed"));
  } finally {
    await owner.shutdown();
    await peer.shutdown();
  }
});

test("encoding errors settle independently during a batch and shutdown", async () => {
  const { owner, peer } = pair();
  try {
    const bad = assert.rejects(
      owner.send(0, new Uint8Array(40000)),
      /payload|KNT_ERROR/i,
    );
    const sends = Array.from(
      { length: 70 },
      (_, index) => owner.send(0, index),
    );
    const received = await Promise.all(
      Array.from({ length: 70 }, () => peer.next()),
    );
    assert.deepEqual(
      received.map((message) => message.value?.value),
      Array.from({ length: 70 }, (_, index) => index),
    );
    await Promise.all([bad, ...sends]);
    const closingError = assert.rejects(
      owner.send(0, new Uint8Array(40000)),
      /payload|KNT_ERROR|closed/i,
    );
    await owner.shutdown();
    await closingError;
  } finally {
    await owner.shutdown();
    await peer.shutdown();
  }
});

test(
  "MessagePort notifications wake parked receives, acknowledgements, and shutdown",
  { timeout: 10000 },
  async () => {
    const { MessageChannel } = await import("node:worker_threads");
    const { port1, port2 } = new MessageChannel();
    let rings = 0;
    const owner = KnitChannel.create({
      dispatcher: { stallFreeLoops: 0 },
      notifyPeer: () => {
        rings++;
        port1.postMessage(null);
      },
    });
    const peer = KnitChannel.connect(owner.toMetadata(), {
      dispatcher: { stallFreeLoops: 0 },
      notifyPeer: () => {
        rings++;
        port2.postMessage(null);
      },
    });
    port1.on("message", () => owner.wake());
    port2.on("message", () => peer.wake());
    try {
      for (let round = 0; round < 4; round++) {
        const receives = Array.from({ length: 100 }, () => peer.next());
        await new Promise((resolve) => setTimeout(resolve, 15));
        const sends = Array.from(
          { length: 100 },
          (_, index) => owner.send(7, round * 100 + index),
        );
        assert.deepEqual(
          (await Promise.all(receives)).map((message) => message.value?.value),
          Array.from({ length: 100 }, (_, index) => round * 100 + index),
        );
        await Promise.all(sends);
      }
      assert.ok(
        rings > 0,
        "parked dispatcher did not use the notification source",
      );
      assert.ok(rings < 400, "notifications were not coalesced");
      const stopped = peer.shutdownOnSignal();
      const waiting = peer.next();
      await new Promise((resolve) => setTimeout(resolve, 15));
      await owner.shutdown();
      assert.equal((await waiting).done, true);
      await stopped;
    } finally {
      await owner.shutdown();
      await peer.shutdown();
      port1.close();
      port2.close();
    }
  },
);

test(
  "notification watchdog recovers a dropped ring",
  { timeout: 5000 },
  async () => {
    const owner = KnitChannel.create({
      notifyPeer: () => {},
      dispatcher: { stallFreeLoops: 0 },
    });
    const peer = KnitChannel.connect(owner.toMetadata(), {
      dispatcher: { stallFreeLoops: 0 },
    });
    // The watchdog is intentionally unref'd, just like the original runtime's.
    const keepAlive = setTimeout(() => {}, 4000);
    try {
      const received = peer.next();
      await new Promise((resolve) => setTimeout(resolve, 15));
      const sent = owner.send(7, "recover");
      assert.equal((await received).value?.value, "recover");
      await sent;
    } finally {
      clearTimeout(keepAlive);
      await owner.shutdown();
      await peer.shutdown();
    }
  },
);

test(
  "large dynamic payloads apply arena backpressure without rejecting valid sends",
  { timeout: 10000 },
  async () => {
    const { owner, peer } = pair();
    try {
      const values = Array.from(
        { length: 80 },
        (_, index) =>
          index % 2
            ? "é".repeat(15000) + `-${index}`
            : new Uint8Array(32000).fill(index),
      );
      const sent = Promise.all(values.map((value) => owner.send(7, value)));
      const received = await Promise.all(values.map(() => peer.next()));
      assert.deepEqual(received.map((message) => message.value?.value), values);
      await sent;
    } finally {
      await owner.shutdown();
      await peer.shutdown();
    }
  },
);
