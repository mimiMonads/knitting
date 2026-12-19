import { createHostTxQueue } from "./tx-queue.ts";
import {
  cleanupProcessWorkerMemoryQuietly,
  createProcessSharedMemoryAllocator,
  createProcessStealMemoryLayout,
  createProcessWorkerMemoryLayout,
  createProcessWorkerNativeSignal,
  type ProcessSharedMemoryBacking,
  type ProcessStealMemoryLayout,
  processWorkerUsesIpc,
  readProcessSharedMemorySettings,
  readProcessWorkerCommandPrefix,
  readProcessWorkerRuntime,
  type ResolvedProcessSharedMemorySettings,
  spawnProcessWorker,
  toProcessWorkerBootPayload,
} from "./process-worker.ts";
import {
  type NodeWorkerLike,
  serializeWorkerBootstrapData,
  type SpawnedWorker,
  terminateWorkerQuietly,
  isNodePermissionExecFlag,
  toWorkerSafeExecArgv,
  warnDroppedWorkerExecArgv,
} from "./worker-common.ts";
import {
  createSharedMemoryTransport,
  type Sab,
  TRANSPORT_SIGNAL_BYTES,
  WORKER_STOP,
} from "../ipc/transport/shared-memory.ts";
import {
  ChannelHandler,
  type DispatcherCheck,
  hostDispatcherLoop,
} from "./dispatcher.ts";
import type { DenoCompletionDoorbell } from "./deno-doorbell.ts";
import { KnittingError, type KnittingErrorCode } from "../error.ts";
import { createNodeCompletionDoorbell } from "./node-doorbell.ts";
import {
  DEFAULT_STEAL_CLAIM,
  assertLockSlotCount,
  HEADER_SLOT_STRIDE_U32,
  lock2,
  LOCK_SECTOR_BYTE_LENGTH,
  LockBound,
  type LockSlotCount,
  type StealClaimDiscipline,
  type Task,
  TASK_FUNCTION_META_VALUE_MASK,
} from "../memory/lock.ts";
// Registers the payload codec before any lock is built.
import "../memory/payloadCodec.ts";
import type {
  DebugOptions,
  DispatcherSettings,
  LockBuffers,
  WorkerCall,
  WorkerContext,
  WorkerData,
  WorkerSettings,
} from "../types.ts";
import "../worker/loop.ts";
import {
  createSharedArrayBuffer,
  createWasmSharedArrayBuffer,
  IS_BROWSER,
  RUNTIME,
} from "../common/runtime.ts";
import {
  HAS_NODE_WORKER_THREADS,
  isProcessCompletionDoorbell,
  PROCESS_WORKER_WAKE,
  PROCESS_WORKER_ASYNC_ACTIVE,
  PROCESS_WORKER_ASYNC_IDLE,
  PROCESS_WORKER_ASYNC_BLOCKED,
  PROCESS_WORKER_ASYNC_DISCONNECTED,
  RUNTIME_WORKER,
  type RuntimeWorkerLike,
} from "../common/worker-runtime.ts";
import { probeLockBufferTextCompat } from "../common/shared-buffer-text.ts";
import { signalAbortFactory } from "../shared/abortSignal.ts";
import { createLockControlCarpet } from "../memory/byte-carpet.ts";
import {
  type PayloadBufferOptions,
  resolvePayloadBufferOptions,
} from "../memory/payload-config.ts";
import { spawnCompiledWorkerContext } from "./compiled-worker.ts";

const WORKER_FATAL_MESSAGE_KEY = "__knittingWorkerFatal";

const isWorkerFatalMessage = (
  value: unknown,
): value is { [WORKER_FATAL_MESSAGE_KEY]: string } =>
  !!value &&
  typeof value === "object" &&
  typeof (value as { [WORKER_FATAL_MESSAGE_KEY]?: unknown })[
      WORKER_FATAL_MESSAGE_KEY
    ] === "string";

// Bound the wait for a worker to acknowledge loop exit.
const WORKER_STOP_ACK_TIMEOUT_MS = 50;
// Node owns returned BufferReference backing stores in a process-global native
// registry. Give its worker loop a chance to drain deferred producer pins
// before the host falls back to terminate().
const WORKER_STOP_NEEDS_ACK = RUNTIME === "deno" || RUNTIME === "node";

// The park timeout is only a safety net: the host wakes a parked thread worker
// after every publish, so a long park costs no latency and idles at ~0 CPU.
const DEFAULT_WORKER_PARK_MS = 1000;
// A process worker can only be rung across processes by a Node host waking a
// Node child; every other pairing rediscovers work on this timeout.
const DEFAULT_PROCESS_WORKER_PARK_MS = 1;
const SINGLE_WORKER_SPIN_US = 50;
const DEFAULT_ABORT_SIGNAL_CAPACITY = 258;

const sanitizePositiveInteger = (value: number | undefined) => {
  if (!Number.isFinite(value)) return undefined;
  const parsed = Math.floor(value as number);
  return parsed > 0 ? parsed : undefined;
};

const resolveAbortSignalCapacity = (value: number | undefined): number => {
  const capacity = sanitizePositiveInteger(value) ?? DEFAULT_ABORT_SIGNAL_CAPACITY;
  // Task.FunctionID's upper 16 bits carry signal + 1; zero means no signal.
  // Keep every allocated identity representable rather than masking it into
  // another task's signal or the no-signal marker.
  if (capacity > TASK_FUNCTION_META_VALUE_MASK) {
    throw new RangeError(`abortSignalCapacity must be <= ${TASK_FUNCTION_META_VALUE_MASK}`);
  }
  return capacity;
};

const abortSignalByteLength = (capacity: number): number =>
  Math.max(1, Math.ceil(capacity / 32)) * Uint32Array.BYTES_PER_ELEMENT;

const withDefaultWorkerTimers = (
  options: WorkerSettings | undefined,
  workerCount: number,
): WorkerSettings => {
  // Node→Node children are rung by the futex addon. If either side cannot load
  // it, the child polls instead and that wait still clamps to 1ms.
  const parkMs = options?.timers?.parkMs ??
    (options?.runtime === "process" &&
        !(RUNTIME === "node" && readProcessWorkerRuntime(options) === "node")
      ? DEFAULT_PROCESS_WORKER_PARK_MS
      : DEFAULT_WORKER_PARK_MS);
  // `??` and not `||`: an explicit `spinMicroseconds: 0` is the whole point of
  // the multi-worker default and must not fall through to it.
  const spinMicroseconds = options?.timers?.spinMicroseconds ??
    (workerCount <= 1 ? SINGLE_WORKER_SPIN_US : 0);
  if (options === undefined) return { timers: { parkMs, spinMicroseconds } };

  return {
    ...options,
    timers: {
      ...options.timers,
      parkMs,
      spinMicroseconds,
    },
  };
};

const withFixedPayloadConfig = (
  config: ReturnType<typeof resolvePayloadBufferOptions>,
): ReturnType<typeof resolvePayloadBufferOptions> => ({
  ...config,
  mode: "fixed",
  payloadInitialBytes: config.payloadMaxByteLength,
});

/** Build the shared submit and private return buffers for a stealing pool. */
export const resolveStealRegionLanes = (
  consumers: number,
  slots: LockSlotCount = LockBound.slots,
): number => {
  for (let lanes = slots; lanes >= (slots === 64 ? 2 : 1); lanes >>= 1) {
    if (slots / lanes >= consumers + 1) return lanes;
  }
  throw new RangeError(
    `${consumers} stealing workers need more than ${slots} lanes`,
  );
};

/**
 * Return the widest region allowed by the selected claim discipline. Only
 * Dekker needs a region per consumer; `ticket` has no regions at all and uses
 * the width purely as a claim batch size.
 */
export const resolveMaxStealRegionLanes = (
  consumers: number,
  stealClaim: StealClaimDiscipline = DEFAULT_STEAL_CLAIM,
  slots: LockSlotCount = LockBound.slots,
): number =>
  stealClaim === "dekker"
    ? resolveStealRegionLanes(consumers, slots)
    : slots;

/** Maximum claimants that leave the protocol's required spare region. */
export const MAX_STEAL_CONSUMERS = LockBound.slots - 1;

/**
 * Disabled by default to preserve batched-claim throughput. Mixed workloads
 * can opt in with a threshold such as 20 microseconds to reduce tail latency.
 */
export const DEFAULT_STEAL_SINGLE_CLAIM_US = 0;

/** Validate `host.stealSingleClaimMicroseconds`; `0` turns adaptation off. */
export const resolveStealSingleClaimMicroseconds = (
  value: number | undefined,
): number => {
  if (value === undefined) return DEFAULT_STEAL_SINGLE_CLAIM_US;
  if (!Number.isFinite(value) || value < 0) {
    throw new RangeError(
      `host.stealSingleClaimMicroseconds must be a finite number >= 0, got ${value}`,
    );
  }
  return value;
};

export const createStealPoolBuffers = ({
  threads,
  slots = LockBound.slots,
  payload,
  sharedArgs,
  regionLanes,
  stealClaim,
  singleClaimMicroseconds,
  abortSignalCapacity,
  usesAbortSignal,
  processWorker,
}: {
  threads: number;
  slots?: LockSlotCount;
  payload?: PayloadBufferOptions;
  /** Hand large arguments to workers as borrowed regions. See `unsafe.SharedArgs`. */
  sharedArgs?: boolean;
  regionLanes?: number;
  stealClaim?: StealClaimDiscipline;
  singleClaimMicroseconds?: number;
  abortSignalCapacity?: number;
  usesAbortSignal?: boolean;
  processWorker?: {
    signalBytes: number;
    sharedMemory: ResolvedProcessSharedMemorySettings;
  };
}) => {
  const slotCount = assertLockSlotCount(slots, "host.slots");
  const basePayloadConfig = resolvePayloadBufferOptions({ options: payload });
  const payloadConfig = processWorker === undefined
    ? basePayloadConfig
    : withFixedPayloadConfig(basePayloadConfig);
  const makePayload = () =>
    payloadConfig.mode === "growable"
      ? createSharedArrayBuffer(
        payloadConfig.payloadInitialBytes,
        payloadConfig.payloadMaxByteLength,
      )
      : createSharedArrayBuffer(payloadConfig.payloadInitialBytes);

  const carpet = () =>
    createLockControlCarpet({
      signalBytes: 0,
      abortBytes: 0,
      lockSectorBytes: LOCK_SECTOR_BYTE_LENGTH,
      headerSlotStrideU32: HEADER_SLOT_STRIDE_U32,
      slotCount,
      headerLayout: "split",
    });

  const toBuffers = (
    half: Omit<LockBuffers, "payload" | "textCompat">,
    payloadSab: LockBuffers["payload"],
  ): LockBuffers =>
    ({
      ...half,
      slots: slotCount,
      payload: payloadSab,
      textCompat: probeLockBufferTextCompat({
        headers: half.headers,
        payload: payloadSab,
      }),
    }) as LockBuffers;

  // Keep the default width valid for Dekker; wider regions are explicit.
  const maxLanes = resolveMaxStealRegionLanes(threads, stealClaim, slotCount);
  const lanes = regionLanes === undefined
    ? resolveStealRegionLanes(threads, slotCount)
    : Math.min(Math.max(1, regionLanes | 0), maxLanes);
  if (slotCount === 64 && stealClaim === "dekker" && lanes < 2) {
    throw new RangeError("64-slot Dekker locks need stealRegionLanes >= 2");
  }
  const resolvedSingleClaimMicroseconds = resolveStealSingleClaimMicroseconds(
    singleClaimMicroseconds,
  );

  const resolvedAbortSignalCapacity = resolveAbortSignalCapacity(
    abortSignalCapacity,
  );
  const processMemory: ProcessStealMemoryLayout | undefined =
    processWorker === undefined ? undefined : createProcessStealMemoryLayout({
      threads,
      slots: slotCount,
      signalBytes: processWorker.signalBytes,
      abortBytes: usesAbortSignal === true
        ? abortSignalByteLength(resolvedAbortSignalCapacity)
        : 0,
      abortSignalMax: usesAbortSignal === true
        ? resolvedAbortSignalCapacity
        : undefined,
      payloadBytes: payloadConfig.payloadMaxByteLength,
      sharedMemory: processWorker.sharedMemory,
    });

  const submitBuffers = processMemory === undefined
    ? (() => {
      const submitCarpet = carpet();
      return toBuffers(submitCarpet.lock, makePayload());
    })()
    : toBuffers(
      processMemory.workers[0]!.controlLayout.lock,
      processMemory.workers[0]!.lockPayload,
    );
  const hostSubmitLock = lock2({
    slots: slotCount,
    headers: submitBuffers.headers,
    headerSlotStrideU32: submitBuffers.headerSlotStrideU32,
    LockBoundSector: submitBuffers.lockSector,
    payload: submitBuffers.payload,
    payloadSector: submitBuffers.payloadSector,
    payloadConfig,
    textCompat: submitBuffers.textCompat,
    consumers: threads,
    regionLanes: lanes,
    stealClaim,
    processBoundary: processMemory !== undefined,
    // Shared arguments are opt-in because the receiving task may outlive the
    // borrowed region.
    sharedReturn: sharedArgs === true,
  });

  const returnBuffers: LockBuffers[] = [];
  const hostReturnLocks: ReturnType<typeof lock2>[] = [];
  for (let i = 0; i < threads; i++) {
    const buffers = processMemory === undefined
      ? toBuffers(carpet().returnLock, makePayload())
      : toBuffers(
        processMemory.workers[i]!.controlLayout.returnLock,
        processMemory.workers[i]!.returnPayload,
      );
    returnBuffers.push(buffers);
    hostReturnLocks.push(lock2({
      slots: slotCount,
      headers: buffers.headers,
      headerSlotStrideU32: buffers.headerSlotStrideU32,
      LockBoundSector: buffers.lockSector,
      payload: buffers.payload,
      payloadSector: buffers.payloadSector,
      payloadConfig,
      textCompat: buffers.textCompat,
      processBoundary: processMemory !== undefined,
    }));
  }

  // Abort-aware tasks can execute on any claimant, so all workers and the
  // pool-global queue must observe one bitmap. Per-lane abort buffers would
  // encode an id from one allocator and test it against another lane's bits.
  const abortSignalSAB = usesAbortSignal === true
    ? processMemory?.workers[0]?.controlLayout.abortSignals ??
      createSharedArrayBuffer(
        abortSignalByteLength(resolvedAbortSignalCapacity),
      )
    : undefined;
  const abortSignals = abortSignalSAB === undefined
    ? undefined
    : signalAbortFactory({
      sab: abortSignalSAB,
      maxSignals: resolvedAbortSignalCapacity,
    });

  const sharedQueue = createHostTxQueue({
    lock: hostSubmitLock,
    returnLock: hostReturnLocks[0]!,
    extraReturnLocks: hostReturnLocks.slice(1),
    abortSignals,
  });

  return {
    submitBuffers,
    returnBuffers,
    hostSubmitLock,
    hostReturnLocks,
    sharedQueue,
    regionLanes: lanes,
    stealClaim,
    singleClaimMicroseconds: resolvedSingleClaimMicroseconds,
    processMemory,
    abortSignalSAB,
    abortSignalMax: processMemory?.abortSignalMax ??
      (abortSignalSAB === undefined ? undefined : resolvedAbortSignalCapacity),
  };
};

export const spawnWorkerContext = ({
  list,
  ids,
  names,
  sab,
  thread,
  debug,
  debugEpoch,
  hostDebug,
  totalNumberOfThread,
  workerCount,
  source,
  at,
  workerOptions,
  workerExecArgv,
  requestedExecArgv,
  permission,
  host,
  payload,
  sharedBytesEnabled,
  abortSignalCapacity,
  usesAbortSignal,
  sharedChannelHandler,
  denoCompletionDoorbell,
  stealPool,
  unravelShared,
}: {
  list: string[];
  ids: number[];
  names: string[];
  at: number[];
  sab?: Sab;
  thread: number;
  debug?: DebugOptions;
  debugEpoch?: number;
  hostDebug?: (message: string) => void;
  totalNumberOfThread: number;
  /**
   * Workers only, excluding any host inline lane. Drives the spin policy:
   * the inliner runs on the host thread and never spins, so counting it
   * would strip a one-worker pool of the budget it should keep.
   */
  workerCount?: number;

  source?: string;
  workerOptions?: WorkerSettings;
  workerExecArgv?: string[];
  /** The caller's own `workerExecArgv`, before defaults and filtering. */
  requestedExecArgv?: string[];
  permission?: WorkerData["permission"];
  host?: DispatcherSettings;
  payload?: PayloadBufferOptions;
  sharedBytesEnabled?: boolean;
  abortSignalCapacity?: number;
  usesAbortSignal?: boolean;
  /**
   * When set, this lane keeps its dispatcher state while the pool owns the
   * macro channel that runs all lane checks.
   */
  sharedChannelHandler?: ChannelHandler;
  /** Deno-only native callback shared by every thread worker in this pool. */
  denoCompletionDoorbell?: DenoCompletionDoorbell;
  /** maxAwaitingTasks: "auto" pool-wide cold clock and estimates. */
  unravelShared?: SharedArrayBuffer;
  /**
   * Work-stealing wiring. When present the submit region, both host-side locks
   * and the pending registry are owned by `createPool` and shared: every worker
   * claims from one request region, and the host demultiplexes responses by
   * task id. This lane only contributes its private return region and its
   * worker. The dispatcher is owned by the pool too, so none is built here.
   */
  stealPool?: {
    submitBuffers: LockBuffers;
    returnBuffers: LockBuffers;
    hostSubmitLock: ReturnType<typeof lock2>;
    hostReturnLock: ReturnType<typeof lock2>;
    sharedQueue: ReturnType<typeof createHostTxQueue>;
    consumers: number;
    consumerId: number;
    regionLanes: number;
    stealClaim?: StealClaimDiscipline;
    singleClaimMicroseconds?: number;
    awaitingCounts?: SharedArrayBuffer;
    abortSignalSAB?: LockBuffers["headers"];
    abortSignalMax?: number;
    processMemory?: ProcessStealMemoryLayout;
  };
}) => {
  if (workerOptions?.runtime === "compiled") {
    return spawnCompiledWorkerContext({
      list,
      names,
      workerOptions,
      hostDebug,
      abortSignalCapacity,
      usesAbortSignal,
    });
  }

  const tsFileUrl = new URL(import.meta.url);
  const poliWorker = RUNTIME_WORKER;
  const resolvedWorkerOptions = serializeWorkerBootstrapData(
    withDefaultWorkerTimers(workerOptions, workerCount ?? totalNumberOfThread),
  );
  const useProcessWorkerRuntime = resolvedWorkerOptions.runtime === "process";
  const canUseDenoCompletionDoorbell = !useProcessWorkerRuntime &&
    denoCompletionDoorbell !== undefined;
  const processWorkerRuntime = useProcessWorkerRuntime
    ? readProcessWorkerRuntime(resolvedWorkerOptions)
    : undefined;
  const processWorkerCommandPrefix = useProcessWorkerRuntime
    ? readProcessWorkerCommandPrefix(resolvedWorkerOptions)
    : undefined;
  const canUseProcessCompletionDoorbell = useProcessWorkerRuntime &&
    host?.doorbell !== false &&
    processWorkerUsesIpc({
      processRuntime: processWorkerRuntime,
      commandPrefix: processWorkerCommandPrefix,
    });
  const processSharedMemorySettings = useProcessWorkerRuntime
    ? readProcessSharedMemorySettings(resolvedWorkerOptions)
    : undefined;

  if (!useProcessWorkerRuntime && typeof poliWorker !== "function") {
    throw new Error("Worker is not available in this runtime");
  }
  // Without this the failure is a `ReferenceError` from whichever module
  // happens to allocate first.
  if (IS_BROWSER && typeof SharedArrayBuffer !== "function") {
    throw new Error(
      "SharedArrayBuffer is unavailable: serve the page cross-origin isolated " +
        "(Cross-Origin-Opener-Policy: same-origin, " +
        "Cross-Origin-Embedder-Policy: require-corp).",
    );
  }
  const WorkerCtor = poliWorker as NonNullable<typeof poliWorker>;

  // Lock buffers must be shared between host and worker.
  const sanitizeBytes = sanitizePositiveInteger;
  const basePayloadConfig = resolvePayloadBufferOptions({
    options: payload,
  });
  const resolvedPayloadConfig = useProcessWorkerRuntime
    ? withFixedPayloadConfig(basePayloadConfig)
    : basePayloadConfig;
  const resolvedAbortSignalCapacity = resolveAbortSignalCapacity(
    abortSignalCapacity,
  );
  const requestedSignalBytes = sanitizeBytes(sab?.size);
  const slotCount = assertLockSlotCount(host?.slots ?? LockBound.slots, "host.slots");
  const externalSignalSab = sab?.sharedSab;
  if (useProcessWorkerRuntime && externalSignalSab != null) {
    throw new Error(
      "process worker runtime cannot use an external signal buffer",
    );
  }
  const signalBytes = Math.max(
    TRANSPORT_SIGNAL_BYTES,
    requestedSignalBytes ?? TRANSPORT_SIGNAL_BYTES,
  );
  const abortBytes = stealPool === undefined && usesAbortSignal === true
    ? abortSignalByteLength(resolvedAbortSignalCapacity)
    : 0;
  // Stealing process workers use their slice of the pool-wide mapping.
  const stealProcessMemory = stealPool?.processMemory;
  const processWorkerMemory = !useProcessWorkerRuntime
    ? undefined
    : stealProcessMemory === undefined
    ? createProcessWorkerMemoryLayout({
      slots: slotCount,
      signalBytes,
      abortBytes,
      payloadBytes: resolvedPayloadConfig.payloadMaxByteLength,
      thread,
      sharedMemory: processSharedMemorySettings!,
    })
    : stealProcessMemory.workers[thread] ??
      (() => {
        throw new RangeError(
          `stealing process pool has no shared-memory slice for worker ${thread}`,
        );
      })();
  const processSharedMemory = processWorkerMemory === undefined
    ? createProcessSharedMemoryAllocator(debug)
    : undefined;
  const createControlBuffer = processSharedMemory?.createBuffer ??
    createWasmSharedArrayBuffer;
  const createPayloadBuffer = processSharedMemory?.createBuffer;
  const makePayloadBuffer = () =>
    createPayloadBuffer
      // Process-shared buffers are fixed-size.
      ? createPayloadBuffer(resolvedPayloadConfig.payloadMaxByteLength)
      : resolvedPayloadConfig.mode === "growable"
      ? createSharedArrayBuffer(
        resolvedPayloadConfig.payloadInitialBytes,
        resolvedPayloadConfig.payloadMaxByteLength,
      )
      : createSharedArrayBuffer(resolvedPayloadConfig.payloadInitialBytes);

  const makeLockControlLayout = () => {
    // Place hot control words first; keep headers contiguous and the abort bitmap
    // at the tail.
    return createLockControlCarpet({
      signalBytes,
      abortBytes,
      lockSectorBytes: LOCK_SECTOR_BYTE_LENGTH,
      headerSlotStrideU32: HEADER_SLOT_STRIDE_U32,
      slotCount,
      headerLayout: "split",
      createBuffer: createControlBuffer,
    });
  };

  const controlLayout = processWorkerMemory?.controlLayout ??
    makeLockControlLayout();
  const lockPayload = processWorkerMemory?.lockPayload ?? makePayloadBuffer();
  const lockBuffers: LockBuffers = stealPool?.submitBuffers ?? {
    ...controlLayout.lock,
    slots: slotCount,
    payload: lockPayload,
    textCompat: probeLockBufferTextCompat({
      headers: controlLayout.lock.headers,
      payload: lockPayload,
    }),
  };
  const returnPayload = processWorkerMemory?.returnPayload ??
    makePayloadBuffer();
  const returnLockBuffers: LockBuffers = stealPool?.returnBuffers ?? {
    ...controlLayout.returnLock,
    slots: slotCount,
    payload: returnPayload,
    textCompat: probeLockBufferTextCompat({
      headers: controlLayout.returnLock.headers,
      payload: returnPayload,
    }),
  };

  const lock = stealPool?.hostSubmitLock ?? lock2({
    slots: lockBuffers.slots,
    headers: lockBuffers.headers,
    headerSlotStrideU32: lockBuffers.headerSlotStrideU32,
    LockBoundSector: lockBuffers.lockSector,
    payload: lockBuffers.payload,
    payloadSector: lockBuffers.payloadSector,
    payloadConfig: resolvedPayloadConfig,
    textCompat: lockBuffers.textCompat,
    processBoundary: useProcessWorkerRuntime,
  });
  const returnLock = stealPool?.hostReturnLock ?? lock2({
    slots: returnLockBuffers.slots,
    headers: returnLockBuffers.headers,
    headerSlotStrideU32: returnLockBuffers.headerSlotStrideU32,
    LockBoundSector: returnLockBuffers.lockSector,
    payload: returnLockBuffers.payload,
    payloadSector: returnLockBuffers.payloadSector,
    payloadConfig: resolvedPayloadConfig,
    textCompat: returnLockBuffers.textCompat,
    processBoundary: useProcessWorkerRuntime,
  });
  const abortSignalSAB = stealPool?.abortSignalSAB ??
    (usesAbortSignal === true ? controlLayout.abortSignals : undefined);
  const abortSignals = abortSignalSAB && stealPool === undefined
    ? signalAbortFactory({
      sab: abortSignalSAB,
      maxSignals: resolvedAbortSignalCapacity,
    })
    : undefined;

  const signals = createSharedMemoryTransport({
    sabObject: externalSignalSab == null
      ? {
        size: requestedSignalBytes,
        sharedSab: controlLayout.signals,
      }
      : sab,
    isMain: true,
    thread,
  });
  const signalBox = signals;
  const nativeSignal = createProcessWorkerNativeSignal({
    processRuntime: processWorkerRuntime,
    signal: signalBox.opView,
    thread,
  });
  const nativeNotifySignal = nativeSignal?.notify;

  const queue = stealPool?.sharedQueue ?? createHostTxQueue({
    lock,
    returnLock,
    abortSignals,
  });

  const {
    enqueue,
    rejectAll,
    txIdle,
  } = queue;
  const thisSignal = signalBox.opView;
  const a_add = Atomics.add;
  const a_load = Atomics.load;
  const a_notify = Atomics.notify;
  const canNotifySignal = thisSignal.buffer instanceof SharedArrayBuffer;
  const nativeWake = nativeNotifySignal ??
    (canNotifySignal ? (() => a_notify(thisSignal, 0, 1)) : undefined);

  const processAsyncPark = processWorkerUsesIpc({
    processRuntime: processWorkerRuntime,
    commandPrefix: processWorkerCommandPrefix,
  });
  const notifySignal = nativeWake;
  const ringAsyncWorker = () => {
    const status = a_load(signalBox.rxStatus, 0);
    if ((status === 2 || status === 3) &&
      Atomics.compareExchange(signalBox.rxStatus, 0, status, 1) === status) {
      worker.postMessage?.(PROCESS_WORKER_WAKE);
    }
  };

  const wakeAsyncLane = () => {
    a_add(thisSignal, 0, 1);
    notifySignal?.();
    ringAsyncWorker();
  };

  const laneWake = () => {
    if (a_load(signalBox.rxStatus, 0) === 0) {
      a_add(thisSignal, 0, 1);
      notifySignal?.();
    }
  };
  const wakeProcessLane = () => {
    const status = a_load(signalBox.rxStatus, 0);
    if (status === 0) {
      a_add(thisSignal, 0, 1);
      notifySignal?.();
    } else if (status === 2) {
      wakeAsyncLane();
    }
  };
  // Shared-submit pools ring on each publication. Claim the parked state so
  // a burst sends one futex wake while a child is still waiting for CPU.
  // Private dispatchers already coalesce sends via check.isRunning.
  const wakeNativeLane = () => {
    if (a_load(signalBox.rxStatus, 0) === 0 &&
      Atomics.compareExchange(signalBox.rxStatus, 0, 0, 1) === 0) {
      a_add(thisSignal, 0, 1);
      notifySignal?.();
    }
  };
  const syncPublicWake = processAsyncPark && nativeNotifySignal !== undefined &&
    (stealPool?.consumers ?? 0) > 1 ? wakeNativeLane : laneWake;

  let processAsyncActive = false;
  let asyncStateChanged: ((active: boolean) => void) | undefined;
  let asyncWorkBlocked: (() => void) | undefined;
  let syncDispatchSend: (() => void) | undefined;
  let asyncDispatchSend: (() => void) | undefined;
  const setProcessAsyncActive = (active: boolean, wakeOnDisable = true) => {
    if (active === processAsyncActive) return;
    processAsyncActive = active;
    if (!active) {
      // Disarm before restoring synchronous callbacks. The worker rechecks
      // this word after publishing its park; wake one already parked as well.
      Atomics.store(signalBox.asyncReady, 0, 0);
      if (wakeOnDisable) ringAsyncWorker();
    }
    if (context.laneWake !== undefined) {
      context.laneWake = active ? wakeProcessLane : syncPublicWake;
    }
    if (stealPool === undefined) {
      setWakeAfterPass?.(active ? wakeProcessLane : undefined);
      if (syncDispatchSend !== undefined && asyncDispatchSend !== undefined) {
        dispatchSend = active ? asyncDispatchSend : syncDispatchSend;
      }
    }
    asyncStateChanged?.(active);
    if (active && processAsyncActive) {
      // Publish readiness only after all wake callbacks have switched. A
      // blocked host leaves the child on its old timer fallback until then.
      Atomics.store(signalBox.asyncReady, 0, 1);
      worker.postMessage?.(PROCESS_WORKER_WAKE);
    }
  };

  let dispatchSend: () => void = () => {};
  const send = () => dispatchSend();

  let channelHandler: ChannelHandler | undefined;
  const ownsChannel = sharedChannelHandler === undefined &&
    stealPool === undefined;
  const ownChannel = sharedChannelHandler ?? new ChannelHandler();
  const threadCanLoadNodeAddons = permission?.enabled !== true ||
      permission.unsafe === true || permission.node.allowAddons === true;
  const useNativeNodeDoorbell = RUNTIME === "node" &&
    !useProcessWorkerRuntime && host?.doorbell !== false &&
    host?.nativeDoorbell === true && threadCanLoadNodeAddons;
  if (
    RUNTIME === "node" && !useProcessWorkerRuntime &&
    host?.doorbell !== false && host?.nativeDoorbell === true &&
    !threadCanLoadNodeAddons
  ) {
    hostDebug?.(
      "native Node doorbell disabled by worker permissions; using the " +
        "portable wake path (set permission.node.allowAddons=true to enable)",
    );
  }
  // Create the Node doorbell before bootstrapping the worker.
  let nodeCompletionWake: (() => void) | undefined;
  const nodeCompletionDoorbell = useNativeNodeDoorbell
    ? createNodeCompletionDoorbell(() => nodeCompletionWake?.())
    : undefined;
  const canUseNodeCompletionDoorbell = nodeCompletionDoorbell !== undefined;
  // A stealing pool has one dispatcher for its shared queue.
  const {
    check: dispatcherCheck,
    wakeCompletion: directCompletionWake,
    setWakeAfterPass,
  } = stealPool !== undefined
    ? { check: undefined, wakeCompletion: undefined, setWakeAfterPass: undefined }
    : hostDispatcherLoop({
      signalBox,
      queue,
      channelHandler: ownChannel,
      dispatcherOptions: host,
      notifySignal,
      crossProcess: useProcessWorkerRuntime,
      nativeCompletionDoorbell: canUseDenoCompletionDoorbell ||
        canUseNodeCompletionDoorbell,
      processCompletionDoorbell: canUseProcessCompletionDoorbell,
    });
  if (canUseDenoCompletionDoorbell && dispatcherCheck !== undefined) {
    denoCompletionDoorbell.listen(thread, directCompletionWake!);
  }
  nodeCompletionWake = directCompletionWake;
  let processCompletionWake = directCompletionWake;
  if (ownsChannel && dispatcherCheck !== undefined) {
    ownChannel.open(dispatcherCheck);
    channelHandler = ownChannel;
    syncDispatchSend = () => {
      if (dispatcherCheck.isRunning === true) return;
      dispatcherCheck.isRunning = true;
      queueMicrotask(dispatcherCheck);
      laneWake();
    };
    asyncDispatchSend = () => {
      if (dispatcherCheck.isRunning !== true) {
        dispatcherCheck.isRunning = true;
        queueMicrotask(dispatcherCheck);
      }
      // The host may be publishing a long synchronous burst, so don't rely
      // on its dispatcher microtask to ring an event-loop-parked child.
      wakeProcessLane();
    };
    dispatchSend = syncDispatchSend;
  }

  let worker: SpawnedWorker;

  const workerUrl = source ?? tsFileUrl;
  const workerMode = useProcessWorkerRuntime
    ? "process"
    : HAS_NODE_WORKER_THREADS
    ? "worker_threads"
    : "worker";
  hostDebug?.(
    `worker thread=${thread} mode=${workerMode}` +
      `${processWorkerRuntime ? ` runtime=${processWorkerRuntime}` : ""}` +
      ` url=${String(workerUrl)}`,
  );
  const workerDataPayload = {
    sab: signals.sab,
    abortSignalSAB,
    abortSignalMax: stealPool?.abortSignalMax ??
      (usesAbortSignal === true ? resolvedAbortSignalCapacity : undefined),
    list,
    ids,
    names,
    at,
    thread,
    debug,
    debugEpoch,
    workerOptions: resolvedWorkerOptions,
    totalNumberOfThread,
    startAt: signalBox.startAt,
    lock: lockBuffers,
    returnLock: returnLockBuffers,
    payloadConfig: resolvedPayloadConfig,
    sharedReturn: sharedBytesEnabled === true,
    permission,
    // Select the completion doorbell supported by the worker runtime.
    notifyOnHostPublish: host?.doorbell !== false &&
      (
        canUseProcessCompletionDoorbell ||
        canUseNodeCompletionDoorbell ||
        (!useProcessWorkerRuntime &&
          (RUNTIME === "bun" || RUNTIME === "node" ||
            RUNTIME === "andromeda") &&
          typeof Atomics.waitAsync === "function")
      ),
    processCompletionDoorbell: canUseProcessCompletionDoorbell,
    processAsyncPark,
    processNativeWait: useProcessWorkerRuntime
      ? nativeNotifySignal !== undefined
      : undefined,
    processWakeSemaphore: nativeSignal?.wakeSemaphore,
    denoCompletionDoorbell: canUseDenoCompletionDoorbell
      ? denoCompletionDoorbell.pointer
      : undefined,
    nodeCompletionDoorbell: canUseNodeCompletionDoorbell
      ? nodeCompletionDoorbell.pointer
      : undefined,
    steal: stealPool === undefined ? undefined : {
      consumers: stealPool.consumers,
      consumerId: stealPool.consumerId,
      regionLanes: stealPool.regionLanes,
      claim: stealPool.stealClaim,
      singleClaimMicroseconds: stealPool.singleClaimMicroseconds,
      awaitingCounts: stealPool.awaitingCounts,
    },
    unravelShared,
  } as WorkerData;
  const baseWorkerOptions = {
    //@ts-ignore Reason
    type: "module",
    //@ts-ignore
    workerData: workerDataPayload,
  } as {
    type: "module";
    workerData: WorkerData;
    execArgv?: string[];
  };
  const withExecArgv = workerExecArgv && workerExecArgv.length > 0
    ? { ...baseWorkerOptions, execArgv: workerExecArgv }
    : baseWorkerOptions;
  const requiredNodePermissionFlags = RUNTIME === "node" &&
      permission?.enabled === true &&
      permission.unsafe !== true
    ? permission.node.flags.filter(isNodePermissionExecFlag)
    : [];
  if (processWorkerMemory !== undefined) {
    try {
      worker = spawnProcessWorker({
        workerUrl,
        bootPayload: toProcessWorkerBootPayload(
          workerDataPayload,
          processWorkerMemory,
        ),
        memory: processWorkerMemory,
        processRuntime: processWorkerRuntime!,
        commandPrefix: processWorkerCommandPrefix,
        permission,
      });
    } catch (error) {
      nativeSignal?.close();
      throw error;
    }
  } else if (HAS_NODE_WORKER_THREADS) {
    try {
      // The flags the worker actually started with.
      let appliedExecArgv: string[] | undefined;
      try {
        worker = new WorkerCtor(workerUrl, withExecArgv) as RuntimeWorkerLike;
        appliedExecArgv = withExecArgv.execArgv;
      } catch (error) {
        if (
          (error as { code?: string })?.code === "ERR_WORKER_INVALID_EXEC_ARGV"
        ) {
          const fallbackExecArgv = toWorkerSafeExecArgv(withExecArgv.execArgv);
          const missingPermissionFlags = requiredNodePermissionFlags.filter(
            (flag) => !fallbackExecArgv?.includes(flag),
          );
          if (missingPermissionFlags.length > 0) {
            throw new Error(
              "Node rejected the permission flags required by Knitting's " +
                `thread worker policy (${missingPermissionFlags.join(", ")}). ` +
                "Refusing to retry without them.",
            );
          }
          if (fallbackExecArgv && fallbackExecArgv.length > 0) {
            try {
              worker = new WorkerCtor(
                workerUrl,
                { ...baseWorkerOptions, execArgv: fallbackExecArgv },
              ) as RuntimeWorkerLike;
              appliedExecArgv = fallbackExecArgv;
            } catch (fallbackError) {
              if (requiredNodePermissionFlags.length > 0) {
                throw new Error(
                  "Node could not start a thread worker with Knitting's " +
                    "permission policy. Refusing to start it without those " +
                    `permissions. ${String(fallbackError)}`,
                );
              }
              if (
                (fallbackError as { code?: string })?.code ===
                "ERR_WORKER_INVALID_EXEC_ARGV"
              ) {
                worker = new WorkerCtor(
                  workerUrl,
                  baseWorkerOptions,
                ) as RuntimeWorkerLike;
              } else {
                throw fallbackError;
              }
            }
          } else if (requiredNodePermissionFlags.length > 0) {
            throw new Error(
              "Node rejected the permission flags required by Knitting's " +
                "thread worker policy. Refusing to start the worker without " +
                "those permissions.",
            );
          } else {
            worker = new WorkerCtor(
              workerUrl,
              baseWorkerOptions,
            ) as RuntimeWorkerLike;
          }
        } else {
          throw error;
        }
      }
      warnDroppedWorkerExecArgv(requestedExecArgv, appliedExecArgv);
    } catch (error) {
      nodeCompletionDoorbell?.close();
      throw error;
    }
  } else {
    worker = new WorkerCtor(
      workerUrl,
      {
        type: "module",
      },
    ) as RuntimeWorkerLike;
    worker.postMessage?.(workerDataPayload);
  }

  let closedReason: string | undefined;
  // A worker that exits because the host asked it to stop is a closed thread,
  // not a crash. The stop is acknowledged in shared memory before the worker
  // unwinds, so on a slow host the `exit` event can land ahead of `kills()`
  // and label an orderly shutdown "Worker exited with code 0".
  let stopRequested = false;
  const deactivateStealConsumer = () => {
    stealPool?.hostSubmitLock.deactivateStealConsumer(
      stealPool.consumerId,
    );
  };
  const terminateFailedWorker = () => {
    try {
      worker.unref?.();
      void Promise.resolve(worker.terminate())
        .catch(() => {})
        .finally(deactivateStealConsumer);
    } catch {
      deactivateStealConsumer();
    }
  };
  const markWorkerClosed = (
    code: KnittingErrorCode,
    reason: string,
    cause?: unknown,
  ): void => {
    if (closedReason) return;
    closedReason = reason;
    setProcessAsyncActive(false, false);
    const error = new KnittingError(code, reason, cause);
    if (stealPool !== undefined && stealPool.stealClaim !== "ticket") {
      // Dekker's shared queue outlives one consumer: the surviving workers
      // keep claiming from it, so only the calls in flight are rejected.
      rejectAll(error);
    } else {
      // A lane's own queue has no other consumer, so a call accepted after
      // this point would stay pending forever: close it and reject them all.
      // Under ticket stealing a claimed ticket may be lost at any point
      // between CAS and retirement, so the whole shared registry closes and
      // task-id/slot reuse is prohibited.
      queue.close(error);
    }
    channelHandler?.close();
  };

  const onWorkerMessage = (message: unknown) => {
    if (isProcessCompletionDoorbell(message)) {
      processCompletionWake?.();
      return;
    }
    if (processAsyncPark &&
      (message === PROCESS_WORKER_ASYNC_ACTIVE || message === PROCESS_WORKER_ASYNC_IDLE)) {
      if (!closedReason) setProcessAsyncActive(message === PROCESS_WORKER_ASYNC_ACTIVE);
      return;
    }
    if (processAsyncPark && message === PROCESS_WORKER_ASYNC_DISCONNECTED) {
      if (!closedReason) setProcessAsyncActive(false, false);
      return;
    }
    if (processAsyncPark && message === PROCESS_WORKER_ASYNC_BLOCKED) {
      if (!closedReason) asyncWorkBlocked?.();
      return;
    }
    if (!isWorkerFatalMessage(message)) return;
    markWorkerClosed(
      "WORKER_STARTUP_FAILED",
      `Worker startup failed: ${message[WORKER_FATAL_MESSAGE_KEY]}`,
    );
    terminateFailedWorker();
  };
  const onWorkerError = (error: unknown) => {
    const message = String((error as { message?: unknown })?.message ?? error);
    markWorkerClosed("WORKER_CRASHED", `Worker crashed: ${message}`, error);
    terminateFailedWorker();
  };
  const nodeWorker = worker as unknown as NodeWorkerLike;
  if (typeof nodeWorker.on === "function") {
    nodeWorker.on("message", onWorkerMessage);
    nodeWorker.on("error", onWorkerError);
    nodeWorker.on("exit", (code: unknown) => {
      deactivateStealConsumer();
      nodeCompletionDoorbell?.close();
      nativeSignal?.close();
      if (closedReason !== undefined) return;
      if (stopRequested) {
        markWorkerClosed("THREAD_CLOSED", "Thread closed");
        return;
      }
      const normalized = typeof code === "number" ? code : -1;
      markWorkerClosed(
        "WORKER_EXITED",
        `Worker exited with code ${normalized}`,
      );
    });
  } else {
    const eventWorker = worker as RuntimeWorkerLike & {
      addEventListener?: (
        type: string,
        listener: (
          event: { data?: unknown; error?: unknown; message?: unknown },
        ) => void,
      ) => void;
      onerror?: ((event: unknown) => void) | null;
    };
    if (typeof eventWorker.addEventListener === "function") {
      eventWorker.addEventListener("message", (event) => {
        onWorkerMessage(event?.data);
      });
      eventWorker.addEventListener("error", (event) => {
        onWorkerError(event?.error ?? event?.message ?? event);
      });
    } else {
      eventWorker.onmessage = (event) => {
        onWorkerMessage(event?.data);
      };
      eventWorker.onerror = (event) => {
        onWorkerError(event);
      };
    }
  }

  lock.setPromiseHandler((task: Task, isRejected: boolean, value: unknown) => {
    queue.settlePromisePayload(task, isRejected, value);
    send();
  });

  const call = ({ fnNumber, timeout, abortSignal }: WorkerCall) => {
    const enqueues = enqueue(fnNumber, timeout, abortSignal);

    return (args: Uint8Array) => {
      const pending = enqueues(args);
      send();
      return pending;
    };
  };

  const requestWorkerStop = async (): Promise<boolean> => {
    stopRequested = true;
    const stopView = signalBox.stopView;
    if (stopView === undefined) return true;
    try {
      Atomics.store(stopView, 0, WORKER_STOP.requested);
      // Shutdown must invalidate the worker's current wait token even if it
      // is between checking rxStatus and entering Atomics.wait. laneWake()
      // skips the token bump while the worker still appears awake, which can
      // otherwise leave a just-starting Andromeda worker parked after stop.
      a_add(signalBox.opView, 0, 1);
      notifySignal?.();
      if (processAsyncPark) worker.postMessage?.(PROCESS_WORKER_WAKE);
    } catch {
      return false;
    }
    if (!WORKER_STOP_NEEDS_ACK) return true;
    const deadline = Date.now() + WORKER_STOP_ACK_TIMEOUT_MS;
    while (Atomics.load(stopView, 0) !== WORKER_STOP.acknowledged) {
      if (Date.now() >= deadline) return false;
      await new Promise((resolve) => setTimeout(resolve, 1));
    }
    return true;
  };

  const context: WorkerContext & {
    lock: ReturnType<typeof lock2>;
    processSharedMemoryBackings?: readonly ProcessSharedMemoryBacking[];
    dispatcherCheck?: DispatcherCheck;
    laneWake?: () => void;
    laneAwake?: () => boolean;
    laneClaimable?: () => boolean;
    bindAsyncWake?: (fn: () => void) => void;
    bindAsyncState?: (fn: (active: boolean) => void) => void;
    bindSend?: (fn: () => void) => void;
    bindCompletionWake?: (fn: () => void) => void;
    processCompletionDoorbell?: boolean;
    nodeCompletionDoorbell?: boolean;
  } = {
    txIdle,
    call,
    requestStop: requestWorkerStop,
    kills: async () => {
      markWorkerClosed("THREAD_CLOSED", "Thread closed");
      // Process workers must exit before their shared memory is unmapped.
      const awaitExit = processWorkerMemory !== undefined;
      const termination = terminateWorkerQuietly(worker, awaitExit);
      if (awaitExit) await termination;
      nativeSignal?.close();
      cleanupProcessWorkerMemoryQuietly(processWorkerMemory);
    },
    lock,
    processSharedMemoryBackings: processSharedMemory?.backings,
    dispatcherCheck,
    laneWake: sharedChannelHandler !== undefined || stealPool !== undefined
      ? syncPublicWake
      : undefined,
    laneAwake: stealPool !== undefined
      ? () => a_load(signalBox.rxStatus, 0) === 1
      : undefined,
    laneClaimable: processAsyncPark && stealPool !== undefined
      ? () => {
        const status = a_load(signalBox.rxStatus, 0);
        return status === 0 || status === 2;
      }
      : undefined,
    bindAsyncWake: processAsyncPark && stealPool !== undefined
      ? (fn) => { asyncWorkBlocked = fn; }
      : undefined,
    bindAsyncState: processAsyncPark
      ? (fn) => {
        asyncStateChanged = fn;
        if (processAsyncActive) fn(true);
      }
      : undefined,
    bindSend: sharedChannelHandler !== undefined || stealPool !== undefined
      ? ((fn: () => void) => void (dispatchSend = fn))
      : undefined,
    bindCompletionWake: (canUseProcessCompletionDoorbell ||
        canUseNodeCompletionDoorbell) &&
        stealPool !== undefined
      ? ((fn: () => void) => {
        processCompletionWake = fn;
        nodeCompletionWake = fn;
      })
      : undefined,
    processCompletionDoorbell: canUseProcessCompletionDoorbell,
    nodeCompletionDoorbell: canUseNodeCompletionDoorbell,
  };

  return context;
};

export type CreateContext = WorkerContext;
