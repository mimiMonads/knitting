# FastForward with 8-byte to 64-KiB payloads

This benchmark compares our FastForward algorithm reproduction with the C++
buffer IPC API. It measures actual payload production and consumption, rather
than only forwarding a pointer. FastForward always queues an 8-byte pointer to
an external shared buffer. The buffer size varies from 8 bytes to 64 KiB.
It is not the original authors' implementation and has no temporal-slip tuning.
See [the pointer comparison](POINTER.md) for algorithm provenance.

Both transports have 64-slot queues. The processes run on separate pinned
cores and busy-poll. Windows of 1 and 64 measure serial round trips and batched
throughput respectively. One call consists of a request and a checked reply.
The receiver validates unique request IDs and checksums every payload byte;
the sender validates unique replies and their checksums. Both modes call the
same non-LTO checksum object so the compiler cannot eliminate payload reads.

- **Direct:** fill every byte in shared storage, then publish. FastForward
  uses a preallocated fixed pool; IPC uses allocate/commit and its normal
  buffer ownership/reclamation protocol.
- **Copy:** fill every byte in a local source, then copy into shared storage
  and publish. IPC uses `try_send`. This includes an additional full payload
  copy in both transports.

FastForward's blocks have a cache-line-aligned header carrying ID, length and
reply checksum, followed by a cache-line-aligned payload. The reply queues the
same block pointer, handing ownership back to the sender. The pool contains
one block per outstanding request; blocks are reused only after all replies
in a batch arrive. It models fixed-size reusable buffers, not a general buffer
allocator. Both mappings exist before `fork`, making pointer addresses agree.

IPC retains its descriptor metadata and normal allocator, uses scalar
`try_receive()`, releases the request before replying, and copies a 16-byte
ID/checksum reply. Requests up to 512 bytes use inline storage; larger requests
use the default eager arena reclamation policy. `Receiver::drain()` and
`ArenaReclamation::on_pressure` are not measured. The transports therefore
provide different ownership and storage capabilities; this is an application
workload comparison, not an isolated queue-instruction comparison.

Setup, mapping and warmup are excluded. There are no per-message timestamps.
The timer surrounds the entire measured run. Payload GB/s counts request bytes
once per completed round trip, not total memory traffic. Window-64 amortized
nanoseconds are not individual message latency. These results also differ
from the earlier [pointer-only workload](POINTER.md), which does not fill and
checksum a variable-size buffer or carry payload metadata.

## Measured results

Measured 2026-10-26 on AMD Ryzen 7 4700U, Linux x86-64, GCC 13.2,
`-O3 -flto`, CPUs 2/3. Five randomized repetitions per case, approximately
0.3 seconds per sample. Rates below are median millions of completed round
trips per second with 64 requests outstanding.

| Payload | FastForward direct | IPC direct | FF / IPC direct | FF / IPC copy |
| --- | ---: | ---: | ---: | ---: |
| 8 B | 73.562 | 31.211 | 2.357x | 0.881x |
| 64 B | 55.264 | 29.569 | 1.869x | 1.939x |
| 128 B | 33.619 | 20.669 | 1.627x | 1.536x |
| 256 B | 21.103 | 15.336 | 1.376x | 1.342x |
| 512 B | 11.961 | 8.939 | 1.338x | 1.321x |
| 513 B | 11.850 | 9.983 | 1.187x | 1.164x |
| 1 KiB | 6.516 | 6.127 | 1.063x | 1.055x |
| 4 KiB | 1.734 | 1.694 | 1.023x | 1.024x |
| 16 KiB | 0.444 | 0.441 | 1.008x | 1.007x |
| 64 KiB | 0.108 | 0.109 | 0.986x | 0.670x |

The substantial batched direct-path advantage shrinks to roughly 6% at 1 KiB
and 2% at 4 KiB. At 64 KiB, both direct paths deliver about 7.1 GB/s of request
payload. This is consistent with payload processing dominating queue overhead;
the experiment does not isolate cache, bandwidth and checksum contributions.

Copy results are not uniformly better for FastForward. At 8 B, IPC copy is
about 14% faster. At 64 KiB, FastForward copy delivers 0.074M calls/s versus
IPC copy's 0.110M, making IPC about 1.49x faster. That case's ranges were
0.066–0.076M and 0.104–0.110M respectively. The fixed pool versus IPC's
eagerly reused arena, cache working sets and generated copy code differ;
the cause of this reversal has not been isolated.

With one request outstanding, FastForward has no consistent advantage.
For example, direct-path round trips were 102 ns versus IPC's 96 ns at 8 B,
191 ns versus 193 ns at 512 B, and 10.83 us versus 10.93 us at 64 KiB.

All 400 measured invocations passed, validating 1,166,267,015 round trips.
CPU-time sum / wall-time minimum was 1.942 and median 1.999. All 80 smoke
configurations also passed. Full per-case ranges and timings are retained in
the [generated report](../../results/fastforward-payload-measured/report.md),
[raw runs](../../results/fastforward-payload-measured/runs.jsonl),
[summary](../../results/fastforward-payload-measured/summary.json) and
[metadata/frozen-source hashes](../../results/fastforward-payload-measured/metadata.json).
The [smoke report](../../results/fastforward-payload-smoke-v2/report.md) is
correctness evidence only.

## Reproduction

Run from the repository root, with fresh output directories:

```sh
python3 ipc/benchmarks/fastforward-payload.py --smoke --repetitions 1 \
  --output results/fastforward-payload-smoke-new
python3 ipc/benchmarks/fastforward-payload.py --cpus 2,3 --seconds 0.3 \
  --repetitions 5 --output results/fastforward-payload-measured-new
```

The default sweep covers 8, 64, 128, 256, 512, 513, 1,024, 4,096, 16,384 and
65,536 bytes, both windows and all four modes. `--sizes`, `--windows` and
`--modes` select subsets; `CXX` selects the compiler. The runner freezes its
sources, records build and run commands, compiler/platform information,
source/binary hashes, raw observations and summaries. Smoke runs check
correctness only. Run timing separately from builds and other benchmark jobs.
