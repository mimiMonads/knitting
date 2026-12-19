import { endpointSymbol } from "./common/task-symbol.ts";
import type {
  Envelope,
  EnvelopeBody,
  EnvelopeHeader,
} from "./common/envelope.ts";
import type {
  LockBufferTextCompat,
  SharedBufferTextCompat,
} from "./common/shared-buffer-text.ts";
import type {
  SharedBufferRegion,
  SharedBufferSource,
} from "./common/shared-buffer-region.ts";
import type {
  PayloadBufferMode,
  PayloadBufferOptions,
} from "./memory/payload-config.ts";
import type {
  PermissionProtocol,
  PermissionProtocolInput,
  ResolvedPermissionProtocol,
} from "./permission/protocol.ts";
type WorkerCall = {
  fnNumber: number;
  timeout?: TaskTimeout;
  abortSignal?: AbortSignalOption;
};

type WorkerInvoke = (args: Uint8Array) => Promise<unknown>;

interface WorkerContext {
  txIdle(): boolean;
  call(descriptor: WorkerCall): WorkerInvoke;
  /** Ask the worker to leave its dispatch loop before termination. */
  requestStop?(): Promise<boolean>;
  kills(): Promise<void>;
}

type CreateContext = WorkerContext;

type WorkerData = {
  sab: SharedBufferSource;
  abortSignalSAB?: SharedBufferSource;
  abortSignalMax?: number;
  list: string[];
  ids: number[];
  names: string[];
  thread: number;
  totalNumberOfThread: number;
  debug?: DebugOptions;
  /**
   * Host's debug zero as `performance.timeOrigin + performance.now()` (Unix
   * epoch ms), so worker debug clocks line up with the host's. Set only when
   * debug is requested.
   */
  debugEpoch?: number;
  startAt: number;
  workerOptions?: WorkerSettings;
  at: number[];
  lock: LockBuffers;
  returnLock: LockBuffers;
  payloadConfig?: PayloadBufferOptions;
  /** Enable borrowed returns for this worker's return lane. */
  sharedReturn?: boolean;
  permission?: ResolvedPermissionProtocol;
  /** Whether this host can arm an async completion waiter on the return lock. */
  notifyOnHostPublish?: boolean;
  /** Process-local IPC channel can carry coalesced completion doorbells. */
  processCompletionDoorbell?: boolean;
  /** Host can wake an awaiting process worker over IPC. */
  processAsyncPark?: boolean;
  /** Host has a native notifier matching the process worker's blocking wait. */
  processNativeWait?: boolean;
  /** Windows: named semaphore the host releases to wake this process worker. */
  processWakeSemaphore?: string;
  /** Process-local Deno callback pointer for waking the host completion pump. */
  denoCompletionDoorbell?: bigint;
  /** Process-local Node uv_async handle for waking the host completion pump. */
  nodeCompletionDoorbell?: bigint;
  /** Shared submit lock and private return lock for a stealing worker. */
  steal?: {
    consumers: number;
    consumerId: number;
    regionLanes: number;
    /** Claim discipline; see `DispatcherSettings.stealClaim`. */
    claim?: "dekker" | "ticket";
    /** See `DispatcherSettings.stealSingleClaimMicroseconds`; `0` disables. */
    singleClaimMicroseconds?: number;
    /** maxAwaitingTasks: "auto" only: owner-written per-worker async populations. */
    awaitingCounts?: SharedArrayBuffer;
  };
  /** maxAwaitingTasks: "auto" only: the pool-wide cold clock and W/C estimates. */
  unravelShared?: SharedArrayBuffer;
};

type UnsafeOptions = {
  /** Enable borrowed large returns and the zero-copy `sharedBytes()` path. */
  SharedBytes?: boolean;
  /** Enable borrowed large arguments and `pool.sharedArgBytes()`. */
  SharedArgs?: boolean;
};

type LockBuffers = {
  slots?: 32 | 64;
  headers: SharedBufferSource;
  headerSlotStrideU32?: number;
  lockSector: SharedBufferSource;
  payload: SharedBufferSource;
  payloadSector: SharedBufferSource;
  textCompat?: LockBufferTextCompat;
};

// ──────────────────────────────────────────────────────────────────────────────
// Public API-facing contracts
// ──────────────────────────────────────────────────────────────────────────────

type JSONValue =
  | string
  | number
  | boolean
  | null
  | JSONArray
  | JSONObject;

interface JSONObject {
  [key: string]: JSONValue;
}

interface JSONArray extends Array<JSONValue> {}

type Serializable = string | object | number | boolean | bigint;

type ValidInput =
  | bigint
  | void
  | JSONValue
  | symbol
  | ArrayBuffer
  | Uint8Array
  | Int32Array
  | Float64Array
  | BigInt64Array
  | BigUint64Array
  | DataView
  | Error
  | Date
  | Envelope<EnvelopeHeader, EnvelopeBody>;

type Args = ValidInput | Serializable;

type MaybePromise<T> = T | Promise<T>;

/** Blob payloads are not supported; pass ArrayBuffer/typed arrays instead. */
type NoBlob<T> = T extends Blob ? never : T;

/** Task input may be a direct value or native Promise; thenables are plain values. */
type TaskInput = NoBlob<Args> | Promise<NoBlob<Args>>;

/** Per-call timeout. A number is milliseconds; object form can return a default. */
type TaskTimeout =
  | number
  | {
    time: number;
    maybe?: true;
    default?: unknown;
    error?: unknown;
  };

type BivariantCallback<Args extends unknown[], R> = {
  bivarianceHack(...args: Args): R;
}["bivarianceHack"];

type AbortSignalConfig = {
  readonly hasAborted: true;
};

/** `true` or config injects an abort toolkit as the task's second parameter. */
type AbortSignalOption = true | AbortSignalConfig | undefined;

type AbortSignalMethods<AS extends AbortSignalOption> = AS extends undefined
  ? never
  : {
    hasAborted: () => boolean;
    now: () => number;
  };

type AbortSignalToolkit<AS extends AbortSignalOption> = AbortSignalMethods<AS>;

type TaskFn<
  A extends TaskInput,
  B extends Args,
  AS extends AbortSignalOption = undefined,
> = BivariantCallback<
  AS extends undefined ? [NoBlob<Awaited<A>>]
    : [NoBlob<Awaited<A>>, AbortSignalToolkit<AS>],
  MaybePromise<NoBlob<B>>
>;

type PromiseWithMaybeReject<T> = Promise<T> & {
  reject: (reason?: unknown) => void;
};

type TaskLike<AS extends AbortSignalOption = AbortSignalOption> =
  & {
    readonly f: (...args: any[]) => any;
  }
  & (
    AS extends undefined ? { readonly abortSignal?: undefined }
      : { readonly abortSignal: AS }
  );

type TaskFunctionLike = (...args: any[]) => any;

type Composed<
  A extends TaskInput = Args,
  B extends Args = Args,
  AS extends AbortSignalOption = undefined,
> =
  & FixPoint<A, B, AS>
  & SecondPart;

type tasks = Record<
  string,
  Composed<any, any, any> | TaskFunctionLike
>;

type ComposedWithKey = Composed<any, any, AbortSignalOption> & { name: string };

type PromiseWrapped<
  F extends (...args: any[]) => any,
  AS extends AbortSignalOption = undefined,
> = (
  ...args: PromisifyCallArgs<F, AS>
) => AS extends undefined ? Promise<Awaited<ReturnType<F>>>
  : PromiseWithMaybeReject<Awaited<ReturnType<F>>>;

type PromiseInput<T> = T | Promise<T>;

type PromisifyArgs<T extends unknown[]> = {
  [K in keyof T]: PromiseInput<T[K]>;
};

type NormalizeUndefinedSingleArg<T extends unknown[]> = T extends [undefined]
  ? [] | [undefined]
  : T;

type AbortAwareCallArgs<T extends unknown[]> = T extends
  [...infer Head, AbortSignalToolkit<any>] ? NormalizeUndefinedSingleArg<Head>
  : NormalizeUndefinedSingleArg<T>;

type HostCallArgs<
  F extends (...args: any[]) => any,
  AS extends AbortSignalOption,
> = AS extends undefined ? Parameters<F>
  : AbortAwareCallArgs<Parameters<F>>;

type PromisifyCallArgs<
  F extends (...args: any[]) => any,
  AS extends AbortSignalOption,
> = HostCallArgs<F, AS> extends infer T ? T extends unknown[] ? PromisifyArgs<T>
  : never
  : never;

type TaskCallable<T> = T extends TaskLike<any> ? T["f"]
  : T extends TaskFunctionLike ? T
  : never;

type AbortSignalOfTask<T> = T extends { readonly abortSignal: infer AS }
  ? Extract<AS, AbortSignalOption>
  : undefined;

type FunctionMapType<
  T extends Record<string, TaskLike<any> | TaskFunctionLike>,
> = {
  [K in keyof T]: PromiseWrapped<
    TaskCallable<T[K]>,
    AbortSignalOfTask<T[K]>
  >;
};

interface FixPointBase<
  A extends TaskInput,
  B extends Args,
  AS extends AbortSignalOption = undefined,
> {
  /** Worker function. It receives one value; use a tuple/object for many inputs. */
  readonly f: TaskFn<A, B, AS>;
  /** Soft call timeout. Use `worker.hardTimeoutMs` for runaway CPU walls. */
  readonly timeout?: TaskTimeout;
}

type FixPoint<
  A extends TaskInput,
  B extends Args,
  AS extends AbortSignalOption = undefined,
> =
  & FixPointBase<A, B, AS>
  & (
    AS extends undefined ? { readonly abortSignal?: undefined }
      : { readonly abortSignal: AS }
  );

type ImportTaskOptions<
  A extends TaskInput = void,
  B extends Args = void,
  AS extends AbortSignalOption = undefined,
> = Omit<FixPoint<A, B, AS>, "f"> & {
  /** Module imported by the worker only. Relative paths resolve from caller. */
  readonly href: string;
  /** Plain function export name. Defaults to `"default"`; do not target `task()`. */
  readonly name?: string;
};

type SecondPart = {
  readonly [endpointSymbol]: true;
  readonly id: number;
  /** Logical export order used to match worker tasks before names are known. */
  readonly at: number;
  readonly importedFrom: string;
  /**
   * Imported tasks stay on worker lanes so imports run under worker permissions.
   */
  readonly imported?: boolean;
};

type SingleTaskPool<
  A extends TaskInput = Args,
  B extends Args = Args,
  AS extends AbortSignalOption = undefined,
> = {
  /** Invoke the single task. Arguments may be native Promises. */
  call: PromiseWrapped<TaskFn<A, B, AS>, AS>;
  /** Await worker teardown now. `using` disposes at scope exit without awaiting. */
  shutdown: (delayMs?: number) => Promise<void>;
  /** Starts shutdown at scope exit. Use `shutdown()` when you must await it. */
  [Symbol.dispose]: () => void;
  /** `await using` awaits worker teardown at scope exit. */
  [Symbol.asyncDispose]: () => Promise<void>;
};

type Pool<T extends Record<string, TaskLike<any> | TaskFunctionLike>> = {
  /** Await worker teardown now. `using` disposes at scope exit without awaiting. */
  shutdown: (delayMs?: number) => Promise<void>;
  /** Starts shutdown at scope exit. Use `shutdown()` when you must await it. */
  [Symbol.dispose]: () => void;
  /** `await using` awaits worker teardown at scope exit. */
  [Symbol.asyncDispose]: () => Promise<void>;
  /**
   * Typed task callers. Each call accepts the task input or a native Promise.
   * Thrown errors/rejections reject here as Error objects with cause chains.
   */
  call: FunctionMapType<T>;
  /**
   * Allocate an argument buffer. Borrowed buffers are recycled after 32 later
   * large arguments, so the receiving task must consume them before awaiting.
   */
  sharedArgBytes: (byteLength: number) => Uint8Array;
};

type ReturnFixed<
  A extends TaskInput = undefined,
  B extends Args = undefined,
  AS extends AbortSignalOption = undefined,
> =
  & FixPoint<A, B, AS>
  & SecondPart
  & {
    createPool: (options?: CreatePool) => SingleTaskPool<A, B, AS>;
  };

type External = unknown;

type Inliner = {
  position?: "first" | "last";
  /**
   * Inline tasks per event loop tick.
   * Defaults to 1 when inliner is enabled.
   */
  batchSize?: number;
  /**
   * Minimum in-flight calls before routing can use the inline host lane.
   * Defaults to 1 (inline lane available immediately).
   */
  dispatchThreshold?: number;
};

type BalancerStrategy =
  | "roundRobin"
  | "robinRound"
  | "firstIdle"
  | "randomLane"
  | "firstIdleOrRandom";

type Balancer =
  | BalancerStrategy
  | {
    /**
     * Optional. Defaults to "roundRobin".
     */
    strategy?: BalancerStrategy;
  };

/** Debug namespaces for host setup, worker state, imports, globals, lifecycle, automatic admission, and steal claims. */
type DebugNamespace =
  | "host"
  | "globals"
  | "signals"
  | "imports"
  | "lifecycle"
  | "unravel"
  | "steal";

type DebugFlags = { [Namespace in DebugNamespace]?: boolean };

/** Pass `true` for all debug, or enable namespaces by name. */
type DebugOptions = boolean | DebugFlags;

type WorkerBootstrapContext = {
  readonly thread: number;
  readonly totalNumberOfThread: number;
  readonly runtime: "node" | "deno" | "bun" | "unknown";
};

type WorkerBootstrapFunction<Data = unknown> = (
  data: Data,
  context: WorkerBootstrapContext,
) => MaybePromise<void>;

type WorkerBootstrapOptions<Data = unknown> = {
  /**
   * Module imported inside the worker before task modules are imported.
   * Relative paths are resolved from the `createPool(...)` caller.
   */
  href: string;
  /**
   * Exported bootstrap function name. Defaults to `"default"`.
   */
  name?: string;
  /**
   * Structured data passed to the bootstrap function.
   */
  data?: Data;
};

/** Native worker artifact and on-demand compiler settings. */
type CompiledWorkerOptions = {
  /**
   * Native executable path. Relative paths resolve from the createPool caller.
   * Defaults to the task module path with its extension replaced by `.knt`.
   */
  artifact?: string;
  /**
   * Versioned metadata sidecar. Defaults to `<artifact>.json`.
   */
  manifest?: string;
  /**
   * Build a missing/incompatible artifact, or use `"always"` to rebuild once
   * whenever a pool is created. Defaults to true.
   */
  build?: boolean | "always";
  /**
   * Porffor main executable or checkout. Defaults to PORFFOR_MAIN/PORF, then
   * `porf` on PATH; a pinned compiler is cached locally when none is present.
   */
  compiler?: string;
};

type CompiledWorkerSource =
  | string
  | URL
  | { readonly importedFrom: string };

type CompiledWorkerCheck = {
  /** True only when the executable and compatible manifest both validate. */
  compiled: boolean;
  artifact: string;
  manifest: string;
  reason?: string;
  compiler?: string;
  protocol?: string;
  tasks?: readonly string[];
};

/**
 * Options for maxAwaitingTasks: "auto". A per-worker cap under the population
 * share, with a cold slow start on a pool-wide clock, an Erlang-B ceiling
 * K(W/C) once warm, and a floor(W/C) allowance above the share when
 * continuations are cheap.
 */
type UnravelOptions = {
  /** Independent per-worker resource ceiling, 1–65536; default 256. */
  maxTasks?: number;
  /** Per-worker minimum, 1–maxTasks; default 1. */
  minTasks?: number;
  /** Cold starting cap, minTasks–maxTasks; default 2 clamped to those bounds. */
  initialTasks?: number;
  /**
   * Cold cap multiplier per tick of pool-wide time without an awaited
   * settle; an integer of at least 2, default 2. 0 disables the slow start
   * and admits the population share at once.
   */
  growth?: number;
  /** Cold growth period and cumulative idle time per warm probe, in ms; default 1. */
  tickMs?: number;
  /** Erlang-B model idle-probability target; default .01. */
  epsilon?: number;
  /** Cap the share at K(W/C) once warm; default true. */
  ceiling?: boolean;
  /** Allow floor(W/C) above the share once warm; default true. */
  floor?: boolean;
};

type WorkerSettings = {
  resolveAfterFinishingAll?: true;
  /**
   * Maximum number of unresolved async tasks each worker runs at once; unset
   * is unlimited. Under stealing, a worker at this limit leaves queued work in
   * the shared region and claims only as many tasks as it can start, so the
   * continuations of in-flight tasks cannot pile up on one worker.
   *
   * A task that waits on another task, or on a long-lived event such as an
   * abort, holds its slot until it settles: with every slot held that way,
   * queued tasks cannot start.
   *
   * "auto" (experimental) sizes the cap per worker; see `unravel`.
   */
  maxAwaitingTasks?: number | "auto";
  /**
   * Experimental automatic admission for maxAwaitingTasks: "auto". Requires
   * Node/Bun thread workers with a fine-grained busy clock (on Bun:
   * clock_gettime through bun:ffi on Linux, threadCpuUsage() on macOS). It estimates
   * wait-to-CPU (W/C) pool-wide from each worker's idle and busy time, and
   * refills on every async settle. Configured task timeouts are unsupported:
   * timeout wrappers may settle before the underlying execution finishes.
   */
  unravel?: UnravelOptions;
  /**
   * Privileged async worker hook that runs once before task modules import.
   * Use it to shape the worker environment before user task code loads.
   */
  bootstrap?: WorkerBootstrapOptions;
  /**
   * Experimental worker runtime.
   * "thread" uses Worker/worker_threads. "process" spawns another JavaScript
   * runtime, useful for process isolation, bwrap, and containers. "compiled"
   * validates and runs a `.knt` native worker, building it on first use.
   */
  runtime?: "thread" | "process" | "compiled";
  /** Artifact settings used when runtime is "compiled". */
  compiled?: CompiledWorkerOptions;
  /**
   * Runtime executable for process workers. Standalone `"porffor"` selects the
   * compiled backend and rebuilds once per pool; with `runtime: "compiled"` it
   * reuses the validated artifact.
   */
  processRuntime?: "bun" | "deno" | "node" | "porffor";
  /**
   * Command argv to prepend before the process worker runtime command.
   * Useful for wrappers such as systemd-run, cgexec, nice, taskset, or
   * docker. Knitting appends the runtime command after this prefix.
   *
   * Example:
   * ["systemd-run", "--scope", "-p", "MemoryMax=500M", "-p", "CPUQuota=25%"]
   *
   * With containers, use processSharedMemory: "named", share the IPC
   * namespace, mount the worker files at the same path, and forward
   * KNITTING_PROCESS_WORKER plus KNITTING_PROCESS_WORKER_BOOT.
   */
  processCommandPrefix?: string[];
  /**
   * How process workers discover their shared-memory control channel.
   *
   * "inherit" keeps the POSIX fd-inheritance path. "named" creates an
   * OS-named shared-memory object that wrappers such as containers can reopen
   * by name when they share the same IPC namespace. Deno-hosted pools and
   * Windows use a named mapping automatically.
   */
  processSharedMemory?: ProcessSharedMemoryMode | ProcessSharedMemorySettings;
  timers?: WorkerTimers;
  /**
   * Hard task execution timeout in milliseconds.
   * When exceeded, the pool is force-shutdown to stop runaway CPU tasks.
   */
  hardTimeoutMs?: number;
};

type ProcessSharedMemoryMode = "inherit" | "named";

type ProcessSharedMemorySettings = {
  mode?: ProcessSharedMemoryMode;
  namePrefix?: string;
  unlinkOnShutdown?: boolean;
};

type WorkerTimers = {
  /**
   * Busy-spin budget before parking (microseconds).
   */
  spinMicroseconds?: number;
  /**
   * Idle park timeout in milliseconds. Defaults to 1000 for thread workers
   * and Node-hosted Node process workers; 1 for other process workers.
   * Process workers with a timeout above 1 use up to 50 short wait attempts
   * after progress before returning to this timeout.
   * Node process workers use native cross-process wakes when both sides can
   * load the addon; otherwise they poll at intervals capped at 1ms. On
   * Windows that wake is a named semaphore; an addon without it also polls
   * at 1ms.
   */
  parkMs?: number;
  /**
   * Atomics.pause duration during spin (nanoseconds).
   * Set to 0 (or less) to disable pause calls.
   */
  pauseNanoseconds?: number;
};

type DispatcherSettings = {
  /** Task slots per request and return lane. Default: 32; 64 uses both halves. */
  slots?: 32 | 64;
  /** Number of immediate notify loops before backoff starts. */
  stallFreeLoops?: number;
  /**
   * Max backoff delay (milliseconds).
   */
  maxBackoffMs?: number;
  /**
   * Use a completion doorbell when supported. Deno uses a thread-safe FFI
   * callback; process and compiled workers use their own completion transport.
   */
  doorbell?: boolean;
  /** Use Node's native `uv_async_t` completion bridge when available. */
  nativeDoorbell?: boolean;
  /**
   * Host dispatcher topology.
   * - `"per-thread"`: each worker owns its dispatcher and macro channel.
   * - `"serial-channel"`: each worker keeps its own dispatcher check state, but
   *   one shared channel runs all lane checks from first to last.
   *
   * Used by private-lane pools. Its experimental default is `"per-thread"` on
   * Bun or with one worker, otherwise `"serial-channel"` for multi-worker
   * Node/Deno pools. Selecting it explicitly keeps private lanes unless
   * `steal: true` is also explicit. Can also be forced with the
   * `KNITTING_DISPATCHER` env var (`serial-channel` or `per-thread`).
   */
  dispatcher?: "per-thread" | "serial-channel";
  /** Use a shared submit region with private return lanes. */
  steal?: boolean;
  /**
   * Number of lanes claimed per handshake. Use smaller regions for expensive
   * tasks; Dekker requires at least one spare region per live consumer.
   */
  stealRegionLanes?: number;
  /**
   * Ticket stealing only. When a worker's tasks average at least this many
   * microseconds, it claims one task at a time instead of up to
   * `stealRegionLanes`, so a cheap task is not stuck behind an expensive one in
   * the same claimed batch while a peer is idle. Cheaper tasks keep batched
   * claims, which amortise the claim cost. Default: 0 (disabled). Try 20 for
   * mixed workloads where tail latency matters more than peak throughput.
   */
  stealSingleClaimMicroseconds?: number;
  /**
   * Publication-ordered tickets (`"ticket"`, the default) or Dekker regions
   * (`"dekker"`). Unrecognised values are rejected rather than defaulted, so a
   * removed discipline such as `cas-mask` fails at pool creation. Ticket pools
   * reject pending and future calls on worker failure.
   */
  stealClaim?: "dekker" | "ticket";
};

type CreatePool = {
  /** Number of workers. Default: 1. */
  threads?: number;
  /** Add a host inline lane for regular tasks. Imported tasks still use workers. */
  inliner?: Inliner;
  balancer?: Balancer;
  worker?: WorkerSettings;
  /**
   * Payload transport settings. Default dynamic payload cap is about 8 MiB
   * (`payloadMaxByteLength >> 3`, with a 64 MiB growth cap).
   */
  payload?: PayloadBufferOptions;
  /**
   * Experimental unsafe options.
   */
  unsafe?: UnsafeOptions;
  /**
   * Abort-aware signal pool capacity.
   * Defaults to `258`; maximum `65535` because task signal IDs use 16 bits.
   */
  abortSignalCapacity?: number;
  /**
   * Host dispatcher backoff and scheduling options.
   */
  host?: DispatcherSettings;
  /**
   * Extra Node.js execArgv flags for worker threads (e.g. ["--no-warnings"]).
   * Defaults to compatible flags from process.execArgv. Node permission flags
   * are replaced by the resolved `permission` policy.
   *
   * Node rejects V8 and process-wide flags (`--expose-gc`,
   * `--max-old-space-size`, ...). Unsupported caller flags are dropped with a
   * warning. Permission flags are never dropped to start an unpermissioned
   * thread worker; pool creation fails if Node cannot apply them.
   */
  workerExecArgv?: string[];
  /**
   * Runtime permission protocol.
   * Omit to use strict defaults with `allowImport: true`. `console` is
   * accepted but not enforced: worker console output is always forwarded.
   *
   * Task code cannot terminate the host: process/Deno exit APIs are blocked.
   * Use `"strict"` (default for object mode) or `"unsafe"`.
   * Accepts object form for fine-grained permission controls.
   */
  permission?: PermissionProtocolInput;
  debug?: DebugOptions;
  source?: string;
};

// Keep explicit aliases here so JSR preserves the public type names.
export type {
  AbortSignalConfig as AbortSignalConfig,
  AbortSignalMethods as AbortSignalMethods,
  AbortSignalOption as AbortSignalOption,
  AbortSignalToolkit as AbortSignalToolkit,
  Args as Args,
  Balancer as Balancer,
  BalancerStrategy as BalancerStrategy,
  CompiledWorkerCheck as CompiledWorkerCheck,
  CompiledWorkerOptions as CompiledWorkerOptions,
  CompiledWorkerSource as CompiledWorkerSource,
  Composed as Composed,
  ComposedWithKey as ComposedWithKey,
  CreateContext as CreateContext,
  CreatePool as CreatePool,
  DebugNamespace as DebugNamespace,
  DebugOptions as DebugOptions,
  DispatcherSettings as DispatcherSettings,
  Envelope as Envelope,
  EnvelopeBody as EnvelopeBody,
  EnvelopeHeader as EnvelopeHeader,
  External as External,
  FixPoint as FixPoint,
  FunctionMapType as FunctionMapType,
  ImportTaskOptions as ImportTaskOptions,
  Inliner as Inliner,
  LockBuffers as LockBuffers,
  LockBufferTextCompat as LockBufferTextCompat,
  MaybePromise as MaybePromise,
  PayloadBufferMode as PayloadBufferMode,
  PayloadBufferOptions as PayloadBufferOptions,
  PermissionProtocol as PermissionProtocol,
  PermissionProtocolInput as PermissionProtocolInput,
  Pool as Pool,
  ProcessSharedMemoryMode as ProcessSharedMemoryMode,
  ProcessSharedMemorySettings as ProcessSharedMemorySettings,
  ResolvedPermissionProtocol as ResolvedPermissionProtocol,
  ReturnFixed as ReturnFixed,
  SecondPart as SecondPart,
  SharedBufferRegion as SharedBufferRegion,
  SharedBufferSource as SharedBufferSource,
  SharedBufferTextCompat as SharedBufferTextCompat,
  SingleTaskPool as SingleTaskPool,
  TaskFn as TaskFn,
  TaskInput as TaskInput,
  tasks as tasks,
  TaskTimeout as TaskTimeout,
  ValidInput as ValidInput,
  WorkerBootstrapContext as WorkerBootstrapContext,
  WorkerBootstrapFunction as WorkerBootstrapFunction,
  WorkerBootstrapOptions as WorkerBootstrapOptions,
  WorkerCall as WorkerCall,
  WorkerContext as WorkerContext,
  WorkerData as WorkerData,
  WorkerInvoke as WorkerInvoke,
  WorkerSettings as WorkerSettings,
  UnravelOptions as UnravelOptions,
  WorkerTimers as WorkerTimers,
};
// A value re-export and a type-only re-export from the *same* module in one file
// makes Andromeda's Nova engine panic. Re-export values below, and surface the
// `Task` type via an `import type` alias instead.
import type { Task as TaskType } from "./memory/lock.ts";
export {
  LockBound as LockBound,
  PayloadBuffer as PayloadBuffer,
  PayloadSignal as PayloadSignal,
  TaskIndex as TaskIndex,
} from "./memory/lock.ts";
export type Task = TaskType;
export type { RegisterMalloc as RegisterMalloc } from "./memory/regionRegistry.ts";
