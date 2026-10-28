# Numeric KnitChannel trace and optimization

Measured 2026-10-28 on Linux 6.5.0-44 x86-64, AMD Ryzen 7 4700U. The host
was pinned to CPU 0 and the peer to CPU 1, distinct physical cores on this
machine. Both endpoints use synchronous busy-waiting; each call sends one
JavaScript number and the peer echoes it. The numbers increase on each call,
and the host validates the returned function ID and exact value. There is one
frame in flight per direction. Startup and shutdown are excluded.

A Node 24.17.0 V8 CPU profile of the original implementation identified the
spin loops and frame decoding as hot. It also showed time in unconditional
`Atomics.notify`, task-shell creation, and garbage collection. Sampling
profiles include runtime overhead and cannot isolate exact instruction costs.

The changes keep the existing worker frame format and codec:

- Reuse the sync sender's task and the receiver's decoded task shell.
- After publishing, read the sender's publication word once and spin on the
  peer's acknowledgement word.
- Announce Atomics-based async use in shared control state, and notify the peer
  when that endpoint has used Atomics waits. A publication racing the announce
  is still observed by the waiter before it sleeps. The flag is sticky for the
  endpoint lifetime; shutdown continues to notify unconditionally.
- Reuse the sync encoder settlement callback. Failed encodes release local
  finalizers and cannot reuse the task until asynchronous error settlement.

## Node before and after

Eight alternating paired runs measured 5,000 batches of 100 **sequential**
round trips after 1,000 warmup batches. Four alternating paired runs measured
30,000 individual round trips after 5,000 warmups. The table shows medians of
per-run results; batch percentiles are not per-message percentiles.

| Measurement | Before | After |
| --- | ---: | ---: |
| Throughput, batches of 100 | 1,130,510 echoes/s | 1,529,120 echoes/s |
| Median time for a batch of 100 | 77.677 µs | 60.254 µs |
| p99 time for a batch of 100 | 276.564 µs | 86.494 µs |
| Individual round-trip p50 | 1.412 µs | 1.232 µs |
| Individual round-trip p99 | 3.642 µs | 3.081 µs |
| Throughput when timing each call | 273,933 echoes/s | 312,433 echoes/s |

The median paired throughput gain in the batch test was 35.96%. Dividing the
median batch time by 100 gives about 0.60 µs amortized per echo; this is not an
individual-call latency percentile. Individual timing includes clock reads,
validation, and the asynchronous benchmark harness around each synchronous
call, which changes throughput and can affect tail latency. These are host
round-trip measurements; no one-way latency was measured.

## Supported-runtime measurements

Three alternating runs of the optimized implementation used 2,500 measured
batches of 100 after 500 warmups on Bun 1.4.3 and Deno 2.5.6. Individual
measurements used 30,000 samples after 5,000 warmups. Node values below come
from the before/after runs above. Values are medians of per-run results.

| Runtime | Batch throughput | Individual p50 | Individual p99 |
| --- | ---: | ---: | ---: |
| Node 24.17.0 | 1,529,120 echoes/s | 1.232 µs | 3.081 µs |
| Bun 1.4.3 | 1,817,117 echoes/s | 0.691 µs | 1.362 µs |
| Deno 2.5.6 | 1,230,949 echoes/s | 1.463 µs | 3.457 µs |

Node's batch runs are longer than the Bun and Deno runs; these are not a
controlled runtime-ranking study. The machine was otherwise unisolated. The
host and peer each used approximately one pinned CPU core during the batch
runs, and the peer continues spinning when idle. The async channel remains
nonblocking; independent process mappings still use bounded waits, so these
busy-loop results do not apply to its async latency.

The [raw runs](channel-number-2026-10-28.jsonl) include per-run elapsed times,
CPU and percentiles. The [before snapshot patch](../fixtures/channel-number-baseline.patch)
and [comparison script](../channel-number-compare.sh) reconstruct the tested
baseline from the implementation at the time of this report. The patch may
need refreshing if the channel changes later.

```sh
# Adjust CPU IDs to two CPUs permitted by your OS/cgroup.
KC_HOST_CPU=0 KC_PEER_CPU=1 bench/channel-number-compare.sh

# One optimized run; time each numeric echo individually.
KC_PEER_CPU=1 KC_VALUE=number KC_SYNC=1 KC_BATCH=1 \
KC_SAMPLES=30000 KC_WARMUP=5000 \
  taskset -c 0 node --no-warnings --experimental-transform-types bench/channel.ts
```

The Node trace was taken using `NODE_OPTIONS='--cpu-prof --cpu-prof-dir=/tmp/knit-profile --cpu-prof-interval=200'`
on the same benchmark. Profiling changes timings and was not used for the
before/after numbers.

## Comparison with the Knitting process pool

Three runs of each configuration used Node 24.17.0 and the same pinned cores
as above. The pool has one Node process worker and uses its normal IPC
completion doorbell; the worker is pinned after startup so pinning does not
change the transport. Both implementations echo increasing numbers and
validate every response. Each sample includes the same watchdog race in the
host harness. The table shows medians of the three per-run measurements.

| Workload | Echoes/s | Batch p50 | Batch p99 |
| --- | ---: | ---: | ---: |
| Channel: 100 sequential echoes | 1,538,252 | 59.040 µs | 151.674 µs |
| Pool: 100 sequential echoes | 534,121 | 170.459 µs | 441.505 µs |
| Pool: 100 concurrent echoes | 2,336,875 | 30.768 µs | 351.598 µs |

The sequential runs had at most one request in flight, 2,000 measured batches,
and 300 warmup batches. The channel was about 2.88 times as fast by throughput.
The pool's concurrent row represents a different workload: it submits all 100
requests before awaiting their responses. The channel benchmark has no matching
100-in-flight mode, so the concurrent row is not an equivalent latency
comparison. Batch percentiles measure the time to finish the whole batch.

With each round trip timed individually (20,000 measured after 5,000 warmups),
the channel's p50/p99 was 1.292/3.567 µs, and the pool's was 1.122/4.559 µs.
These measurements include clock reads and the per-sample asynchronous harness;
their throughput is much lower than in the batch measurements. Continuous
sequential runs used close to one core on each side for both implementations;
the channel's synchronous peer also spins when idle, while the pool uses its
normal worker scheduling. The machine was not otherwise isolated.

The [raw comparison runs](channel-number-vs-pool-2026-10-28.jsonl) include
elapsed times and CPU use. For example, to repeat the sequential comparison:

```sh
KC_PEER_CPU=1 KC_VALUE=number KC_SYNC=1 KC_BATCH=100 \
KC_SAMPLES=2000 KC_WARMUP=300 \
  taskset -c 0 node --no-warnings --experimental-transform-types bench/channel.ts
KC_PEER_CPU=1 KC_VALUE=number KC_BATCH=100 KC_CONCURRENCY=1 \
KC_SAMPLES=2000 KC_WARMUP=300 \
  taskset -c 0 node --no-warnings --experimental-transform-types bench/channel-pool.ts
```
