// Same-process diagnostic: both endpoints receive the exact same SAB object.
import { KnitChannel } from "../src/channel/knit-channel.ts";
const waitStrategy = process.env.KC_WAIT === "poll" ? "poll" : "atomics";
const samples = Number(process.env.KC_SAMPLES ?? 3000);
const warmup = Number(process.env.KC_WARMUP ?? 300);
if (![samples, warmup].every((n) => Number.isSafeInteger(n) && n > 0)) {
  throw new RangeError("samples and warmup must be positive integers");
}
let memory: SharedArrayBuffer;
const owner = KnitChannel.create({
  waitStrategy,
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
  waitStrategy,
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
const payload = new Uint8Array(8).fill(42);
const echo = (async () => {
  for await (const message of peer) await peer.send(message.id, message.value);
})();
const roundTrip = async () => {
  const sent = owner.send(1, payload);
  const result = await owner.next();
  await sent;
  if (
    result.done || !(result.value.value instanceof Uint8Array) ||
    result.value.value.length !== 8 ||
    result.value.value.some((v: number) => v !== 42)
  ) throw new Error("invalid echo");
};
try {
  for (let i = 0; i < warmup; i++) await roundTrip();
  const start = performance.now();
  const timings: number[] = [];
  for (let i = 0; i < samples; i++) {
    const t = performance.now();
    await roundTrip();
    timings.push(performance.now() - t);
  }
  const elapsed = performance.now() - start;
  timings.sort((a, b) => a - b);
  console.log(JSON.stringify({
    topology: "same process and same SAB object",
    wait_strategy: waitStrategy,
    samples,
    warmup,
    p50_ms: timings[Math.ceil(samples * .5) - 1],
    p99_ms: timings[Math.ceil(samples * .99) - 1],
    round_trips_per_sec: samples * 1000 / elapsed,
  }));
} finally {
  await owner.shutdown();
  await peer.shutdown();
  await echo;
}
