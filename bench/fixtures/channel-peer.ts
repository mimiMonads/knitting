import { connect } from "node:net";
import { writeSync } from "node:fs";
import { KnitChannel } from "../../src/channel/knit-channel.ts";

const [mode, arg] = process.argv.slice(2);
if (mode === "channel" || mode === "sync-channel") {
  const waitStrategy = process.env.KC_WAIT === "poll" ? "poll" : "atomics";
  const channel = KnitChannel.connect(arg!, { waitStrategy });
  if (mode === "sync-channel") {
    try {
      writeSync(1, "READY\n");
      while (true) {
        const message = channel.nextSync({ timeoutMs: 10000 });
        if (message.done) break;
        channel.sendSync(message.value.id, message.value.value, {
          timeoutMs: 10000,
        });
      }
    } finally {
      await channel.shutdown();
    }
  } else {
    const signalled = channel.shutdownOnSignal();
    try {
      process.stdout.write("READY\n");
      for await (const message of channel) {
        await channel.send(message.id, message.value);
      }
    } catch (error) {
      // Closing the creator can interrupt an echo that was already in flight.
      if (
        !/^Error: channel (is closed|closed before message was received)$/.test(
          String(error),
        )
      ) throw error;
    } finally {
      await channel.shutdown();
      await signalled;
    }
  }
} else if (mode === "tcp" || mode === "unix") {
  const socket = mode === "unix"
    ? connect(arg!)
    : connect(Number(arg), "127.0.0.1");
  if (mode === "tcp") socket.setNoDelay(true);
  socket.on("connect", () => process.stdout.write("READY\n"));
  socket.on("data", (data) => socket.write(data));
  await new Promise<void>((resolve, reject) => {
    socket.on("close", () => resolve());
    socket.on("error", reject);
  });
} else throw new Error("unknown benchmark transport");
