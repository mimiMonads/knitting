import { KnitChannel } from "../../src/channel/knit-channel.ts";

const channel = KnitChannel.connect(process.argv[2]!);
const stopped = channel.shutdownOnSignal();
process.stdout.write("READY\n");
await stopped;
process.stdout.write("STOPPED\n");
