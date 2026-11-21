// Node.js ws echo comparison: same machine, separate processes, binary frames.
import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import {
  makeChannelObject,
  validateChannelObject,
} from "./util/channel-object.ts";

const require = createRequire(import.meta.url);
let wsModule: any;
let wsVersion: string;
try {
  wsModule = require("ws");
  wsVersion = require("ws/package.json").version;
} catch (error) {
  throw new Error(
    "WebSocket benchmark requires the Node.js ws package (see bench/README.md)",
    { cause: error },
  );
}
const positive = (name: string, fallback: number, max: number): number => {
  const value = Number(process.env[name] ?? fallback);
  if (!Number.isSafeInteger(value) || value < 1 || value > max) {
    throw new RangeError(`${name} must be between 1 and ${max}`);
  }
  return value;
};
const samples = positive("KC_SAMPLES", 100, 100000);
const warmup = positive("KC_WARMUP", 20, 100000);
const valueKind = process.env.KC_VALUE ?? "bytes";
const bytes = positive("KC_BYTES", valueKind === "object" ? 128 : 8, 32768);
const batch = positive("KC_BATCH", 1, 1000);
const style = process.env.KC_BATCH_STYLE ?? "messages";
if (style !== "messages" && style !== "packed") {
  throw new Error("KC_BATCH_STYLE must be messages or packed");
}
if (valueKind === "object" && style !== "messages") {
  throw new Error("object payloads require messages batch style");
}
const wireBytes = style === "packed" ? bytes * batch : bytes;
if (wireBytes > 32768) {
  throw new RangeError("packed payload exceeds 32768 bytes");
}
const frames = style === "packed" ? 1 : batch;
const inFlight = Math.min(frames, positive("KC_INFLIGHT", frames, 1000));
const payload = new Uint8Array(wireBytes).fill(42);
if (valueKind !== "bytes" && valueKind !== "string" && valueKind !== "object") {
  throw new Error("KC_VALUE must be bytes, string or object");
}
const textKind = process.env.KC_TEXT ?? "ascii";
if (textKind !== "ascii" && textKind !== "unicode") {
  throw new Error("KC_TEXT must be ascii or unicode");
}
if (valueKind === "string" && textKind === "unicode" && wireBytes % 2 !== 0) {
  throw new Error("unicode strings require an even byte count");
}
const textPayload = textKind === "unicode"
  ? "é".repeat(wireBytes / 2)
  : "a".repeat(wireBytes);
const objectPayload = valueKind === "object"
  ? makeChannelObject(wireBytes)
  : undefined;
const server = new wsModule.WebSocketServer({
  host: "127.0.0.1",
  port: 0,
  perMessageDeflate: false,
});
const connection = new Promise<any>((resolve, reject) => {
  server.once("connection", resolve);
  server.once("error", reject);
});
await new Promise<void>((resolve, reject) => {
  server.once("listening", resolve);
  server.once("error", reject);
});
const address = server.address();
if (!address || typeof address === "string") {
  throw new Error("could not bind WebSocket server");
}
const fixture = fileURLToPath(
  new URL("./fixtures/websocket-peer.ts", import.meta.url),
);
const child = spawn(process.execPath, [
  "--no-warnings",
  "--experimental-transform-types",
  fixture,
  String(address.port),
], { stdio: ["ignore", "pipe", "pipe"] });
let stdout = "";
let stderr = "";
child.stdout.setEncoding("utf8");
child.stderr.setEncoding("utf8");
child.stderr.on("data", (chunk) => stderr += chunk);
const ready = new Promise<void>((resolve) =>
  child.stdout.on("data", (chunk) => {
    stdout += chunk;
    if (stdout.includes("READY\n")) resolve();
  })
);
const exited = new Promise<number | null>((resolve, reject) => {
  child.once("error", reject);
  child.once("exit", resolve);
});
const exitedEarly = exited.then((code): never => {
  throw new Error(`WebSocket peer exited early (${code}): ${stderr}`);
});
let watchdogTimer: ReturnType<typeof setTimeout>;
const watchdog = new Promise<never>((_resolve, reject) => {
  watchdogTimer = setTimeout(
    () => reject(new Error("WebSocket benchmark timed out")),
    30000,
  );
});
let socket: any;
let completed = false;
try {
  await Promise.race([ready, exitedEarly, watchdog]);
  socket = await Promise.race([connection, exitedEarly, watchdog]);
  socket._socket?.setNoDelay(true);
  const roundTrip = () =>
    new Promise<void>((resolve, reject) => {
      let received = 0;
      let issued = 0;
      const cleanup = () => {
        socket.off("message", onMessage);
        socket.off("error", onError);
        socket.off("close", onClose);
      };
      const onError = (error: Error) => {
        cleanup();
        reject(error);
      };
      const onClose = () => {
        cleanup();
        reject(new Error("WebSocket closed during echo"));
      };
      const pump = () => {
        try {
          while (issued < frames && issued - received < inFlight) {
            socket.send(
              valueKind === "object"
                ? JSON.stringify(objectPayload)
                : valueKind === "string"
                ? textPayload
                : payload,
              { binary: valueKind === "bytes" },
            );
            issued++;
          }
        } catch (error) {
          cleanup();
          reject(error);
        }
      };
      const onMessage = (data: Uint8Array, binary: boolean) => {
        if (valueKind === "object") {
          try {
            if (binary) throw new Error("invalid object frame type");
            validateChannelObject(
              JSON.parse(
                Buffer.from(data.buffer, data.byteOffset, data.byteLength)
                  .toString("utf8"),
              ),
              objectPayload,
            );
          } catch (error) {
            cleanup();
            reject(error);
            return;
          }
        } else if (
          valueKind === "string"
            ? binary ||
              Buffer.from(data.buffer, data.byteOffset, data.byteLength)
                  .toString("utf8") !== textPayload
            : (
              !binary || !(data instanceof Uint8Array) ||
              data.length !== wireBytes || Buffer.compare(data, payload) !== 0
            )
        ) {
          cleanup();
          reject(new Error("invalid WebSocket echo"));
          return;
        }
        received++;
        if (received === frames) {
          cleanup();
          resolve();
        } else pump();
      };
      socket.on("message", onMessage);
      socket.once("error", onError);
      socket.once("close", onClose);
      pump();
    });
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
  const peerStart = peerCpu();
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
  const peerEnd = peerCpu();
  timings.sort((a, b) => a - b);
  const percentile = (p: number) =>
    timings[Math.max(0, Math.ceil(p * samples) - 1)]!;
  completed = true;
  console.log(JSON.stringify({
    transport: "websocket",
    library: "ws",
    library_version: wsVersion,
    runtime: "node",
    runtime_version: process.versions.node,
    topology: "two processes; WebSocket server host and client echo peer",
    compression: false,
    value_kind: valueKind,
    byte_validation: valueKind === "bytes" ? "Buffer.compare" : undefined,
    object_encoding: valueKind === "object"
      ? "JSON.stringify/parse on each endpoint; decoded and re-encoded by echo peer"
      : undefined,
    text_kind: valueKind === "string" ? textKind : undefined,
    batch_size: batch,
    batch_style: style,
    max_in_flight: inFlight,
    wire_payload_bytes: wireBytes,
    payload_bytes: bytes,
    warmup,
    samples,
    elapsed_ms: elapsed,
    round_trips_per_sec: samples * frames * 1000 / elapsed,
    logical_items_per_sec: samples * batch * 1000 / elapsed,
    latency_scope: "batch",
    p50_ms: percentile(.5),
    p95_ms: percentile(.95),
    p99_ms: percentile(.99),
    max_ms: timings[timings.length - 1],
    host_cpu_ms: (usage.user + usage.system) / 1000,
    peer_cpu_ms: peerStart !== undefined && peerEnd !== undefined
      ? (peerEnd - peerStart) / 1e6
      : undefined,
  }));
} finally {
  clearTimeout(watchdogTimer!);
  socket?.terminate();
  server.close();
  if (!completed) child.kill();
  let cleanupTimer: ReturnType<typeof setTimeout> | undefined;
  const code = await Promise.race([
    exited,
    new Promise<undefined>((resolve) => {
      cleanupTimer = setTimeout(() => resolve(undefined), 2000);
    }),
  ]);
  if (cleanupTimer) clearTimeout(cleanupTimer);
  if (code === undefined) child.kill();
  if (completed && code !== 0) {
    throw new Error(`WebSocket peer did not exit cleanly (${code}): ${stderr}`);
  }
}
