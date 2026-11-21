import { createRequire } from "node:module";
const require = createRequire(import.meta.url);
const WebSocket = require("ws");
const socket = new WebSocket(`ws://127.0.0.1:${process.argv[2]}`, {
  perMessageDeflate: false,
});
socket.on("open", () => {
  socket._socket?.setNoDelay(true);
  process.stdout.write("READY\n");
});
socket.on(
  "message",
  (data: Uint8Array, binary: boolean) => {
    if (binary) socket.send(data, { binary });
    else {
      const text = Buffer.from(data.buffer, data.byteOffset, data.byteLength)
        .toString("utf8");
      socket.send(
        process.env.KC_VALUE === "object"
          ? JSON.stringify(JSON.parse(text))
          : text,
        { binary: false },
      );
    }
  },
);
await new Promise<void>((resolve, reject) => {
  socket.on("close", () => resolve());
  socket.on("error", reject);
});
