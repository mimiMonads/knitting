// Demonstrate that a Bun worker can block in a futex without blocking the main loop.
import { dlopen, FFIType, ptr } from "bun:ffi";
import {
  getDefaultProcessSharedBufferPrimitives,
  ProcessSharedBuffer,
} from "../src/connections/process-shared-buffer.ts";

const syscallNumber = process.arch === "x64" ? 202 : process.arch === "arm64" ? 98 : 0;
if (process.platform !== "linux" || !syscallNumber) {
  throw new Error("This probe requires Bun on Linux x64 or arm64");
}
const name = `bunworker_${process.pid}_${Date.now()}`;
const buffer = ProcessSharedBuffer.create({ mode: "create", name, size: 4096 });
const word = new Int32Array(buffer.getBuffer(), 0, 1);
const libc = dlopen("libc.so.6", {
  syscall: {
    args: [FFIType.i64, FFIType.ptr, FFIType.i32, FFIType.i32, FFIType.ptr, FFIType.ptr, FFIType.i32],
    returns: FFIType.i64,
  },
});
const worker = new Worker(new URL("./fixtures/bun-futex-wait-worker.ts", import.meta.url));
try {
  const ready = new Promise<void>((resolve, reject) => {
    worker.onerror = reject;
    worker.onmessage = (event) => {
      if (event.data === "ready") resolve();
    };
  });
  worker.postMessage(buffer.toMetadata());
  await ready;
  const result = new Promise<unknown>((resolve, reject) => {
    worker.onerror = reject;
    worker.onmessage = (event) => resolve(event.data);
  });
  // The worker posts readiness immediately before entering the kernel wait.
  await new Promise((resolve) => setTimeout(resolve, 25));
  Atomics.store(word, 0, 1);
  const woken = libc.symbols.syscall(syscallNumber, ptr(word), 1, 1, null, null, 0);
  console.log(JSON.stringify({ timerRan: true, woken: Number(woken), result: await result }));
} finally {
  worker.terminate();
  libc.close();
  getDefaultProcessSharedBufferPrimitives().unlinkSharedMemory?.(name);
}
