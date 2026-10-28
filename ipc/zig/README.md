# Zig buffer IPC

Standalone [Zig 0.17.0](https://ziglang.org/documentation/0.17.0/) port of the Linux C++ buffer channel. It preserves the
version-2 mapping ABI, 512-byte inline threshold, 64 region identities, 32/64-slot
queues, descending receive priority, eager/on-pressure first-fit reclamation,
and acquire/release memory ordering. It is independent of the JavaScript runtime.
Requires 64-bit little-endian Linux and libc. There are no package dependencies.

From the repository root, with `zig` on PATH (or set `ZIG=/path/to/zig`):

```sh
make -C ipc/zig                  # LLVM, ReleaseFast, LTO, portable baseline CPU
make -C ipc/zig check            # tests in 3 modes; both-width C++ interoperability
make -C ipc/zig CPU=native       # target the current CPU
make -C ipc/zig OPT=ReleaseSafe  # retain Zig's runtime safety checks
```

`Channel(32)` and `Channel(64)` instantiate the two queue widths. Structure sizes,
alignment and offsets are checked at compile time against [the protocol](../PROTOCOL.md).
Both peers must use the same width. `Mapping.attach(fd)` duplicates the fd and
validates the header. Attachment uses `lseek` to inspect file length and therefore
moves the shared file offset; channel traffic uses mmap, independently of that offset.

```zig
const C = @import("ipc.zig").Channel(32);
var mapping = try C.Mapping.create(4 * 1024 * 1024);
defer mapping.deinit();
var sender = try C.Sender.init(try mapping.view(0));
var receiver = try C.Receiver.init(try mapping.view(0));
var outgoing = sender.tryAllocate(1024) orelse return error.NoCapacity;
defer outgoing.deinit(); // cancels unpublished bytes
@memset(outgoing.bytes(), 42);
if (!outgoing.commit(7)) return error.QueueFull; // failed commit retains ownership
var incoming = (try receiver.tryReceive()) orelse return error.NoMessage;
defer incoming.deinit(); // releases payload, or use incoming.release()
// incoming.id == 7; incoming.bytes() contains the payload
```

Mapping, endpoint and loan ownership is enforced by convention in this Zig API.
Do not copy an owned mapping, endpoint or loan; transfer loans by copying once
and nulling the source's `owner`. Do not move endpoints after loans reference
them. Keep mapping > endpoint > loan lifetimes, and use `defer loan.deinit()`.
Commit/release disowns handles; repeated release/deinit is harmless on the same
handle. Byte access through a disowned handle panics. Raw slices become invalid
after commit, cancellation or release. Zig does not enforce move-only ownership or endpoint/loan lifetimes.

Each direction has exactly one producer and consumer, initialized once on fresh
state, confined to one thread. For duplex IPC one peer uses lane-0 sender and
lane-1 receiver, and the other uses the complementary endpoints. Transfer or
inherit the memfd during connection setup; `benchmark.zig` shows a complete fork
example. Peers must be trusted, must not truncate the mapping, and must not
change headers after publication. Process failure requires a new mapping.
Delivery is not FIFO. No waiting/notification policy is built into the library.

`receiver.drain(context, handler)` takes one acquired open set. The handler
receives `*Incoming` and returns an error union. Completed retirements flush on
normal return and error return. To retain a loan, transfer it to application
storage and set the callback handle's `owner = null`. Recursive receive/drain
returns `error.RecursiveReceive`. Call `flushRetirements()` before blocking inside
a callback on progress that depends on the peer. Zig panics do not unwind defer;
error returns perform deferred cleanup.

## Compatibility with C++

Both implementations support the same protocol and channel operations under the
[endpoint contract](../PROTOCOL.md). They can communicate directly using the
same queue width; they do not share a language-level function ABI.

| Capability | C++ | Zig |
| --- | --- | --- |
| Create/attach a memfd mapping; two directions | Yes | Yes |
| 32/64 queue slots; 512-byte inline payloads; 64 arena regions | Yes | Yes |
| Copy send; allocate/fill/commit without an extra payload copy | Yes | Yes |
| Cancel unpublished loans; retry a failed commit | Yes | Yes |
| Retain received payloads independently of arena descriptor slots | Yes | Yes |
| Scalar receive; open-set drain; flush batched retirements | Yes | Yes |
| Eager/on-pressure arena reclamation | Constructor argument | Set `sender.policy` after initialization |
| Mapping/loan ownership | Move-only types and RAII cleanup | Caller convention and explicit `deinit`/`defer` |
| Invalid descriptor / system errors | Exceptions | Error unions |
| Access/commit through a disowned loan | Exception | Panic |
| Cleanup when a handler fails | Exception unwinding | Error-return `defer`; a panic does not unwind |

C++ also requires callers to keep mappings and endpoints alive for their loans;
it does not statically enforce those lifetimes. Zig's public structs can be
copied or mutated, so callers must preserve their invariants. Zig rejects
recursive receive/drain with an error; C++ documents it as unsupported.
Zig attachment uses `lseek` and changes the shared fd offset; C++ uses `fstat`.
Traffic itself uses mmap and does not depend on that offset.

Both require trusted peers, 64-bit little-endian Linux, one thread per endpoint,
and matching queue widths. Neither guarantees FIFO delivery, blocking
notifications, automatic recovery after process failure, or integration with
the JavaScript task runtime.

The interoperability check exercises Zig-to-C++ requests and C++-to-Zig replies,
with both copy and direct sends, at 0, 8, 64, 512, 513, 4096 and 1048576 bytes,
for both queue widths. Separate tests cover pressure, loan retention, cancellation,
commit retry, fragmentation, reclamation policies and drain cleanup. This verifies
these behaviors, rather than proving equivalence for every possible program.

## Benchmarks

```sh
python3 ipc/benchmarks/run.py --zig --wide --lto --ipc-only \
  --smoke --repetitions 1 --output results/ipc-zig-smoke-new
python3 ipc/benchmarks/run.py --zig --wide --lto --ipc-only \
  --repetitions 5 --seconds 0.3 --output results/ipc-zig-comparison-new
```

`ZIG` selects the compiler, `--zig-opt ReleaseSafe` retains implicit runtime
safety checks, and `--native` targets the current CPU for both implementations.
C++ uses `-O3 -flto`, scalar receive forced inline in the original header,
and a GCC/Clang `flatten` hint on the benchmark workload function.
Zig uses explicit hot-path `inline fn` and defaults to
`ReleaseFast -fllvm -flto -mcpu=baseline`. ReleaseFast removes implicit
bounds/overflow checks; explicit ownership and descriptor validation remain.

Both drivers perform matching request/reply work and link one checksum object.
Each timed call includes payload fill/copy, allocation, publication, checksum,
16-byte reply and release. Setup is excluded. Timing and validation driver code
still differ between languages; results measure complete workloads. Sources,
flags, compiler versions, hashes and raw runs are saved in each artifact directory.

See [measured results and binary findings](BENCHMARKS.md).
