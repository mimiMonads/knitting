// Linux/Bun diagnostic: wake a futex across two independently mapped processes.
import { spawn } from "node:child_process";
import { writeSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dlopen, FFIType, ptr } from "bun:ffi";
import {
  getDefaultProcessSharedBufferPrimitives,
  ProcessSharedBuffer,
} from "../src/connections/process-shared-buffer.ts";

const syscallNumber = process.arch === "x64" ? 202 : process.arch === "arm64" ? 98 : 0;
if (process.platform !== "linux" || !syscallNumber) {
  throw new Error("This probe requires Bun on Linux x64 or arm64");
}
const libc = dlopen("libc.so.6", {
  syscall: {
    args: [FFIType.i64, FFIType.ptr, FFIType.i32, FFIType.i32, FFIType.ptr, FFIType.ptr, FFIType.i32],
    returns: FFIType.i64,
  },
});
if (process.argv[2] === "child") {
  const buffer = ProcessSharedBuffer.fromMetadata(process.argv[3]!);
  const word = new Int32Array(buffer.getBuffer(), 0, 1);
  writeSync(1, "READY\n");
  const result = libc.symbols.syscall(syscallNumber, ptr(word), 0, 0, null, null, 0);
  writeSync(1, JSON.stringify({ result: Number(result), value: Atomics.load(word, 0) }) + "\n");
} else {
  const name = `bunfutex_${process.pid}_${Date.now()}`;
  const buffer = ProcessSharedBuffer.create({ mode: "create", name, size: 4096 });
  const word = new Int32Array(buffer.getBuffer(), 0, 1);
  const child = spawn(process.execPath, [fileURLToPath(import.meta.url), "child", JSON.stringify(buffer.toMetadata())], {
    stdio: ["ignore", "pipe", "inherit"],
  });
  let output = "";
  const exited = new Promise<number | null>((resolve, reject) => {
    child.once("error", reject);
    child.once("exit", resolve);
  });
  const ready = new Promise<void>((resolve) => {
    child.stdout.on("data", (chunk) => {
      output += chunk;
      if (output.includes("READY\n")) resolve();
    });
  });
  try {
    await Promise.race([ready, exited.then((code) => { throw new Error(`peer exited before readiness: ${code}`); })]);
    // The readiness message precedes the syscall; allow the child to enter it.
    await new Promise((resolve) => setTimeout(resolve, 25));
    Atomics.store(word, 0, 1);
    const started = performance.now();
    const woken = libc.symbols.syscall(syscallNumber, ptr(word), 1, 1, null, null, 0);
    const exit = await exited;
    console.log(JSON.stringify({
      runtime: "bun",
      bufferKind: buffer.getBuffer().constructor.name,
      woken: Number(woken),
      childOutput: output.trim(),
      wakeToExitMs: performance.now() - started,
      exit,
    }));
  } finally {
    child.kill();
    getDefaultProcessSharedBufferPrimitives().unlinkSharedMemory?.(name);
    libc.close();
  }
}
