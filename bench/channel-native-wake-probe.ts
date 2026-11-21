// Node/Linux diagnostic: shared futex wait/wake across independent mappings.
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { loadNodeFutexAddon } from "../src/connections/node.ts";
import { ProcessSharedBuffer, getDefaultProcessSharedBufferPrimitives } from "../src/connections/process-shared-buffer.ts";

const futex = loadNodeFutexAddon();
if (process.argv[2] === "child") {
  const buffer = ProcessSharedBuffer.fromMetadata(process.argv[3]!);
  const word = new Int32Array(buffer.getSharedArrayBuffer(), 0, 1);
  // IPC sends are flushed before the synchronous wait begins.
  process.send!("ready", () => {
    const result = futex.waitU32(word.buffer, word.byteOffset, 0, 1000);
    process.send!({ result }, () => process.exit(0));
  });
} else {
  const name = `knitfutex_${process.pid}_${Date.now()}`;
  const buffer = ProcessSharedBuffer.create({ mode: "create", name, size: 4096 });
  const word = new Int32Array(buffer.getSharedArrayBuffer(), 0, 1);
  const child = spawn(process.execPath, [
    "--no-warnings", "--experimental-transform-types", fileURLToPath(import.meta.url),
    "child", JSON.stringify(buffer.toMetadata()),
  ], { stdio: ["ignore", "ignore", "inherit", "ipc"] });
  try {
    await new Promise<void>((resolve, reject) => {
      child.once("message", () => resolve());
      child.once("error", reject);
      child.once("exit", () => reject(new Error("child exited before ready")));
    });
    const result = new Promise<unknown>((resolve) => child.once("message", resolve));
    // Allow the child to enter the kernel wait before publishing the change.
    await new Promise((resolve) => setTimeout(resolve, 25));
    Atomics.store(word, 0, 1);
    const started = performance.now();
    const woken = futex.wakeU32(word.buffer, word.byteOffset, 1);
    const response = await result;
    console.log(JSON.stringify({ woken, response, wake_to_ipc_ms: performance.now() - started }));
  } finally {
    child.kill();
    getDefaultProcessSharedBufferPrimitives().unlinkSharedMemory?.(name);
  }
}
