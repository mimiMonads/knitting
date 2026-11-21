import { KnitChannel } from "../../src/channel/knit-channel.ts";
const channel = KnitChannel.connect(process.argv[2]!, {
  dispatcher: { stallFreeLoops: 0 },
  notifyPeer: process.send
    ? () => {
      if (process.connected) process.send!(0, () => {});
    }
    : undefined,
});
if (process.send) process.on("message", () => channel.wake());
try {
  const message = await channel.next();
  if (message.done || message.value.id !== 0) {
    throw new Error("unexpected message");
  }
  await channel.send(message.value.id, (message.value.value as number) ** 2);
} finally {
  await channel.shutdown();
  if (process.connected) process.disconnect();
}
