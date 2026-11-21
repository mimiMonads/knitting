import { connect } from "node:net";
import { writeSync } from "node:fs";
import { KnitChannel } from "../../src/channel/knit-channel.ts";

const [mode, arg] = process.argv.slice(2);
if (mode === "channel" || mode === "sync-channel") {
  const ignoreNotificationError = () => {};
  const channel = KnitChannel.connect(arg!, {
    notifyPeer: process.send
      ? () => {
        if (process.connected) process.send!(0, ignoreNotificationError);
      }
      : undefined,
    dispatcher: {
      stallFreeLoops: process.env.KC_STALL_FREE_LOOPS === undefined
        ? undefined
        : Number(process.env.KC_STALL_FREE_LOOPS),
      maxBackoffMs: process.env.KC_MAX_BACKOFF_MS === undefined
        ? undefined
        : Number(process.env.KC_MAX_BACKOFF_MS),
    },
  });
  if (process.send) process.on("message", () => channel.wake());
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
    const echoMode = process.env.KC_ECHO_MODE ?? "queued";
    if (echoMode !== "queued" && echoMode !== "serial") {
      throw new Error("KC_ECHO_MODE must be queued or serial");
    }
    let sendError: unknown;
    const onSendError = (error: unknown) => {
      sendError = error;
    };
    const signalled = channel.shutdownOnSignal();
    try {
      writeSync(1, "READY\n");
      for await (const message of channel) {
        if (sendError !== undefined) throw sendError;
        const sent = channel.send(message.id, message.value);
        if (echoMode === "serial") await sent;
        else void sent.catch(onSendError);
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
      if (process.connected) process.disconnect();
      if (
        sendError !== undefined &&
        !/^Error: channel (is closed|closed before message was received)$/.test(
          String(sendError),
        )
      ) {
        throw sendError;
      }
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
