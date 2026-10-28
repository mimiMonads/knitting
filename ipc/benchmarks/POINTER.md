# Eight-byte pointer comparison

Measured 2026-10-26 on AMD Ryzen 7 4700U, Linux x86-64, CPUs 2/3,
GCC 13.2, `-O3 -flto`. Five independent repetitions per case, randomized
case order, approximately 0.5 seconds per sample. Both processes busy-poll.

FastForward here is **our reproduction**, not an official source release.
The original implementation could not be located. The queue follows the
null-sentinel algorithm in Figure 4 of Giacomoni, Moseley and Vachharajani,
*FastForward for Efficient Pipeline Parallelism*, PPoPP 2008. The authors'
[earlier technical report](https://liberty.princeton.edu/Publications/cutr07_ff.pdf)
shows the algorithm in Figure 8. We use C++20 lock-free atomic pointer slots
with acquire/release operations, endpoint-private indices, packed slots and
64-byte-aligned rings. Null pointers cannot be sent. There is no explicit
temporal-slip controller, delay tuning or software prefetching.

Each call sends an actual 8-byte pointer and returns the same 8-byte pointer.
The parent fills a pointed-to 64-bit value, the child dereferences and validates
it, and the parent validates it again after receiving the reply. Both endpoints
check pointer bounds, alignment and duplicate deliveries for every batch.
Shared payload memory is mapped before `fork`, so its addresses agree across
processes. This is not a claim that arbitrary pointers work between unrelated
processes. The payload is reused only after all replies arrive.

Both queues have the same capacity in each comparison. IPC uses its existing
buffer API with scalar `try_receive()` and immediate loan release; it does not
use `Receiver::drain()`. Copy uses `try_send`; direct uses allocate/commit.
The protocol still carries its normal descriptor metadata and ownership state.
FastForward provides FIFO order; IPC does not. Common validation permits
either order. IPC's descriptor IDs are zero: the entire benchmark message is
the pointer. Both request and reply use the selected path.

Setup, mapping and 2,000 warmup batches are excluded. Timing uses one clock
pair per measured run, with no per-message timestamps. Window 1 measures
serial round-trip cost. Other windows measure amortized batch throughput,
not individual message latency. These differ from the existing full-buffer
benchmark, which checksums payload bytes and returns a 16-byte reply.

Median millions of completed request/reply pairs per second:

| Queue slots | Outstanding | FastForward reproduction | IPC copy | IPC direct |
| ---: | ---: | ---: | ---: | ---: |
| 32 | 1 | 8.93 | 9.02 | 9.10 |
| 32 | 32 | 140.00 | 44.62 | 44.80 |
| 64 | 1 | 8.76 | 9.31 | 9.15 |
| 64 | 32 | 130.13 | 46.00 | 46.08 |
| 64 | 64 | 167.29 | 58.67 | 56.69 |

At 64 slots/window 64, FastForward measured 166.13–169.62M/s and IPC copy
58.31–58.85M/s. Their medians differ by **2.85x**. At window 1, the corresponding
medians are 114.09 ns and 107.45 ns per round trip. Window-64 amortized costs
are 5.98 ns and 17.04 ns, respectively.

All 75 measured invocations passed, validating 1,980,257,355 round trips.
Sum of both process CPU times / wall time had minimum 1.994 and median 2.000.
An earlier smoke run passed all 15 configurations across the two queue widths.
Measurements ran without concurrent test/build jobs.

This supports using a specialized pointer queue for sustained pointer traffic.
The benchmark does not isolate why it is faster. FastForward's ring stores
eight pointer slots per cache line; IPC maintains buffer descriptors, loan
ownership and retirement state, and supports larger/retained buffers. It does
not establish performance of the authors' tuned implementation, IPC drain,
one-way streaming, other CPU placements or application workloads.

Reproduce from the repository root, using a fresh output directory:

```sh
python3 ipc/benchmarks/pointer.py --smoke --repetitions 1 \
  --output results/pointer-smoke-new
python3 ipc/benchmarks/pointer.py --cpus 2,3 --seconds 0.5 --repetitions 5 \
  --output results/pointer-measured-new
```

`CXX` selects the compiler. Timing runs need working Unix sockets and CPU
affinity. The runner freezes sources, records compiler/platform information,
source and binary hashes, build/run commands, raw observations and summaries.
Local ignored evidence: [report](../../results/fastforward-pointer-measured/report.md),
[raw runs](../../results/fastforward-pointer-measured/runs.jsonl),
[metadata](../../results/fastforward-pointer-measured/metadata.json), and
[smoke report](../../results/fastforward-pointer-smoke/report.md).
