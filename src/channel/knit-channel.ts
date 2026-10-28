import "../memory/payloadCodec.ts";
import {
  ProcessSharedBuffer,
  type ProcessSharedBufferCreator,
  type ProcessSharedBufferMapper,
  type ProcessSharedBufferMetadata,
} from "../connections/process-shared-buffer.ts";
import {
  HEADER_BYTE_LENGTH,
  isPromisePayloadPending,
  lock2,
  LOCK_SECTOR_BYTE_LENGTH,
  makeTask,
  PAYLOAD_LOCK_SECTOR_BYTE_LENGTH,
  runTaskFinalizers,
  TaskIndex,
} from "../memory/lock.ts";
import type { CreateSharedMemoryOptions } from "../connections/types.ts";

type ChannelFunction = (...args: any[]) => unknown;
export type KnitChannelFunctions = Record<string, ChannelFunction>;
export type KnitChannelWaitStrategy = "poll" | "atomics";
export type KnitChannelSyncOptions = { timeoutMs?: number };
export type KnitChannelMetadata = {
  version: 1;
  buffer: ProcessSharedBufferMetadata;
  payloadBytes: number;
  functions: string[];
  side: 1;
};
export type KnitChannelMessage<
  F extends KnitChannelFunctions = KnitChannelFunctions,
> = {
  id: number;
  name: string | undefined;
  fn: F[keyof F] | undefined;
  value: unknown;
};
export type KnitChannelCreateOptions<F extends KnitChannelFunctions> = {
  functions?: F;
  /** Payload arena size per direction, in bytes. */
  payloadBytes?: number;
  /** Supply a named mapping to allow independent processes to reopen it. */
  memory?: Omit<CreateSharedMemoryOptions, "size">;
  creator?: ProcessSharedBufferCreator;
  /** `atomics` can wake quickly when both endpoints use the same SAB backing. */
  waitStrategy?: KnitChannelWaitStrategy;
};
export type KnitChannelConnectOptions<F extends KnitChannelFunctions> = {
  functions?: F;
  mapper?: ProcessSharedBufferMapper;
  waitStrategy?: KnitChannelWaitStrategy;
};
export type KnitChannelProxy<F extends KnitChannelFunctions> = {
  [K in keyof F]: (value: Parameters<F[K]>[0]) => Promise<void>;
};

const CONTROL_BYTES = 64;
const LANE_CONTROL_BYTES = LOCK_SECTOR_BYTE_LENGTH + HEADER_BYTE_LENGTH +
  PAYLOAD_LOCK_SECTOR_BYTE_LENGTH;
const DEFAULT_PAYLOAD_BYTES = 256 * 1024;
const POLL_MS = 5;
const pause = () =>
  new Promise<void>((resolve) => setTimeout(resolve, POLL_MS));

// A bounded wait also supplies a cross-process fallback: independent native
// mappings do not necessarily share a JS engine's Atomics waiter registry.
const waitForChange = async (
  word: Int32Array,
  expected: number,
  useAtomics: boolean,
): Promise<void> => {
  if (
    !useAtomics || !(word.buffer instanceof SharedArrayBuffer) ||
    typeof Atomics.waitAsync !== "function"
  ) {
    await pause();
    return;
  }
  let keepAlive: ReturnType<typeof setInterval> | undefined;
  try {
    const wait = Atomics.waitAsync(word, 0, expected, POLL_MS);
    if (!wait.async) return;
    // Some runtimes do not keep an otherwise idle event loop alive for
    // waitAsync timeouts. Keep it ticking until this bounded waiter settles.
    keepAlive = setInterval(() => {}, POLL_MS);
    await wait.value;
  } catch {
    await pause();
  } finally {
    if (keepAlive !== undefined) clearInterval(keepAlive);
  }
};
const notify = (word: Int32Array): void => {
  if (word.buffer instanceof SharedArrayBuffer) Atomics.notify(word, 0);
};
const syncDeadline = (options: KnitChannelSyncOptions): number => {
  const ms = options.timeoutMs;
  if (ms === undefined) return Number.POSITIVE_INFINITY;
  if (!Number.isFinite(ms) || ms < 0) {
    throw new RangeError("timeoutMs must be a non-negative finite number");
  }
  return performance.now() + ms;
};
const requiredBytes = (payloadBytes: number) =>
  CONTROL_BYTES + 2 * (LANE_CONTROL_BYTES + payloadBytes);
const checkPayloadBytes = (n: unknown): number => {
  if (
    typeof n !== "number" || !Number.isSafeInteger(n) || n < 1024 ||
    n > 0x10000000 || n % 64 !== 0
  ) {
    throw new RangeError(
      "payloadBytes must be a multiple of 64 between 1024 and 268435456",
    );
  }
  return n;
};

/** A two-ended, single-producer/single-consumer channel using the worker frame codec. */
export class KnitChannel<F extends KnitChannelFunctions = KnitChannelFunctions>
  implements AsyncIterable<KnitChannelMessage<F>> {
  readonly to: KnitChannelProxy<F>;
  readonly #buffer: ProcessSharedBuffer;
  readonly #payloadBytes: number;
  readonly #names: string[];
  readonly #functions: F;
  readonly #side: 0 | 1;
  readonly #useAtomics: boolean;
  readonly #control: Int32Array;
  readonly #outgoing: ReturnType<typeof lock2>;
  readonly #incoming: ReturnType<typeof lock2>;
  #closed = false;
  #sendTail: Promise<void> = Promise.resolve();
  #receiveTail: Promise<void> = Promise.resolve();
  #shutdownPromise?: Promise<void>;
  #signalPromise?: Promise<void>;
  #pendingSends = 0;
  #pendingReceives = 0;
  #syncSending = false;
  #syncEncodingPending = false;
  #syncTask?: ReturnType<typeof makeTask>;
  #announcedAsync = false;
  readonly #syncEncodingSettled = (task: ReturnType<typeof makeTask>) => {
    task.value = null;
    this.#syncEncodingPending = false;
  };

  private constructor(
    buffer: ProcessSharedBuffer,
    payloadBytes: number,
    names: string[],
    functions: F,
    side: 0 | 1,
    mapper?: ProcessSharedBufferMapper,
    waitStrategy: KnitChannelWaitStrategy = "atomics",
  ) {
    this.#buffer = buffer;
    this.#payloadBytes = payloadBytes;
    this.#names = names;
    this.#functions = functions;
    this.#side = side;
    if (waitStrategy !== "poll" && waitStrategy !== "atomics") {
      throw new TypeError("waitStrategy must be poll or atomics");
    }
    this.#useAtomics = waitStrategy === "atomics";
    const region = buffer.getRegion(mapper);
    if (
      region.byteOffset % 64 !== 0 ||
      region.byteLength < requiredBytes(payloadBytes)
    ) throw new RangeError("channel buffer is too small or not aligned");
    this.#control = new Int32Array(
      region.sab,
      region.byteOffset,
      CONTROL_BYTES / 4,
    );
    const lane = (index: number) => {
      let offset = region.byteOffset + CONTROL_BYTES +
        index * (LANE_CONTROL_BYTES + payloadBytes);
      const part = (length: number) => {
        const result = {
          sab: region.sab,
          byteOffset: offset,
          byteLength: length,
        };
        offset += length;
        return result;
      };
      return lock2({
        LockBoundSector: part(LOCK_SECTOR_BYTE_LENGTH),
        headers: part(HEADER_BYTE_LENGTH),
        payloadSector: part(PAYLOAD_LOCK_SECTOR_BYTE_LENGTH),
        payload: part(payloadBytes),
        payloadConfig: { mode: "fixed", payloadMaxByteLength: payloadBytes },
        processBoundary: true,
      });
    };
    this.#outgoing = lane(side);
    this.#incoming = lane(1 - side);
    this.to = new Proxy(Object.create(null), {
      get: (_target, key) =>
        typeof key === "string" && names.includes(key)
          ? (value: unknown) => this.send(key, value)
          : undefined,
    }) as KnitChannelProxy<F>;
  }

  static create<F extends KnitChannelFunctions = KnitChannelFunctions>(
    options: KnitChannelCreateOptions<F> = {},
  ): KnitChannel<F> {
    if (
      options.waitStrategy !== undefined && options.waitStrategy !== "poll" &&
      options.waitStrategy !== "atomics"
    ) throw new TypeError("waitStrategy must be poll or atomics");
    if (options.memory?.mode === "open") {
      throw new TypeError(
        "use KnitChannel.connect to open an existing channel",
      );
    }
    const bytes = checkPayloadBytes(
      options.payloadBytes ?? DEFAULT_PAYLOAD_BYTES,
    );
    const functions = options.functions ?? {} as F;
    const names = Object.keys(functions);
    if (
      names.length > 65536 ||
      names.some((name) => typeof functions[name] !== "function")
    ) {
      throw new TypeError(
        "channel functions must be a record of functions (at most 65536)",
      );
    }
    const buffer = ProcessSharedBuffer.create({
      ...options.memory,
      size: requiredBytes(bytes),
    }, options.creator);
    buffer.bytes().fill(0);
    return new KnitChannel(
      buffer,
      bytes,
      names,
      functions,
      0,
      undefined,
      options.waitStrategy,
    );
  }

  static connect<F extends KnitChannelFunctions = KnitChannelFunctions>(
    input: KnitChannelMetadata | string,
    options: KnitChannelConnectOptions<F> = {},
  ): KnitChannel<F> {
    const metadata = typeof input === "string" ? JSON.parse(input) : input;
    if (
      !metadata || metadata.version !== 1 || metadata.side !== 1 ||
      !Array.isArray(metadata.functions) || metadata.functions.length > 65536 ||
      metadata.functions.some((name: unknown) => typeof name !== "string") ||
      new Set(metadata.functions).size !== metadata.functions.length
    ) throw new TypeError("invalid channel metadata");
    const bytes = checkPayloadBytes(metadata.payloadBytes);
    const buffer = ProcessSharedBuffer.fromMetadata(metadata.buffer);
    const functions = options.functions ?? {} as F;
    if (Object.values(functions).some((fn) => typeof fn !== "function")) {
      throw new TypeError("channel functions must be a record of functions");
    }
    let channel: KnitChannel<F>;
    try {
      channel = new KnitChannel(
        buffer,
        bytes,
        [...metadata.functions],
        functions,
        1,
        options.mapper,
        options.waitStrategy,
      );
    } catch (error) {
      buffer.descriptor.mapping?.close?.();
      throw error;
    }
    if (Atomics.load(channel.#control, 0) !== 0) {
      buffer.descriptor.mapping?.close?.();
      throw new Error("channel is closed");
    }
    if (Atomics.compareExchange(channel.#control, 2, 0, 1) !== 0) {
      buffer.descriptor.mapping?.close?.();
      throw new Error("channel peer is already connected");
    }
    return channel;
  }

  /** Metadata describes the peer endpoint; it does not transfer a file descriptor. */
  toMetadata(): KnitChannelMetadata {
    if (this.#side !== 0) {
      throw new Error("only the creator can provide peer metadata");
    }
    if (this.#closed) throw new Error("channel is closed");
    return {
      version: 1,
      buffer: this.#buffer.toMetadata(),
      payloadBytes: this.#payloadBytes,
      functions: [...this.#names],
      side: 1,
    };
  }

  // Keep this bit set after an endpoint first uses Atomics-based async waits.
  // A peer may skip notifications until then: if it publishes before this
  // store, waitAsync observes the changed word and does not sleep.
  #announceAsync(): void {
    if (
      !this.#closed && !this.#announcedAsync && this.#useAtomics &&
      this.#control.buffer instanceof SharedArrayBuffer
    ) {
      Atomics.or(this.#control, 3, 1 << this.#side);
      this.#announcedAsync = true;
    }
  }

  #notifyPeer(word: Int32Array): void {
    if ((Atomics.load(this.#control, 3) & (1 << (1 - this.#side))) !== 0) {
      notify(word);
    }
  }

  #functionId(target: number | string | F[keyof F]): number {
    let id: number;
    if (typeof target === "number") id = target;
    else if (typeof target === "string") id = this.#names.indexOf(target);
    else id = this.#names.findIndex((name) => this.#functions[name] === target);
    if (!Number.isInteger(id) || id < 0 || id > 65535) {
      throw new RangeError("unknown channel function or invalid id");
    }
    return id;
  }

  send(target: number | string | F[keyof F], value?: unknown): Promise<void> {
    let id: number;
    try {
      id = this.#functionId(target);
      if (value instanceof Promise) {
        throw new TypeError("await promise payloads before sending");
      }
      if (this.#syncEncodingPending) {
        throw new Error(
          "previous synchronous encoding error is still settling",
        );
      }
    } catch (error) {
      return Promise.reject(error);
    }
    this.#announceAsync();
    const send = async () => {
      if (this.#closed || Atomics.load(this.#control, 1 - this.#side)) {
        throw new Error("channel is closed");
      }
      const task = makeTask();
      task[TaskIndex.FunctionID] = id;
      task.value = value;
      let settleEncoding!: (error: unknown) => void;
      const encodingError = new Promise<unknown>((resolve) => {
        settleEncoding = resolve;
      });
      this.#outgoing.setPromiseHandler((_task, rejected, result) => {
        settleEncoding(
          rejected
            ? result
            : new TypeError("await promise payloads before sending"),
        );
      });
      if (!this.#outgoing.encode(task)) {
        if (isPromisePayloadPending(task)) throw await encodingError;
        throw new TypeError(
          `channel could not encode payload: ${String(task.value)}`,
        );
      }
      this.#notifyPeer(this.#outgoing.hostBits);
      // Keep transport resources alive until the peer has decoded the frame.
      while (true) {
        const acknowledged = Atomics.load(this.#outgoing.workerBits, 0);
        if (Atomics.load(this.#outgoing.hostBits, 0) === acknowledged) break;
        if (this.#closed || Atomics.load(this.#control, 1 - this.#side)) {
          throw new Error("channel closed before message was received");
        }
        await waitForChange(
          this.#outgoing.workerBits,
          acknowledged,
          this.#useAtomics,
        );
      }
      runTaskFinalizers(task);
    };
    this.#pendingSends++;
    const pending = this.#sendTail.then(send).finally(() => {
      this.#pendingSends--;
    });
    this.#sendTail = pending.catch(() => {});
    return pending;
  }

  /** Busy-wait for the peer to consume this frame. Blocks the current thread. */
  sendSync(
    target: number | string | F[keyof F],
    value?: unknown,
    options: KnitChannelSyncOptions = {},
  ): void {
    const deadline = syncDeadline(options);
    const id = this.#functionId(target);
    if (value instanceof Promise) {
      throw new TypeError("await promise payloads before sending");
    }
    if (this.#pendingSends || this.#syncSending || this.#syncEncodingPending) {
      throw new Error("another send is pending");
    }
    if (this.#closed || Atomics.load(this.#control, 1 - this.#side)) {
      throw new Error("channel is closed");
    }
    this.#syncSending = true;
    try {
      const task = this.#syncTask ??= makeTask();
      task.fill(0);
      task[TaskIndex.FunctionID] = id;
      task.value = value;
      // Encoder errors may settle on a microtask. Prevent a subsequent send from
      // replacing this callback before that settlement has run.
      this.#outgoing.setPromiseHandler(this.#syncEncodingSettled);
      if (!this.#outgoing.encode(task)) {
        this.#syncEncodingPending = isPromisePayloadPending(task);
        runTaskFinalizers(task);
        if (!this.#syncEncodingPending) task.value = null;
        throw new TypeError("channel could not encode synchronous payload");
      }
      this.#notifyPeer(this.#outgoing.hostBits);
      // This endpoint is the only producer, so the publication word cannot
      // change until this synchronous send returns. Poll only the peer's ack.
      const published = Atomics.load(this.#outgoing.hostBits, 0);
      let spins = 0;
      while (published !== Atomics.load(this.#outgoing.workerBits, 0)) {
        if ((spins++ & 255) === 0) {
          if (Atomics.load(this.#control, 1 - this.#side)) {
            this.close();
            throw new Error("channel closed before message was received");
          }
          if (
            deadline !== Number.POSITIVE_INFINITY &&
            performance.now() >= deadline
          ) {
            this.close();
            throw new Error(
              "channel send timed out before message was received",
            );
          }
        }
      }
      runTaskFinalizers(task);
      task.value = null;
    } finally {
      this.#syncSending = false;
    }
  }

  next(): Promise<IteratorResult<KnitChannelMessage<F>>> {
    this.#announceAsync();
    const receive = async (): Promise<
      IteratorResult<KnitChannelMessage<F>>
    > => {
      while (!this.#closed) {
        const published = Atomics.load(this.#incoming.hostBits, 0);
        if (this.#incoming.decode()) {
          this.#notifyPeer(this.#incoming.workerBits);
          const task = this.#incoming.resolved.shift()!;
          const id = task[TaskIndex.FunctionID] & 0xffff;
          const name = this.#names[id];
          const value = task.value;
          task.value = null;
          this.#incoming.recyclecList.push(task);
          return {
            done: false,
            value: {
              id,
              name,
              fn: name === undefined
                ? undefined
                : this.#functions[name] as F[keyof F],
              value,
            },
          };
        }
        if (Atomics.load(this.#control, 1 - this.#side)) break;
        await waitForChange(
          this.#incoming.hostBits,
          published,
          this.#useAtomics,
        );
      }
      return { done: true, value: undefined };
    };
    this.#pendingReceives++;
    const pending = this.#receiveTail.then(receive).finally(() => {
      this.#pendingReceives--;
    });
    this.#receiveTail = pending.then(() => {}, () => {});
    return pending;
  }

  /** Busy-wait for a frame. Blocks the current thread until data, closure, or timeout. */
  nextSync(
    options: KnitChannelSyncOptions = {},
  ): IteratorResult<KnitChannelMessage<F>> {
    const deadline = syncDeadline(options);
    if (this.#pendingReceives) throw new Error("another receive is pending");
    let spins = 0;
    while (!this.#closed) {
      if (this.#incoming.decode()) {
        this.#notifyPeer(this.#incoming.workerBits);
        const task = this.#incoming.resolved.shift()!;
        const id = task[TaskIndex.FunctionID] & 0xffff;
        const name = this.#names[id];
        const value = task.value;
        task.value = null;
        this.#incoming.recyclecList.push(task);
        return {
          done: false,
          value: {
            id,
            name,
            fn: name === undefined
              ? undefined
              : this.#functions[name] as F[keyof F],
            value,
          },
        };
      }
      if ((spins++ & 255) === 0) {
        if (Atomics.load(this.#control, 1 - this.#side)) break;
        if (
          deadline !== Number.POSITIVE_INFINITY && performance.now() >= deadline
        ) {
          throw new Error("channel receive timed out");
        }
      }
    }
    return { done: true, value: undefined };
  }

  [Symbol.asyncIterator](): AsyncIterator<KnitChannelMessage<F>> {
    return this;
  }

  /**
   * The creator closes the session. A peer waits for that signal and then
   * releases its local endpoint. Calling shutdown() on the creator also signals.
   */
  shutdownOnSignal(): Promise<void> {
    if (this.#side === 0) return this.shutdown();
    if (this.#shutdownPromise) return this.#shutdownPromise;
    if (this.#signalPromise) return this.#signalPromise;
    this.#signalPromise = (async () => {
      while (!this.#closed) {
        if (Atomics.load(this.#control, 0) !== 0) {
          await this.shutdown();
          return;
        }
        await pause();
      }
      await this.shutdown();
    })();
    return this.#signalPromise;
  }

  /** Stop operations immediately. Use shutdown() for mapping cleanup. */
  close(): void {
    if (this.#closed) return;
    this.#closed = true;
    Atomics.store(this.#control, this.#side, 1);
    notify(this.#outgoing.hostBits);
    notify(this.#outgoing.workerBits);
    notify(this.#incoming.hostBits);
    notify(this.#incoming.workerBits);
  }

  /** Close the channel and release the mapping where the runtime supports it. */
  shutdown(): Promise<void> {
    if (this.#shutdownPromise) return this.#shutdownPromise;
    this.close();
    this.#shutdownPromise = Promise.all([this.#sendTail, this.#receiveTail])
      .then(() => {
        this.#buffer.descriptor.mapping?.close?.();
      });
    return this.#shutdownPromise;
  }
}
