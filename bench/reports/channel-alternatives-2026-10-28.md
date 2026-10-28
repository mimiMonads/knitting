# Local channel and socket echo comparison

Measured 2026-10-28 on Linux 6.5.0-44 x86-64, AMD Ryzen 7 4700U,
Node.js 24.17.0, working tree based on `2f429c0`. The comparison uses two
independent Node processes on one machine. Each payload is echoed and validated;
connection startup and teardown are excluded. TCP and WebSockets use IPv4
loopback with TCP_NODELAY; Unix uses a local stream socket. WebSocket uses the
Node `ws` package version 8.11.0 on both ends, binary frames, compression
and TLS disabled. The optional `bufferutil` and `utf-8-validate` native modules
were unavailable. The WebSocket host is the server and the echo peer is the
client, so peer-to-host frames are masked.

Each row is the median of three independent runs with alternating transport
order. Sync channel, TCP, Unix and WebSocket each used 1,000 warmups and 8,000
samples; the async channel used 50 warmups and 250 samples because of its 5 ms
wait. There was one echo in flight. Latencies are the median of each run's
percentiles, not percentiles of pooled samples.

| Payload | Transport | Echoes/s | p50 (µs) | p99 (µs) | Host CPU / wall | Peer CPU / wall |
| --- | --- | ---: | ---: | ---: | ---: | ---: |
| 8 bytes | KnitChannel sync | 185,796 | 3.71 | 9.35 | 155% | 101% |
| 8 bytes | Unix stream | 44,362 | 18.49 | 71.04 | 88% | 55% |
| 8 bytes | TCP | 36,045 | 21.89 | 86.31 | 85% | 55% |
| 8 bytes | WebSocket | 21,515 | 36.32 | 146.84 | 76% | 57% |
| 8 bytes | KnitChannel async | 185 | 5,310.60 | 10,456.71 | 6% | 4% |
| 1,024 bytes | KnitChannel sync | 66,330 | 12.87 | 27.48 | 119% | 99% |
| 1,024 bytes | Unix stream | 35,777 | 20.69 | 80.49 | 82% | 45% |
| 1,024 bytes | TCP | 27,613 | 26.81 | 99.91 | 81% | 49% |
| 1,024 bytes | WebSocket | 15,274 | 53.97 | 178.17 | 76% | 50% |
| 1,024 bytes | KnitChannel async | 180 | 5,346.90 | 10,799.23 | 7% | 4% |

CPU percentages are ratios to wall time during the timed interval, not idle
measurements. Host CPU uses `process.cpuUsage()` and includes all host process
threads, so it can exceed 100%. Peer CPU uses Linux `/proc/<pid>/schedstat` for
the peer's main thread. The peer's measurement has small boundary effects and
can slightly exceed 100%. Synchronous KnitChannel busy-waits in both processes
and blocks their event loops; its peer continues spinning between requests. The
other transports use nonblocking event-loop I/O. The benchmark machine was not
CPU-pinned, and these results are local echoes, not network throughput or
performance under concurrent application work.

## Batches of 100 eight-byte messages

Each row is a median of three alternating runs. Sync channel and socket modes
measured 200 batches after 50 warmups. The async channel measured four batches
after one warmup, so its figures are a rough estimate. `In flight` describes
the maximum outstanding echoes; channel sync is sequential, and the async
channel queues 100 sends but serializes publication.

| Transport | In flight | Items/s | p50 batch time (ms) |
| --- | ---: | ---: | ---: |
| KnitChannel sync | 1 | 379,470 | 0.219 |
| Unix stream | 1 | 62,150 | 1.456 |
| TCP | 1 | 40,652 | 1.954 |
| WebSocket | 1 | 31,971 | 2.987 |
| KnitChannel async | 1 published | 183 | 534.074 |
| Unix stream | 100 | 514,797 | 0.172 |
| TCP | 100 | 224,048 | 0.392 |
| WebSocket | 100 | 111,268 | 0.764 |

A batch is finished after all its echoes have been received. TCP and Unix are
byte streams: the harness reconstructs fixed-size records by counting bytes;
WebSocket and KnitChannel carry message frames. The 100-in-flight socket rows
are a different workload from the synchronous channel's sequential calls;
they show the effect of pipelining, not a per-message latency comparison.

The [raw per-run results](channel-alternatives-2026-10-28.jsonl) include timing
and CPU samples. The commands and optional `ws` dependency are described in
[bench/README.md](../README.md#knitchannel-cross-process-echo).
