import { KnitChannel } from "../../src/channel/knit-channel.ts";
const waitStrategy = process.argv[3] === "atomics" ? "atomics" : "poll";
const channel = KnitChannel.connect(process.argv[2]!, { waitStrategy });
try {
  const message = await channel.next();
  if (message.done || message.value.id !== 0) {
    throw new Error("unexpected message");
  }
  await channel.send(message.value.id, (message.value.value as number) ** 2);
} finally {
  await channel.shutdown();
}
