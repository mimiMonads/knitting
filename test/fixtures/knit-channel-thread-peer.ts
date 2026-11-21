import { parentPort, workerData } from "node:worker_threads";
import { KnitChannel } from "../../src/channel/knit-channel.ts";

if (!parentPort) throw new Error("expected worker thread");
const port = parentPort;
const memory = workerData.buffer as SharedArrayBuffer;
const channel = KnitChannel.connect(workerData.metadata, {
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
port.postMessage({ type: "ready" });
try {
  if (workerData.mode === "sync") {
    while (true) {
      const message = channel.nextSync({ timeoutMs: 5000 });
      if (message.done) break;
      channel.sendSync(message.value.id, message.value.value, {
        timeoutMs: 5000,
      });
    }
  } else {
    let count = 0;
    for await (const message of channel) {
      await channel.send(message.id, message.value);
      if (++count === 20) port.postMessage({ type: "stats" });
    }
  }
} finally {
  await channel.shutdown();
  port.close();
}
