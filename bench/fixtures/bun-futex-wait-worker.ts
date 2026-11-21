import { dlopen, FFIType, ptr } from "bun:ffi";
import { ProcessSharedBuffer } from "../../src/connections/process-shared-buffer.ts";

const libc = dlopen("libc.so.6", {
  syscall: {
    args: [FFIType.i64, FFIType.ptr, FFIType.i32, FFIType.i32, FFIType.ptr, FFIType.ptr, FFIType.i32],
    returns: FFIType.i64,
  },
});
onmessage = (event) => {
  const word = new Int32Array(ProcessSharedBuffer.fromMetadata(event.data).getBuffer(), 0, 1);
  postMessage("ready");
  const result = libc.symbols.syscall(process.arch === "x64" ? 202 : 98, ptr(word), 0, 0, null, null, 0);
  postMessage({ result: Number(result), value: Atomics.load(word, 0) });
};
