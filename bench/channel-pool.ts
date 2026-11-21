// Single-process-worker echo comparison for bench/channel.ts.
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { createPool, isMain, task } from "../knitting.ts";
import {
  makeChannelObject,
  validateChannelObject,
} from "./util/channel-object.ts";

export const echo = task<unknown, unknown>({ f: (value) => value });
export const workerPid = task<number, number>({ f: () => process.pid });

if (isMain) {
  const samples = Number(process.env.KC_SAMPLES ?? 250);
  const warmup = Number(process.env.KC_WARMUP ?? 50);
  const valueKind = process.env.KC_VALUE ?? "bytes";
  const bytes = Number(
    process.env.KC_BYTES ?? (valueKind === "object" ? 128 : 8),
  );
  const batch = Number(process.env.KC_BATCH ?? 1);
  const batchStyle = process.env.KC_BATCH_STYLE ?? "messages";
  const workerRuntime = process.env.KC_POOL_RUNTIME ?? "process";
  if (workerRuntime !== "process" && workerRuntime !== "thread") {
    throw new Error("KC_POOL_RUNTIME must be process or thread");
  }
  const nativeDoorbell = process.env.KC_NATIVE_DOORBELL === "1";
  const peerAffinity = process.env.KC_PEER_CPU;
  if (batchStyle !== "messages" && batchStyle !== "packed") {
    throw new Error("KC_BATCH_STYLE must be messages or packed");
  }
  if (!["bytes", "number", "string", "object"].includes(valueKind)) {
    throw new Error("KC_VALUE must be bytes, number, string or object");
  }
  if (
    (valueKind === "number" || valueKind === "object") &&
    batchStyle === "packed"
  ) {
    throw new Error("numeric and object echoes cannot use packed batches");
  }
  if (
    ![samples, warmup, bytes, batch].every((n) =>
      Number.isSafeInteger(n) && n > 0
    ) || batch > 1000
  ) {
    throw new RangeError(
      "KC_SAMPLES, KC_WARMUP, KC_BYTES and KC_BATCH must be positive integers; KC_BATCH must be at most 1000",
    );
  }
  const wireBytes = batchStyle === "packed" ? bytes * batch : bytes;
  if (wireBytes > 32768) {
    throw new RangeError("packed payload exceeds 32768 bytes");
  }
  const frames = batchStyle === "packed" ? 1 : batch;
  const concurrency = Number(process.env.KC_CONCURRENCY ?? frames);
  if (concurrency !== 1 && concurrency !== frames) {
    throw new RangeError(
      "KC_CONCURRENCY must be 1 or the number of frames in a batch",
    );
  }
  if (peerAffinity !== undefined && !/^\d+$/.test(peerAffinity)) {
    throw new Error("KC_PEER_CPU must be a CPU number");
  }
  if (peerAffinity !== undefined && workerRuntime !== "process") {
    throw new Error("KC_PEER_CPU is only supported for process workers");
  }
  const payload = new Uint8Array(wireBytes).fill(42);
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
  let sequence = 0;
  const nextValue = () =>
    valueKind === "number"
      ? ++sequence
      : valueKind === "string"
      ? textPayload
      : valueKind === "object"
      ? objectPayload
      : payload;
  const validate = (value: unknown, expected: unknown) => {
    if (valueKind === "object") validateChannelObject(value, objectPayload);
    else if (typeof expected === "string") {
      if (value !== expected) throw new Error("invalid string pool echo");
    } else if (typeof expected === "number") {
      if (!Object.is(value, expected)) {
        throw new Error("invalid numeric pool echo");
      }
    } else if (
      !(value instanceof Uint8Array) || value.length !== wireBytes ||
      Buffer.compare(value, payload) !== 0
    ) throw new Error("invalid pool echo");
  };
  const pool = createPool({
    threads: 1,
    host: { slots: 32, doorbell: true, nativeDoorbell },
    payload: {
      mode: "fixed",
      payloadInitialBytes: 256 * 1024,
      payloadMaxByteLength: 256 * 1024,
    },
    worker: { runtime: workerRuntime, processRuntime: "node" },
  })({ echo, workerPid });
  const roundTrip = async () => {
    if (concurrency === 1) {
      for (let i = 0; i < frames; i++) {
        const expected = nextValue();
        validate(await pool.call.echo(expected), expected);
      }
    } else {
      const expected = Array.from({ length: frames }, nextValue);
      const values = await Promise.all(
        expected.map((value) => pool.call.echo(value)),
      );
      for (let i = 0; i < values.length; i++) {
        validate(values[i]!, expected[i]!);
      }
    }
  };
  // Match the per-sample watchdog race in bench/channel.ts.
  const never = new Promise<never>(() => {});
  let timer: ReturnType<typeof setTimeout> | undefined;
  const watchdog = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error("benchmark timed out")), 120_000);
  });
  const guardedRoundTrip = () => Promise.race([roundTrip(), never, watchdog]);
  try {
    const pid = await pool.call.workerPid(0);
    if (peerAffinity !== undefined) {
      const result = spawnSync("taskset", ["-pc", peerAffinity, String(pid)], {
        encoding: "utf8",
      });
      if (result.status !== 0) {
        throw new Error(`failed to pin worker: ${result.stderr}`);
      }
      const status = readFileSync(`/proc/${pid}/status`, "utf8");
      const actual = /^Cpus_allowed_list:\s*(.*)$/m.exec(status)?.[1]?.trim();
      if (actual !== peerAffinity) {
        throw new Error(
          `worker affinity is ${actual}, expected ${peerAffinity}`,
        );
      }
    }
    const peerCpu = () => {
      if (workerRuntime !== "process") return undefined;
      try {
        return Number(
          readFileSync(`/proc/${pid}/schedstat`, "utf8").split(" ")[0],
        );
      } catch {
        return undefined;
      }
    };
    for (let i = 0; i < warmup; i++) await guardedRoundTrip();
    const peerCpuStart = peerCpu();
    const cpu = process.cpuUsage();
    const start = performance.now();
    const timings: number[] = [];
    for (let i = 0; i < samples; i++) {
      const t = performance.now();
      await guardedRoundTrip();
      timings.push(performance.now() - t);
    }
    const elapsed = performance.now() - start;
    const usage = process.cpuUsage(cpu);
    const peerCpuEnd = peerCpu();
    timings.sort((a, b) => a - b);
    const percentile = (p: number) =>
      timings[Math.max(0, Math.ceil(p * timings.length) - 1)]!;
    console.log(JSON.stringify({
      variant: process.env.KC_VARIANT,
      transport: `pool-${workerRuntime}`,
      runtime: "node",
      runtime_version: process.versions.node,
      topology: `one ${workerRuntime} worker`,
      slots_per_direction: 32,
      payload_arena_bytes_per_direction: 256 * 1024,
      native_doorbell_requested: nativeDoorbell,
      host_cpu_scope: workerRuntime === "thread"
        ? "whole process, including worker thread"
        : "host process",
      peer_cpu_affinity: peerAffinity,
      value_kind: valueKind,
      byte_validation: valueKind === "bytes" ? "Buffer.compare" : undefined,
      text_kind: valueKind === "string" ? textKind : undefined,
      max_in_flight: concurrency,
      batch_size: batch,
      batch_style: batchStyle,
      wire_payload_bytes: valueKind === "number" ? undefined : wireBytes,
      payload_bytes: valueKind === "number" ? undefined : bytes,
      warmup,
      samples,
      elapsed_ms: elapsed,
      round_trips_per_sec: samples * frames * 1000 / elapsed,
      logical_items_per_sec: samples * batch * 1000 / elapsed,
      latency_scope: "batch",
      p50_ms: percentile(0.5),
      p95_ms: percentile(0.95),
      p99_ms: percentile(0.99),
      max_ms: timings[timings.length - 1],
      host_cpu_ms: (usage.user + usage.system) / 1000,
      peer_cpu_ms: peerCpuStart !== undefined && peerCpuEnd !== undefined
        ? (peerCpuEnd - peerCpuStart) / 1_000_000
        : undefined,
    }));
  } finally {
    clearTimeout(timer);
    await pool.shutdown();
  }
}
