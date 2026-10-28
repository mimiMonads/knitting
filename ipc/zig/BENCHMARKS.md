# C++ / Zig IPC measurements

## Follow-up: C++ caller inlining closes most of the gap

Measured on 2026-10-25 on the same host, CPUs 2/3, GCC 13.2 and Zig 0.17.0.
The retained change is a guarded GCC/Clang `__attribute__((flatten))` on the
C++ benchmark workload function (`main`), together with the existing `-O3 -flto`
build. No library algorithm, API, memory ordering, ownership checks, payload work
or validation was changed. The shared checksum object remains compiled without
LTO. This is a caller code-generation improvement. Applications need to apply
the hint to their own hot caller and measure its effect with LTO enabled.

Five independent repetitions, randomized case/language order, approximately
0.30 seconds per sample, 64-slot queue. Millions of calls/s, median:

| Payload | Window | Path | Original C++ | Flattened C++ | Zig |
| --- | ---: | --- | ---: | ---: | ---: |
| 8 B | 1 | Copy | 5.77 | 6.74 | 5.64 |
| 8 B | 1 | Direct | 5.32 | 6.21 | 5.65 |
| 8 B | 64 | Copy | 22.69 | 24.31 | 21.90 |
| 8 B | 64 | Direct | 16.58 | 39.64 | 41.76 |
| 64 B | 1 | Copy | 5.45 | 5.42 | 5.53 |
| 64 B | 1 | Direct | 5.02 | 6.09 | 5.54 |
| 64 B | 64 | Copy | 21.48 | 22.72 | 22.28 |
| 64 B | 64 | Direct | 18.03 | 38.49 | 38.01 |

The 64-byte/window-64 direct path improved **2.13x**, reaching parity with Zig
in this confirmation; the 8-byte equivalent improved **2.39x**, finishing about
5% behind Zig. These rates vary between series: the separate full sweep below
measured 34.53M versus 42.09M at 8 bytes and 35.51M versus 37.65M at 64 bytes.
The remaining gap is workload- and run-dependent; C++ does not win every case.

The full sweep used five repetitions, approximately 0.25 seconds per sample,
both queue widths, both send paths, all six payload sizes and windows 1/32/64.
All 720 measured invocations passed, validating 1,552,097,410 request/reply pairs.
Direct sends with window equal to queue width, calls/s:

| Slots / window | Payload | Flattened C++ | Zig |
| ---: | --- | ---: | ---: |
| 32 | 8 B | 32,050,800 | 32,264,695 |
| 32 | 64 B | 34,521,300 | 29,574,026 |
| 32 | 512 B | 8,617,390 | 8,452,487 |
| 32 | 513 B | 10,330,500 | 9,659,833 |
| 32 | 4,096 B | 1,679,750 | 1,674,812 |
| 32 | 1,048,576 B | 5,126 | 5,198 |
| 64 | 8 B | 34,527,600 | 42,093,960 |
| 64 | 64 B | 35,513,900 | 37,645,250 |
| 64 | 512 B | 9,004,430 | 8,815,067 |
| 64 | 513 B | 10,662,000 | 10,418,351 |
| 64 | 4,096 B | 1,701,480 | 1,699,354 |
| 64 | 1,048,576 B | 5,087 | 5,099 |

The full sweep had CPU-time sum / wall-time minimum 1.998 and median 2.000;
the randomized confirmation had minimum 2.000 and median 2.000. Measurements
ran without concurrent builds or test jobs. `make -C ipc check` passed all 16
ownership/protocol/duplex tests at each width and the standalone-header checks.

Disassembly of the original C++ workload retained calls into loan cancellation,
incoming release and arena allocation; none of these library calls remained in
the flattened `main`. The attribute lets GCC optimize across the surrounding
optional/RAII chain as well as individual helpers. The earlier failed controls
below therefore do not rule out whole-caller inlining. This demonstrates a
sufficient optimization, without isolating every contribution to its speedup.
The executable text section grew from 31,239 to 42,672 bytes (about 37%).

Local evidence (ignored artifacts, not runtime dependencies):

- [Full sweep report](../../results/ipc-cpp-flatten-final/report.md), [raw runs](../../results/ipc-cpp-flatten-final/runs.jsonl), [frozen sources and build metadata](../../results/ipc-cpp-flatten-final/metadata.json).
- [Randomized before/after summary](../../results/ipc-cpp-tuning-new/confirm-summary.json), [raw runs](../../results/ipc-cpp-tuning-new/confirm-runs.jsonl), [binary hashes and CPU checks](../../results/ipc-cpp-tuning-new/confirm-metadata.json), [confirmation runner](../../results/ipc-cpp-tuning-new/confirm.py).

Reproduce the full sweep with the command at the end of this document; current
C++ sources include the caller hint. The following sections retain the earlier
baseline measurements and unsuccessful controls for context.

## Earlier baseline (before caller flattening)

Measured on 2026-10-25, AMD Ryzen 7 4700U, Linux x86-64. Rates count validated
request/reply pairs, including payload fill/copy, allocation, publication,
full-payload checksum, 16-byte reply, validation and release. Setup and warmup
are excluded. The workload uses scalar receive, not drain.

C++ uses GCC 13.2, `-O3 -flto`, and forced scalar receive inlining in the original
header. Zig 0.17.0 uses `ReleaseFast -fllvm -flto -mcpu=baseline` with explicit
hot-path inlining. ReleaseFast omits implicit bounds/overflow checks; explicit
ownership and descriptor validation remain enabled. The implementations have
[different ownership and error-handling guarantees](README.md#compatibility-with-c).
These results describe this machine and workload, not an inherent language ranking.

## Tiny-message confirmation

Five repetitions, randomized case/language order, approximately 0.30 seconds
per sample, CPUs 2/3, 64-slot queue. Millions of calls/s, median:

| Payload | Window | Path | C++ | Zig | Zig / C++ |
| --- | ---: | --- | ---: | ---: | ---: |
| 8 B | 64 | Direct | 18.16 | **42.23** | 2.32x |
| 64 B | 64 | Direct | 17.91 | **37.77** | 2.11x |
| 8 B | 64 | Copy | **22.76** | 21.81 | 0.96x |
| 64 B | 64 | Copy | 21.39 | **23.68** | 1.11x |
| 8 B | 1 | Direct | 5.33 | **5.64** | 1.06x |
| 64 B | 1 | Direct | 4.99 | **5.48** | 1.10x |

The batched direct advantage holds at 8 bytes. It does not generalize to the
8-byte copy path or to window-one latency. Sum of process CPU times / wall time
had minimum 1.979 and median 2.000, confirming concurrent execution on two cores.

## Full payload range at window 64

Earlier five-repetition comparison, approximately 0.25 seconds per sample,
CPUs 0/1, 64-slot queue. Calls/s, median:

| Payload | Path | C++ | Zig |
| --- | --- | ---: | ---: |
| 64 B | Copy | 22,166,800 | 24,899,458 |
| 64 B | Direct | 18,514,300 | 38,152,268 |
| 512 B | Copy | 9,206,590 | 8,911,616 |
| 512 B | Direct | 9,107,180 | 8,878,270 |
| 513 B | Copy | 10,692,000 | 10,367,502 |
| 513 B | Direct | 10,598,600 | 10,540,402 |
| 4 KiB | Copy | 1,698,030 | 1,697,254 |
| 4 KiB | Direct | 1,701,550 | 1,703,055 |
| 1 MiB | Copy | 4,650 | 4,531 |
| 1 MiB | Direct | 4,939 | 5,068 |

These accepted measurements had minimum CPU-time sum / wall time 1.974 and
median 1.998. A subsequent contended run on CPUs 0/1 was excluded; the tiny-message
confirmation above used CPUs 2/3. Absolute rates vary between series.

## Binary findings and controls

Both binaries contain identical 525-byte `full_checksum` machine code, SHA-256
`21cb88ac947f074606df8f0aaf33bfd91b3f165b944b67bf48fd36720c68fcc4`.
Both workers call it on the full payload. Shared layout, 64-byte alignment and
publication protocol match. Relevant x86 acquire/release operations use ordinary
loads/stores. No C++ `Receiver::try_receive` call remains.

C++ has visible temporary optional/loan bookkeeping, an outlined incoming-release
helper, and a worker integer divide for `% 251`; Zig generates different loan
code, inline retirement and reciprocal multiplication. C++ calls glibc `memset`,
while Zig supplies its own implementation. These are assembly observations,
not measured explanations of the entire gap.

Controlled five-repetition follow-ups did not close the batched-direct gap:

- Simplifying the C++ optional assignment/retry loop left throughput near its baseline.
- Forcing incoming release inline reduced C++ throughput from roughly 18M to 15M.
- Linking identical opaque fill machine code, without external callees, into both
  binaries preserved the Zig advantage.
- Rebuilding C++ with Clang 22 + libc++ did not close the gap. This changed the
  compiler and standard library together, so it is not a compiler-only isolation.
- Removing unused socket-mode branches from the C++ driver did not close the gap.
- Compiling the expected-checksum helper hot removed its divide but introduced a
  call and changed layout; throughput did not improve.

A separate matched C++ before/after check found the retained scalar receive
inlining improved 64-byte direct throughput from 16.39M to 17.13M (+4.5%). The
slower release-inlining experiment was not applied to the implementation.

The exact cause of the remaining gap is unresolved. The full loan/commit/release
code, register/memory dependencies and interprocess publication/polling timing
remain candidates. The controls do not support attributing the gain to alignment,
fill routines, the divide or a single optional assignment. Hardware counters were
unavailable under the host's `perf_event_paranoid=4` policy.

## Reproduction and evidence

```sh
ZIG=/path/to/zig python3 ipc/benchmarks/run.py --zig --wide --lto --ipc-only \
  --cpus 2,3 --repetitions 5 --seconds 0.3 --output results/ipc-cpp-zig-new
```

The runner now includes 8-byte payloads. Use `--smoke --repetitions 1` for a short
correctness run, `--zig-opt ReleaseSafe` to retain Zig runtime safety checks, or
`--native` to target the current CPU in both compilers. Run timing jobs separately
from tests and competing benchmarks.

Local historical evidence remains under ignored `results/`, including snapshots
of earlier implementations. It is not a dependency of the retained code:

- [Tiny-message summary](../../results/ipc-8-byte-check/summary.json), [raw runs](../../results/ipc-8-byte-check/runs.jsonl), [metadata and hashes](../../results/ipc-8-byte-check/metadata.json).
- [Full-range summary](../../results/ipc-language-final/summary.json), [checksum hashes](../../results/ipc-language-final/checksum-code.json).
- [Original C++ disassembly](../../results/ipc-binary-investigation/cpp64-original.asm), [original Zig disassembly](../../results/ipc-binary-investigation/zig64-original.asm), [control summaries](../../results/ipc-binary-investigation/summary.json). That directory retains experiment sources, binaries, runners, raw runs, metadata and archived detailed reports.
