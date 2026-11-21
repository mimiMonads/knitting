import { KnitChannel } from "../../src/channel/knit-channel.ts";
import { writeSync } from "node:fs";

const channel = KnitChannel.connect(process.argv[2]!);
const stopped = channel.shutdownOnSignal();
writeSync(1, "READY\n");
await stopped;
writeSync(1, "STOPPED\n");
