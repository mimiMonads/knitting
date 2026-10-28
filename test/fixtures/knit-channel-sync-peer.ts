import { KnitChannel } from "../../src/channel/knit-channel.ts";
const channel = KnitChannel.connect(process.argv[2]!);
try {
  while (true) {
    const item = channel.nextSync({ timeoutMs: 10000 });
    if (item.done) break;
    channel.sendSync(item.value.id, item.value.value, { timeoutMs: 10000 });
  }
} finally {
  await channel.shutdown();
}
