# KnitChannel cross-process echo measurements

Measured 2026-10-28 on Linux 6.5.0-44 x86-64, AMD Ryzen 7 4700U,
Node.js 24.17.0, working tree based on `2f429c0` with the new KnitChannel.
Each row is the median of three independent runs, each with 50 warmup and 250
measured echoes. The order was channel/TCP, TCP/channel, channel/TCP. Values in
the latency columns are medians of the three per-run percentiles, not percentiles
of pooled samples.

| Payload | Transport | Round trips/s | p50 (ms) | p99 (ms) |
| --- | --- | ---: | ---: | ---: |
| 8 bytes | KnitChannel | 186 | 5.244 | 10.458 |
| 8 bytes | loopback TCP | 16,119 | 0.041 | 0.380 |
| 1,024 bytes | KnitChannel | 180 | 5.279 | 10.520 |
| 1,024 bytes | loopback TCP | 18,336 | 0.046 | 0.164 |

The harness uses two separate processes and one echo in flight. It validates all
bytes, includes the channel's receive acknowledgement, and excludes setup and
cleanup. TCP has no equivalent acknowledgement API beyond its echo. These
numbers describe this end-to-end workload; they are not saturated throughput or
isolated shared-memory performance. Each TCP run was short, and 250 samples
provide only a rough p99 estimate. There was no CPU pinning. The channel's
current 5 ms timer polling is consistent with its roughly 5 ms median and is a
likely area to investigate; this experiment alone does not isolate its cost.

Run each mode for both sizes with:

```sh
KC_TRANSPORT=channel KC_BYTES=8 KC_WARMUP=50 KC_SAMPLES=250 \
  node --no-warnings --experimental-transform-types bench/channel.ts
KC_TRANSPORT=tcp KC_BYTES=8 KC_WARMUP=50 KC_SAMPLES=250 \
  node --no-warnings --experimental-transform-types bench/channel.ts
```

## Comparison with the process-worker pool

A follow-up used the same machine, Node version, payloads, warmup, sample count,
and alternating order. The pool had one Node process worker, completion doorbell
on, and a task that returns its `Uint8Array` input. Three independent runs per
mode gave these medians of per-run results:

| Payload | Transport | Round trips/s | p50 (ms) | p99 (ms) |
| --- | --- | ---: | ---: | ---: |
| 8 bytes | KnitChannel | 184 | 5.229 | 10.480 |
| 8 bytes | Process-worker pool | 35,651 | 0.013 | 0.285 |
| 1,024 bytes | KnitChannel | 186 | 5.257 | 10.424 |
| 1,024 bytes | Process-worker pool | 22,159 | 0.039 | 0.263 |

Both have a single echo in flight, but their acknowledgement and dispatch paths
are not identical. The channel waits for frame consumption before resolving
`send()`; the pool waits for a task result. The pool can wake a Node process
worker using a native futex and delivers process completions through IPC, while
the channel polls both receipt and acknowledgement with a 5 ms timer. The pool
also defaults to a short single-worker spin. Thus the channel's current waits
are not an equivalent standalone implementation of the worker's wake protocol.

As a diagnostic, temporary copies of the channel and benchmark changed only the
poll interval from 5 ms to 1 ms. Three 8-byte runs gave a median 1.135 ms p50
and 835 round trips/s. The copies were removed afterward; the real channel
still uses 5 ms. This supports timer polling as a major contributor, but reducing
the timer alone neither establishes an efficient solution nor matches the
pool's wakeup mechanism.

```sh
KC_BYTES=8 KC_WARMUP=50 KC_SAMPLES=250 \
  node --no-warnings --experimental-transform-types bench/channel-pool.ts
```

## Batches of 100

Measured on the same machine and Node version. Each batch represents 100
8-byte items. The table shows medians from three runs, with alternating order.
For separate messages, each run measured 10 batches after 2 warmup batches.
For packed messages, each run measured 250 batches after 50 warmup batches.
Batch latency is the time until all sends and responses in the batch complete;
it is not individual-item latency.

| Batch form | Transport | Logical items/s | Median batch time |
| --- | --- | ---: | ---: |
| 100 separate messages | KnitChannel | 181 | 539.948 ms |
| 100 separate tasks | Process-worker pool | 205,030 | 0.458 ms |
| One 800-byte message | KnitChannel | 17,764 | 5.343 ms |
| One 800-byte task | Process-worker pool | 1,888,083 | 0.031 ms |

For the separate-message channel test, 100 sends and receives are queued at
once, but the channel serializes its outgoing frames and the echo peer awaits
each reply before receiving the next request. Packing sends a single 800-byte
buffer and counts it as 100 logical 8-byte items. It validates the bytes but
does not deserialize or process individual values; it is not equivalent to
100 independent calls. The pool's separate-task measurement is very short and
has only 10 measured batches, so the precise rate is a rough estimate. Neither
measurement includes batching delay before submission.

```sh
KC_BATCH=100 KC_BATCH_STYLE=messages KC_SAMPLES=10 KC_WARMUP=2 \
  node --no-warnings --experimental-transform-types bench/channel.ts
KC_BATCH=100 KC_BATCH_STYLE=packed KC_SAMPLES=250 KC_WARMUP=50 \
  node --no-warnings --experimental-transform-types bench/channel.ts
```

Use the same environment variables with `bench/channel-pool.ts` for the pool.

## `Atomics.waitAsync` experiment

The channel has a `waitStrategy: "atomics"` option, now the default. It waits on the
producer's publication word and the consumer's acknowledgement word, and
notifies those waiters after publication and consumption. Each wait has a 5 ms
bound to preserve progress when the wake cannot cross mappings; polling is
available with `waitStrategy: "poll"`. These figures use the same machine and Node 24.17.0 as above, an
8-byte echo, one echo in flight, and three independent alternating runs. Values
are medians of the per-run results.

| Endpoint topology | Strategy | Median latency | Round trips/s |
| --- | --- | ---: | ---: |
| Same process, exact same SAB object | polling | 5.263 ms | 192 |
| Same process, exact same SAB object | waitAsync | 0.031 ms | 18,761 |
| Separate processes, independently mapped memory | polling | 5.254 ms | 187 |
| Separate processes, independently mapped memory | waitAsync | 5.285 ms | 182 |

The same-SAB test used a custom creator and mapper to supply the identical SAB
object to both endpoints. It is a diagnostic of JS waiter wakeups, not a
cross-process test. The process test uses the actual named-mapping path. It does
not improve because on this Node configuration `Atomics.notify` does not wake a
waiter using a separate mapping. Host CPU for the process case was about 64 ms
per 250 echoes with polling and 71 ms with waitAsync (medians); child CPU was
not measured. A process-capable event-loop wake mechanism is still needed.

```sh
KC_WAIT=atomics KC_SAMPLES=200 KC_WARMUP=20 \
  node --no-warnings --experimental-transform-types bench/channel-same-buffer.ts
KC_WAIT=atomics KC_SAMPLES=250 KC_WARMUP=50 \
  node --no-warnings --experimental-transform-types bench/channel.ts
```

Repeat with `KC_WAIT=poll` for the baseline. The same-SAB diagnostic has 200
samples and 20 warmups per run; the process diagnostic has 250 and 50.

For 100 separate 8-byte messages queued concurrently between processes, three
runs of four measured batches gave median per-run rates of about 186 items/s
with polling and 187 items/s with waitAsync. The median per-run batch times
were 531 ms and 526 ms respectively. The sample is small and does not establish
a meaningful performance difference; outgoing frames remain serialized.


## Busy-looping synchronous endpoints

Measured on the same machine and Node version. Each of three alternating runs
used one process on each end, an 8-byte echo and one request in flight. The
single-echo runs used 2,000 warmups and 10,000 measured echoes for the sync
channel and pool; the async channel used 50 warmups and 250 measured echoes.
The table shows medians of per-run results.

| Mode | Median echo latency | Echoes/s |
| --- | ---: | ---: |
| Async channel, waitAsync | 5.311 ms | 184 |
| Sync channel, both ends spin | 0.003607 ms | 188,479 |
| Process-worker pool | 0.004178 ms | 157,846 |

The synchronous peer consumed approximately 56 ms of CPU during a roughly
53 ms measured interval, or about one busy core. The host's whole-process CPU
was around 90 ms in that interval, including its runtime threads; it is not a
single-thread counter. Those intervals are short, the machine was not pinned,
and the results should not be interpreted as a precise ranking against the
pool. The synchronous methods block their calling threads; the async modes do
not.

A separate test measured 100 batches after 20 warmups. The sync channel did
100 **sequential** round trips per batch; the pool submitted 100 **concurrent**
tasks per batch. Median per-run results were about 303,665 items/s and 0.299 ms
per batch for the channel, versus 494,843 items/s and 0.146 ms per batch for the
pool. These workloads use different concurrency, so the numbers do not isolate
protocol overhead.

```sh
KC_SYNC=1 KC_BYTES=8 KC_SAMPLES=10000 KC_WARMUP=2000 \
  node --no-warnings --experimental-transform-types bench/channel.ts
KC_SYNC=1 KC_BYTES=8 KC_BATCH=100 KC_SAMPLES=100 KC_WARMUP=20 \
  node --no-warnings --experimental-transform-types bench/channel.ts
```
