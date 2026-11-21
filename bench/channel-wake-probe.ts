import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { ProcessSharedBuffer, getDefaultProcessSharedBufferPrimitives } from '../src/connections/process-shared-buffer.ts';
if (process.argv[2] === 'child') {
  const buffer = ProcessSharedBuffer.fromMetadata(process.argv[3]!);
  const word = new Int32Array(buffer.getSharedArrayBuffer(), 0, 1);
  process.on('message', () => {
    Atomics.store(word, 0, 1);
    const count = Atomics.notify(word, 0);
    process.send!({ count });
  });
  process.send!('ready');
} else {
  const name = `knitprobe_${process.pid}_${Date.now()}`;
  const buffer = ProcessSharedBuffer.create({ mode: 'create', name, size: 4096 });
  const word = new Int32Array(buffer.getSharedArrayBuffer(), 0, 1);
  const child = spawn(process.execPath, ['--no-warnings', '--experimental-transform-types', fileURLToPath(import.meta.url), 'child', JSON.stringify(buffer.toMetadata())], {stdio: ['ignore', 'ignore', 'inherit', 'ipc']});
  await new Promise<void>(resolve => child.once('message', () => resolve()));
  Atomics.store(word, 0, 0);
  const started = performance.now();
  const waiter = Atomics.waitAsync(word, 0, 0, 100);
  const notified = new Promise<any>(resolve => child.once('message', resolve));
  child.send('wake');
  const report = await notified;
  const result = waiter.async ? await waiter.value : waiter.value;
  console.log(JSON.stringify({result, elapsed_ms: performance.now()-started, child_notify_woken:report.count, word:Atomics.load(word,0)}));
  child.kill();
  getDefaultProcessSharedBufferPrimitives().unlinkSharedMemory?.(name);
}
