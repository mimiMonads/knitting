import assert from "node:assert/strict";
import { pbkdf2 } from "node:crypto";
import { KnitChannel } from "../../src/channel/knit-channel.ts";

// The single libuv worker is occupied before any receives are armed. Channel
// progress must depend on the JavaScript dispatcher, not a queued pool job.
assert.equal(process.env.UV_THREADPOOL_SIZE, "1");
const owner = KnitChannel.create();
const peer = KnitChannel.connect(owner.toMetadata());
let cryptoFinished = false;
const busy = new Promise<void>((resolve, reject) => {
  pbkdf2("channel", "dispatcher", 2_000_000, 32, "sha256", (error) => {
    cryptoFinished = true;
    if (error) reject(error);
    else resolve();
  });
});
try {
  const receive = peer.next();
  await new Promise((resolve) => setTimeout(resolve, 10));
  const sent = owner.send(7, "while libuv is busy");
  assert.equal((await receive).value?.value, "while libuv is busy");
  await sent;
  const reply = owner.next();
  const echoed = peer.send(7, "reply");
  assert.equal((await reply).value?.value, "reply");
  await echoed;
  assert.equal(
    cryptoFinished,
    false,
    "channel waited for the libuv worker pool",
  );
} finally {
  await owner.shutdown();
  await peer.shutdown();
  await busy;
}
