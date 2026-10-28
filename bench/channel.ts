// Cross-process echo benchmark for KnitChannel and loopback TCP.
import { spawn } from "node:child_process";
import { readFileSync, unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer, type Socket } from "node:net";
import { fileURLToPath } from "node:url";
import { KnitChannel } from "../src/channel/knit-channel.ts";
import { getDefaultProcessSharedBufferPrimitives } from "../src/connections/process-shared-buffer.ts";

const mode = process.env.KC_TRANSPORT ?? "channel";
const waitStrategy = process.env.KC_WAIT ?? "atomics";
const sync = process.env.KC_SYNC === "1";
if (waitStrategy !== "poll" && waitStrategy !== "atomics") {
  throw new Error("KC_WAIT must be poll or atomics");
}
if (sync && mode !== "channel") {
  throw new Error("KC_SYNC=1 requires channel transport");
}
if (mode !== "channel" && mode !== "tcp" && mode !== "unix") {
  throw new Error("KC_TRANSPORT must be channel, tcp or unix");
}
if (mode === "unix" && process.platform === "win32") {
  throw new Error("unix sockets require a Unix platform");
}
const integer = (name: string, fallback: number, max: number) => {
  const n = Number(process.env[name] ?? fallback);
  if (!Number.isInteger(n) || n < 1 || n > max) {
    throw new Error(`${name} must be between 1 and ${max}`);
  }
  return n;
};
const samples = integer("KC_SAMPLES", 100, 100000);
const warmup = integer("KC_WARMUP", 20, 100000);
const bytes = integer("KC_BYTES", 8, 32768);
const valueKind = process.env.KC_VALUE ?? "bytes";
if (valueKind !== "bytes" && valueKind !== "number") {
  throw new Error("KC_VALUE must be bytes or number");
}
if (valueKind === "number" && mode !== "channel") {
  throw new Error("number payloads require channel transport");
}
const batch = integer("KC_BATCH", 1, 1000);
const batchStyle = process.env.KC_BATCH_STYLE ?? "messages";
if (batchStyle !== "messages" && batchStyle !== "packed") {
  throw new Error("KC_BATCH_STYLE must be messages or packed");
}
if (valueKind === "number" && batchStyle !== "messages") {
  throw new Error("number payloads require messages batch style");
}
const wireBytes = batchStyle === "packed" ? bytes * batch : bytes;
if (wireBytes > 32768) {
  throw new RangeError("packed payload exceeds 32768 bytes");
}
const frames = batchStyle === "packed" ? 1 : batch;
const streamInFlight = Math.min(frames, integer("KC_INFLIGHT", frames, 1000));
const payload = new Uint8Array(wireBytes).fill(42);
let sequence = 0;
const nextNumber = () => ++sequence;
const validateNumber = (result: IteratorResult<any>, expected: number) => {
  if (
    result.done || result.value.id !== 1 ||
    !Object.is(result.value.value, expected)
  ) throw new Error(`invalid numeric echo: expected ${expected}`);
};
const fixture = fileURLToPath(
  new URL("./fixtures/channel-peer.ts", import.meta.url),
);
const isDeno = "Deno" in globalThis;
const isBun = !!process.versions.bun;
const args = isDeno
  ? ["run", "-A", "--no-check", fixture]
  : isBun
  ? ["run", fixture]
  : ["--no-warnings", "--experimental-transform-types", fixture];
let channel: KnitChannel | undefined;
let server: ReturnType<typeof createServer> | undefined;
let socket: Socket | undefined;
let name: string | undefined;
let unixPath: string | undefined;
let childArgument: string;
let connected: Promise<Socket> | undefined;
if (mode === "channel") {
  name = `kbench_${Date.now().toString(36)}_${
    Math.random().toString(36).slice(2, 6)
  }`;
  channel = KnitChannel.create({
    memory: { mode: "create", name },
    waitStrategy,
  });
  childArgument = JSON.stringify(channel.toMetadata());
} else {
  server = createServer();
  connected = new Promise((resolve) => server!.once("connection", resolve));
  unixPath = mode === "unix"
    ? join(
      tmpdir(),
      `knitbench-${process.pid}-${
        Math.random().toString(36).slice(2, 10)
      }.sock`,
    )
    : undefined;
  await new Promise<void>((resolve, reject) => {
    server!.once("error", reject);
    if (unixPath) server!.listen(unixPath, resolve);
    else server!.listen(0, "127.0.0.1", resolve);
  });
  if (unixPath) childArgument = unixPath;
  else {
    const address = server.address();
    if (!address || typeof address === "string") {
      throw new Error("could not listen on loopback");
    }
    childArgument = String(address.port);
  }
}
const peerCpuAffinity = process.env.KC_PEER_CPU;
if (
  peerCpuAffinity !== undefined &&
  (!/^\d+$/.test(peerCpuAffinity) || process.platform !== "linux")
) throw new Error("KC_PEER_CPU must be a Linux CPU number");
const peerCommand = peerCpuAffinity === undefined
  ? process.execPath
  : "taskset";
const peerArgs = peerCpuAffinity === undefined
  ? []
  : ["-c", peerCpuAffinity, process.execPath];
const child = spawn(peerCommand, [
  ...peerArgs,
  ...args,
  sync ? "sync-channel" : mode,
  childArgument,
], {
  stdio: ["ignore", "pipe", "pipe"],
});
let stderr = "";
child.stderr.setEncoding("utf8");
child.stderr.on("data", (data) => stderr += data);
const exited = new Promise<number | null>((resolve, reject) => {
  child.once("error", reject);
  child.once("exit", resolve);
});
const ready = new Promise<void>((resolve) => {
  let output = "";
  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (chunk) => {
    output += chunk;
    if (output.includes("READY\n")) resolve();
  });
});
let watchdogTimer: ReturnType<typeof setTimeout>;
const watchdog = new Promise<never>((_resolve, reject) => {
  watchdogTimer = setTimeout(
    () => reject(new Error("benchmark timed out waiting for the peer")),
    Math.max(30000, (samples + warmup) * batch * 20),
  );
});
let completed = false;
const exitedEarly = exited.then((code): never => {
  throw new Error(`peer exited early (${code}): ${stderr}`);
});
try {
  await Promise.race([ready, exitedEarly, watchdog]);
  if (connected) {
    socket = await connected;
    if (mode === "tcp") socket.setNoDelay(true);
  }
  const roundTrip = sync
    ? () => {
      for (let i = 0; i < frames; i++) {
        const value = valueKind === "number" ? nextNumber() : payload;
        channel!.sendSync(1, value, { timeoutMs: 10000 });
        const result = channel!.nextSync({ timeoutMs: 10000 });
        if (typeof value === "number") validateNumber(result, value);
        else if (
          result.done || !(result.value.value instanceof Uint8Array) ||
          result.value.value.length !== wireBytes ||
          result.value.value.some((byte: number) => byte !== 42)
        ) throw new Error("invalid synchronous channel echo");
      }
    }
    : mode === "channel"
    ? async () => {
      const values = Array.from({ length: frames }, () =>
        valueKind === "number" ? nextNumber() : payload);
      const sends = values.map((value) =>
        channel!.send(1, value)
      );
      const receives = Array.from({ length: frames }, () => channel!.next());
      const [results] = await Promise.all([
        Promise.all(receives),
        Promise.all(sends),
      ]);
      for (let i = 0; i < results.length; i++) {
        const result = results[i]!;
        const value = values[i]!;
        if (typeof value === "number") validateNumber(result, value);
        else if (
          result.done || !(result.value.value instanceof Uint8Array) ||
          result.value.value.length !== wireBytes ||
          result.value.value.some((byte: number) => byte !== 42)
        ) throw new Error("invalid channel echo");
      }
    }
    : async () => {
      await new Promise<void>((resolve, reject) => {
        let received = 0;
        let issued = 0;
        const cleanup = () => {
          socket!.off("data", onData);
          socket!.off("error", onError);
          socket!.off("close", onClose);
        };
        const onError = (error: Error) => {
          cleanup();
          reject(error);
        };
        const onClose = () => {
          cleanup();
          reject(new Error("socket closed during echo"));
        };
        const pump = () => {
          try {
            const completeFrames = Math.floor(received / wireBytes);
            while (
              issued < frames && issued - completeFrames < streamInFlight
            ) {
              socket!.write(payload);
              issued++;
            }
          } catch (error) {
            cleanup();
            reject(error);
          }
        };
        const onData = (chunk: Uint8Array) => {
          for (const byte of chunk) {
            if (byte !== 42) {
              cleanup();
              reject(new Error("invalid socket echo"));
              return;
            }
          }
          received += chunk.length;
          if (received === frames * wireBytes) {
            cleanup();
            resolve();
          } else if (received > issued * wireBytes) {
            cleanup();
            reject(new Error("unexpected socket echo length"));
          } else pump();
        };
        socket!.on("data", onData);
        socket!.once("error", onError);
        socket!.once("close", onClose);
        pump();
      });
    };
  for (let i = 0; i < warmup; i++) {
    await Promise.race([roundTrip(), exitedEarly, watchdog]);
  }
  const peerCpu = (): number | undefined => {
    if (process.platform !== "linux" || !child.pid) return undefined;
    try {
      return Number(
        readFileSync(`/proc/${child.pid}/schedstat`, "utf8").split(" ")[0],
      );
    } catch {
      return undefined;
    }
  };
  const peerCpuStart = peerCpu();
  const cpu = process.cpuUsage();
  const start = performance.now();
  const timings: number[] = [];
  for (let i = 0; i < samples; i++) {
    const t = performance.now();
    await Promise.race([roundTrip(), exitedEarly, watchdog]);
    timings.push(performance.now() - t);
  }
  const elapsed = performance.now() - start;
  const usage = process.cpuUsage(cpu);
  const peerCpuEnd = peerCpu();
  timings.sort((a, b) => a - b);
  const percentile = (p: number) =>
    timings[Math.max(0, Math.ceil(p * timings.length) - 1)]!;
  completed = true;
  console.log(JSON.stringify({
    transport: mode,
    variant: process.env.KC_VARIANT,
    sync,
    value_kind: valueKind,
    peer_cpu_affinity: peerCpuAffinity,
    wait_strategy: mode === "channel" ? waitStrategy : undefined,
    runtime: isDeno ? "deno" : isBun ? "bun" : "node",
    runtime_version: isDeno
      ? (globalThis as any).Deno.version.deno
      : isBun
      ? process.versions.bun
      : process.versions.node,
    topology: sync
      ? "two processes; sequential synchronous echoes in batches"
      : "two processes; concurrent echoes in batches",
    batch_size: batch,
    max_in_flight: mode === "channel" ? (sync ? 1 : frames) : streamInFlight,
    batch_style: batchStyle,
    wire_payload_bytes: wireBytes,
    payload_bytes: bytes,
    warmup,
    samples,
    elapsed_ms: elapsed,
    round_trips_per_sec: samples * frames * 1000 / elapsed,
    logical_items_per_sec: samples * batch * 1000 / elapsed,
    latency_scope: "batch",
    p50_ms: percentile(0.50),
    p95_ms: percentile(0.95),
    p99_ms: percentile(0.99),
    max_ms: timings[timings.length - 1],
    host_cpu_ms: (usage.user + usage.system) / 1000,
    peer_cpu_ms: peerCpuStart !== undefined && peerCpuEnd !== undefined
      ? (peerCpuEnd - peerCpuStart) / 1e6
      : undefined,
  }));
} finally {
  clearTimeout(watchdogTimer!);
  if (channel) await channel.shutdown();
  socket?.destroy();
  server?.close();
  if (unixPath) {
    try {
      unlinkSync(unixPath);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  }
  if (!completed) child.kill();
  let cleanupTimer: ReturnType<typeof setTimeout> | undefined;
  const code = await Promise.race([
    exited,
    new Promise<undefined>((resolve) => {
      cleanupTimer = setTimeout(() => resolve(undefined), 2000);
    }),
  ]);
  if (cleanupTimer !== undefined) clearTimeout(cleanupTimer);
  if (code === undefined) child.kill();
  if (name) {
    getDefaultProcessSharedBufferPrimitives().unlinkSharedMemory?.(name);
  }
  if (completed && code !== 0) {
    throw new Error(`peer did not exit cleanly (${code}): ${stderr}`);
  }
}
