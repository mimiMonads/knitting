import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const name = process.argv[2];
const futexAddonPath = process.argv[3] ??
  "../../../build/Release/knitting_shm.node";
if (name === undefined) {
  console.error("missing semaphore name");
  process.exit(2);
}
const futex = require(futexAddonPath) as {
  openWakeSemaphore: (name: string) => number;
  waitWakeSemaphoreU32: (
    id: number,
    buffer: ArrayBuffer | SharedArrayBuffer,
    byteOffset: number,
    expected: number,
    timeoutMs?: number,
  ) => "woken" | "changed" | "interrupted" | "timed-out";
  closeWakeSemaphore: (id: number) => boolean;
};

const id = futex.openWakeSemaphore(name);
const word = new SharedArrayBuffer(4);
console.log("ready");

const startedAt = performance.now();
const waitResult = futex.waitWakeSemaphoreU32(id, word, 0, 0, 10_000);
const waitedMs = performance.now() - startedAt;
futex.closeWakeSemaphore(id);

console.log(JSON.stringify({ waitResult, waitedMs }));
process.exit(waitResult === "woken" ? 0 : 3);
