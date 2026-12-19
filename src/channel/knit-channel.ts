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
  type Task,
  TaskIndex,
} from "../memory/lock.ts";
import type { CreateSharedMemoryOptions } from "../connections/types.ts";
import RingQueue from "../ipc/tools/ring-queue.ts";
import { ChannelHandler } from "../runtime/dispatcher.ts";
import { type Deferred, withResolvers } from "../common/with-resolvers.ts";
import type { DispatcherSettings } from "../types.ts";
import { RUNTIME } from "../common/runtime.ts";

type ChannelFunction = (...args: any[]) => unknown;
export type KnitChannelFunctions = Record<string, ChannelFunction>;
export type KnitChannelSyncOptions = { timeoutMs?: number };
type ChannelDispatcherOptions = Pick<
  DispatcherSettings,
  "stallFreeLoops" | "maxBackoffMs"
>;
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
  /** Same hot polling/backoff controls as the original cross-process dispatcher. */
  dispatcher?: ChannelDispatcherOptions;
  /** Ring an existing IPC/MessagePort connection; its receiver must call wake(). */
  notifyPeer?: () => void;
};
export type KnitChannelConnectOptions<F extends KnitChannelFunctions> = {
  functions?: F;
  mapper?: ProcessSharedBufferMapper;
  dispatcher?: ChannelDispatcherOptions;
  /** Ring an existing IPC/MessagePort connection; its receiver must call wake(). */
  notifyPeer?: () => void;
};
export type KnitChannelProxy<F extends KnitChannelFunctions> = {
  [K in keyof F]: (value: Parameters<F[K]>[0]) => Promise<void>;
};

const NOOP = () => {};
const CONTROL_BYTES = 64;
const LANE_CONTROL_BYTES = LOCK_SECTOR_BYTE_LENGTH + HEADER_BYTE_LENGTH +
  PAYLOAD_LOCK_SECTOR_BYTE_LENGTH;
const DEFAULT_PAYLOAD_BYTES = 256 * 1024;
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
  readonly #control: Int32Array;
  readonly #outgoing: ReturnType<typeof lock2>;
  readonly #incoming: ReturnType<typeof lock2>;
  #closed = false;
  readonly #pump = new ChannelHandler();
  readonly #sendQueue = new RingQueue<Task>(32);
  readonly #sendFree: Task[] = [];
  readonly #inFlight: (Task | undefined)[] = new Array(32).fill(undefined);
  readonly #receivers = new RingQueue<
    Deferred<IteratorResult<KnitChannelMessage<F>>>
  >(32);
  readonly #encoding = new Set<Task>();
  readonly #stallFreeLoops: number;
  readonly #maxBackoffMs: number;
  readonly #notifyCallback?: () => void;
  #activeMask = 0;
  #sendIndex = 31;
  #stalls = 0;
  #draining = false;
  #armed = false;
  #backoffTimer?: ReturnType<typeof setTimeout>;
  #shutdownPromise?: Promise<void>;
  #signal?: Deferred<void>;
  #encodingDrain?: Deferred<void>;
  #pendingSends = 0;
  #syncSending = false;
  #syncEncodingPending = false;
  #syncTask?: Task;

  // The codec reports encoding failures on a microtask. Install one handler for
  // the endpoint, rather than allocating an error promise/callback per message.
  readonly #encodingSettled = (
    task: Task,
    rejected: boolean,
    result: unknown,
  ) => {
    if (task === this.#syncTask) {
      task.value = null;
      this.#syncEncodingPending = false;
    } else {
      this.#encoding.delete(task);
      this.#finishSend(
        task,
        rejected
          ? result
          : new TypeError("await promise payloads before sending"),
        true,
      );
    }
    if (!this.#syncEncodingPending && this.#encoding.size === 0) {
      this.#encodingDrain?.resolve();
    }
  };

  private constructor(
    buffer: ProcessSharedBuffer,
    payloadBytes: number,
    names: string[],
    functions: F,
    side: 0 | 1,
    mapper?: ProcessSharedBufferMapper,
    dispatcher?: ChannelDispatcherOptions,
    notifyPeer?: () => void,
  ) {
    this.#buffer = buffer;
    this.#payloadBytes = payloadBytes;
    this.#names = names;
    this.#functions = functions;
    this.#side = side;
    this.#notifyCallback = notifyPeer;
    if (RUNTIME !== "node" || process.platform !== "linux") {
      throw new Error("KnitChannel requires Node.js on Linux");
    }
    const stallFreeLoops = dispatcher?.stallFreeLoops ?? 128;
    const maxBackoffMs = dispatcher?.maxBackoffMs ?? 10;
    for (const value of [stallFreeLoops, maxBackoffMs]) {
      if (!Number.isSafeInteger(value) || value < 0) {
        throw new RangeError(
          "channel dispatcher settings must be non-negative safe integers",
        );
      }
    }
    this.#stallFreeLoops = stallFreeLoops;
    this.#maxBackoffMs = maxBackoffMs;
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
    this.#outgoing.setPromiseHandler(this.#encodingSettled);
    this.#pump.open(this.#drain);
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
    const channel = new KnitChannel(
      buffer,
      bytes,
      names,
      functions,
      0,
      undefined,
      options.dispatcher,
      options.notifyPeer,
    );
    channel.#announceNotifier();
    return channel;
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
        options.dispatcher,
        options.notifyPeer,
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
    channel.#announceNotifier();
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

  #finishSend(task: Task, reason?: unknown, failed = false): void {
    if (failed) task.reject(reason);
    else task.resolve();
    runTaskFinalizers(task);
    task.value = null;
    // Do not retain application promise callbacks in the free pool.
    task.resolve = task.reject = NOOP;
    this.#pendingSends--;
    this.#sendFree.push(task);
  }

  #announceNotifier(): void {
    if (this.#notifyCallback) Atomics.or(this.#control, 6, 1 << this.#side);
  }

  #notifyPeer(): void {
    const index = 4 + (1 - this.#side);
    // Avoid a read-modify-write on the shared control cache line while the
    // peer is polling. Its arm-then-recheck sequence covers a concurrent arm.
    if (
      this.#notifyCallback &&
      Atomics.load(this.#control, index) === 1 &&
      Atomics.compareExchange(this.#control, index, 1, 0) === 1
    ) {
      try {
        this.#notifyCallback();
      } catch {
        // A disconnected IPC source must not poison a published frame. Allow
        // a later publication to retry; the parked dispatcher's watchdog also
        // checks shared memory if the notification was lost.
        Atomics.compareExchange(this.#control, index, 0, 1);
      }
    }
  }

  /** Drain after a notification from the peer's existing IPC/MessagePort. */
  wake(): void {
    if (!this.#closed) this.#kick();
  }

  #takeMessage(): IteratorResult<KnitChannelMessage<F>> {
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

  #retireConsumed(): boolean {
    if (this.#activeMask === 0) return false;
    let consumed = this.#activeMask &
      ~(Atomics.load(this.#outgoing.hostBits, 0) ^
        Atomics.load(this.#outgoing.workerBits, 0));
    if (consumed === 0) return false;
    while (consumed !== 0) {
      const index = 31 - Math.clz32(consumed);
      const bit = 1 << index;
      consumed ^= bit;
      this.#activeMask ^= bit;
      const task = this.#inFlight[index]!;
      this.#inFlight[index] = undefined;
      this.#finishSend(task);
    }
    return true;
  }

  readonly #onBackoff = () => {
    this.#backoffTimer = undefined;
    this.#drain();
  };

  #kick(): void {
    if (this.#backoffTimer !== undefined) {
      clearTimeout(this.#backoffTimer);
      this.#backoffTimer = undefined;
    }
    this.#stalls = 0;
    if (this.#draining) this.#pump.notify();
    else this.#drain();
  }

  // Match the original cross-process dispatcher's coalesced macrotask pump:
  // retire consumed frames, flush free codec slots, then back off only after
  // fruitless passes. There are no worker-pool waits or per-message wait jobs.
  readonly #drain = (): void => {
    if (this.#closed || this.#draining) return;
    this.#draining = true;
    // Only a parked dispatcher has an arm to clear. Hot passes need no store.
    if (this.#armed) {
      Atomics.store(this.#control, 4 + this.#side, 0);
      this.#armed = false;
    }
    let progressed = false;
    try {
      // Retire before reusing a slot: its next generation must never hide an
      // acknowledgement for the previous task or release its payload early.
      progressed = this.#retireConsumed();

      if (this.#signal && Atomics.load(this.#control, 0) !== 0) {
        void this.shutdown();
        return;
      }
      const peerClosed = Atomics.load(this.#control, 1 - this.#side) !== 0;

      if (!peerClosed) {
        let publishedAny = false;
        while (!this.#sendQueue.isEmpty) {
          const index = this.#sendIndex;
          const bit = 1 << index;
          // RPC may pick any free slot; a FIFO channel must publish cyclically
          // to match decode()'s circular scan, including after an idle period.
          // Every async publication remains locally reserved until retirement.
          // Sync sends wait for consumption and cannot overlap async sends.
          if ((this.#activeMask & bit) !== 0) break;
          const task = this.#sendQueue.shift()!;
          if (!this.#outgoing.encode(task, ~bit)) {
            if (isPromisePayloadPending(task)) this.#encoding.add(task);
            else {
              // As in lock.publish(), a valid dynamic payload can run out of
              // arena space before all frame slots fill. Preserve FIFO and
              // retry after the receiver releases payload regions.
              this.#sendQueue.unshift(task);
              break;
            }
          } else {
            this.#inFlight[index] = task;
            this.#activeMask |= bit;
            this.#sendIndex = (index + 31) & 31;
            publishedAny = true;
          }
          progressed = true;
        }
        if (publishedAny) this.#notifyPeer();
      }

      // decode() already consumes all published codec slots in order. Deliver
      // its entire result queue before looking for a new publication.
      while (!this.#receivers.isEmpty) {
        if (this.#incoming.resolved.isEmpty) {
          if (!this.#incoming.decode()) break;
          this.#notifyPeer();
        }
        this.#receivers.shift()!.resolve(this.#takeMessage());
        progressed = true;
      }
      if (peerClosed) {
        const error = new Error("channel closed before message was received");
        this.#rejectSends(error);
        while (!this.#receivers.isEmpty) {
          this.#receivers.shift()!.resolve({ done: true, value: undefined });
        }
        return;
      }
    } catch (error) {
      while (!this.#receivers.isEmpty) this.#receivers.shift()!.reject(error);
      this.close();
    } finally {
      this.#draining = false;
    }
    if (
      this.#closed ||
      (this.#pendingSends === 0 && this.#receivers.isEmpty && !this.#signal)
    ) return;
    if (progressed) this.#stalls = 0;
    else this.#stalls++;
    if (this.#stalls <= this.#stallFreeLoops) this.#pump.notify();
    else if ((Atomics.load(this.#control, 6) & (1 << (1 - this.#side))) !== 0) {
      // Arm before checking every publication/ack/close word. A ring before
      // the arm is covered by these checks; a later ring wakes this dispatcher.
      Atomics.store(this.#control, 4 + this.#side, 1);
      this.#armed = true;
      const consumed = this.#activeMask &
        ~(Atomics.load(this.#outgoing.hostBits, 0) ^
          Atomics.load(this.#outgoing.workerBits, 0));
      const readable = !this.#receivers.isEmpty &&
        (!this.#incoming.resolved.isEmpty ||
          Atomics.load(this.#incoming.hostBits, 0) !==
            Atomics.load(this.#incoming.workerBits, 0));
      if (
        consumed !== 0 || readable ||
        Atomics.load(this.#control, 1 - this.#side) !== 0
      ) {
        this.#pump.notify();
      } else if (this.#backoffTimer === undefined) {
        this.#backoffTimer = setTimeout(this.#onBackoff, 1000);
        (this.#backoffTimer as { unref?: () => void }).unref?.();
      }
    } else if (this.#backoffTimer === undefined) {
      const delay = Math.min(
        this.#maxBackoffMs,
        this.#stalls - this.#stallFreeLoops - 1,
      );
      this.#backoffTimer = setTimeout(this.#onBackoff, delay);
    }
  };

  #rejectSends(error: Error): void {
    this.#retireConsumed();
    let task: Task | undefined;
    while ((task = this.#sendQueue.shift()) !== undefined) {
      this.#finishSend(task, error, true);
    }
    for (let index = 0; index < 32; index++) {
      task = this.#inFlight[index];
      if (task === undefined) continue;
      this.#inFlight[index] = undefined;
      this.#finishSend(task, error, true);
    }
    this.#activeMask = 0;
    // Encoding-error continuations must finish before the mapping is released.
    for (const pending of this.#encoding) {
      pending.reject(error);
      pending.reject = NOOP;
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
    if (this.#closed || Atomics.load(this.#control, 1 - this.#side)) {
      return Promise.reject(new Error("channel is closed"));
    }
    const task = this.#sendFree.pop() ?? makeTask();
    task.fill(0);
    task[TaskIndex.FunctionID] = id;
    task.value = value;
    const promise = new Promise<void>((resolve, reject) => {
      task.resolve = resolve as Task["resolve"];
      task.reject = reject;
    });
    this.#pendingSends++;
    const index = this.#sendIndex;
    const bit = 1 << index;
    // An uncontended send only needs to publish and schedule retirement. The
    // macrotask pump handles acknowledgements and receives once per turn.
    if (
      !this.#draining && this.#sendQueue.isEmpty &&
      (this.#activeMask & bit) === 0
    ) {
      // Serialization may invoke application code (for example toJSON()).
      // Queue any reentrant sends until this frame has finished encoding.
      this.#draining = true;
      try {
        if (this.#outgoing.encode(task, ~bit)) {
          this.#inFlight[index] = task;
          this.#activeMask |= bit;
          this.#sendIndex = (index + 31) & 31;
          this.#notifyPeer();
          this.#pump.notify();
          return promise;
        }
        if (isPromisePayloadPending(task)) {
          this.#encoding.add(task);
          return promise;
        }
        // An arena reservation can fail after serialization queued another
        // send. Keep this earlier frame ahead of those reentrant sends.
        this.#sendQueue.unshift(task);
        this.#pump.notify();
        return promise;
      } catch (error) {
        this.#finishSend(task, error, true);
        return promise;
      } finally {
        this.#draining = false;
      }
    }
    const alreadyQueued = !this.#sendQueue.isEmpty;
    this.#sendQueue.push(task);
    if (alreadyQueued) this.#pump.notify();
    else this.#kick();
    return promise;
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
      if (!this.#outgoing.encode(task, ~(1 << this.#sendIndex))) {
        this.#syncEncodingPending = isPromisePayloadPending(task);
        runTaskFinalizers(task);
        if (!this.#syncEncodingPending) task.value = null;
        throw new TypeError("channel could not encode synchronous payload");
      }
      this.#sendIndex = (this.#sendIndex + 31) & 31;
      this.#notifyPeer();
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
    if (this.#closed) return Promise.resolve({ done: true, value: undefined });
    // decode() acknowledges a whole group of frames. Deliver its remaining
    // results without allocating a waiter or running another dispatcher pass.
    if (this.#receivers.isEmpty && !this.#incoming.resolved.isEmpty) {
      return Promise.resolve(this.#takeMessage());
    }
    const deferred = withResolvers<IteratorResult<KnitChannelMessage<F>>>();
    this.#receivers.push(deferred);
    this.#kick();
    return deferred.promise;
  }

  /** Wait asynchronously for the next message or channel closure. */
  waitAsync(): Promise<IteratorResult<KnitChannelMessage<F>>> {
    return this.next();
  }

  /** Busy-wait for a frame. Blocks the current thread until data, closure, or timeout. */
  nextSync(
    options: KnitChannelSyncOptions = {},
  ): IteratorResult<KnitChannelMessage<F>> {
    const deadline = syncDeadline(options);
    if (!this.#receivers.isEmpty) throw new Error("another receive is pending");
    let spins = 0;
    while (!this.#closed) {
      if (!this.#incoming.resolved.isEmpty) return this.#takeMessage();
      if (this.#incoming.decode()) {
        this.#notifyPeer();
        return this.#takeMessage();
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
    if (this.#side === 0 || this.#closed) return this.shutdown();
    if (this.#shutdownPromise) return this.#shutdownPromise;
    if (this.#signal) return this.#signal.promise;
    this.#signal = withResolvers<void>();
    this.#kick();
    return this.#signal.promise;
  }

  /** Stop operations immediately. Use shutdown() for mapping cleanup. */
  close(): void {
    if (this.#closed) return;
    this.#closed = true;
    Atomics.store(this.#control, this.#side, 1);
    this.#notifyPeer();
    if (this.#backoffTimer !== undefined) clearTimeout(this.#backoffTimer);
    this.#backoffTimer = undefined;
    this.#pump.close();
    this.#rejectSends(new Error("channel closed before message was received"));
    while (!this.#receivers.isEmpty) {
      this.#receivers.shift()!.resolve({ done: true, value: undefined });
    }
    if (this.#signal) {
      queueMicrotask(() => {
        void this.shutdown();
      });
    }
  }

  /** Close the channel and release the mapping after codec continuations settle. */
  shutdown(): Promise<void> {
    if (this.#shutdownPromise) return this.#shutdownPromise;
    this.close();
    const settled = this.#encoding.size > 0 || this.#syncEncodingPending
      ? (this.#encodingDrain ??= withResolvers<void>()).promise
      : Promise.resolve();
    this.#shutdownPromise = settled.then(() => {
      // Drop buffered payload references without touching the mapping again.
      while (!this.#incoming.resolved.isEmpty) {
        const task = this.#incoming.resolved.shift()!;
        task.value = null;
        this.#incoming.recyclecList.push(task);
      }
      this.#buffer.descriptor.mapping?.close?.();
      this.#signal?.resolve();
    });
    return this.#shutdownPromise;
  }
}
