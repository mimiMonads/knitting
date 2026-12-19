# Python Knitting prototype

A small, working Python version of Knitting's named-task worker pool. It runs
synchronous functions in separate Python processes and moves serialized arguments
and results through shared-memory blocks. Reusable shared-memory slot queues
carry task and block descriptors between the parent and each worker. This is a
Python prototype, not wire-compatible with the JavaScript implementation.

Requires Python 3.10+ and no third-party packages. From the repository root:

```sh
python3 python/example.py
python3 -m unittest discover -s python/tests -v
```

Define tasks at module scope, then create the pool behind a main guard (spawned
workers need to import the module). Each task takes one argument and returns one
value; use a tuple or dict for multiple inputs. Calls start immediately and can
be awaited in asyncio, or used synchronously with `.result(timeout=...)`.

```python
import asyncio
from knitting import create_pool


def square(number):
    return number * number


async def main():
    with create_pool({"square": square}, workers=2) as pool:
        calls = [pool.call.square(n) for n in range(10)]
        print(await asyncio.gather(*calls))
        print(pool.call.square(12).result())


if __name__ == "__main__":
    asyncio.run(main())
```

Run your script with `python/` on `PYTHONPATH`, or place it in the `python/`
directory. The pool context manager waits for submitted calls before closing;
`shutdown()` is available for explicit cleanup. A call's `.cancel()` only
succeeds before the process pool starts running it; `.result(timeout=...)`
limits how long the caller waits but does not stop work. Cancelling an asyncio
wait also leaves the underlying call running; it can still be awaited again.
Exceptions raised by a
task are delivered to its caller, and the pool can continue processing calls.

## Shared-memory ownership

Each worker has a request queue and a return queue. Both implement Knitting's
paired bitmap protocol: a slot is free when its producer and consumer bits
agree, and published when they differ. The producer writes the slot before
toggling its bit; the consumer copies the descriptor before toggling its bit to
acknowledge it. The slot can then be reused. The same rule applies in both
directions, with the worker acting as producer for the return queue. Python's
process-shared condition lock supplies ordering and wakeups in place of the
JavaScript implementation's atomics and doorbells.

The Python scheduler currently allows one in-flight call per worker and keeps
additional calls in a parent-side queue. It does not implement JavaScript's
batching, work stealing, slot layout, or wire format. Small serialized arguments
and results travel inline in reusable slots. Each worker also has one reusable
result staging block, sized to the smaller of `max_result_bytes` and 1 MiB; the
parent copies a staged result before allowing that worker another call.

Arguments larger than 4 KiB, unusually long task names, and calls configured
with a result limit above 1 MiB use separate request and response shared-memory
blocks. Their versioned headers record role, call ID, phase, and payload length;
the worker and parent validate them during the handoff. These per-call blocks
are released on success, failure, or queued cancellation. Header fields are
ordinary bytes, not atomic synchronization variables: the bitmap queues provide
the ownership handoff. This is an application protocol for messages, not a
protocol for concurrent mutation of shared values.

Python's multiprocessing locks are not crash-robust: if a worker is forcibly
killed while it holds a queue lock, that lane and pool shutdown can hang. User
tasks run outside these locks, and an ordinary task exception or a worker exit
while executing a task is reported to callers. The default pool starts up to
four workers; pass `workers` to choose another count.

Workers are spawned Python processes running synchronous tasks. They inherit the
parent's environment and OS-level permissions; this prototype does not restrict
filesystem, network, imports, or subprocess access. A caller timeout only
stops waiting, and cancellation only prevents work that has not been dispatched.

Idle workers check for published requests before parking. By default a
single-worker pool spins for up to 50 microseconds; a multi-worker pool does not
spin. Workers then wait on a process-shared condition for up to 1 millisecond,
or until notified, and repeat the check. This mirrors the JavaScript process
worker's default spin and timed-park policy, but uses a lock for each bitmap
check rather than JavaScript atomics. The periodic timeout and spin consume CPU
even when no work is submitted. To tune the tradeoff:

```python
pool = create_pool({"square": square}, workers=1,
                   spin_microseconds=100, park_ms=1)
```

Set `spin_microseconds=0` to disable spinning or `park_ms=None` to park until
notified, with no periodic wakeup. A zero `park_ms` repeatedly polls and can
consume a full CPU core. As in the JavaScript implementation, Python's checks
are synchronized with publication so a wakeup is not lost when entering a wait.
The Python worker does not implement the JS loop's asynchronous task handling,
return-flush checks, or its full set of wake signals.

Arguments and results must be pickleable; task functions must be importable by
spawned workers (module-level functions, not lambdas or local functions). Pickle
is intended only for trusted data. Each serialized result is limited to 1 MiB
by default; set `max_result_bytes` on `create_pool` to change that limit. Calls
using the fallback allocate one input and one result block per submitted call,
so bound such batches to available shared memory. This prototype does not
enforce the JS implementation's worker permissions or provide its abort signals,
hard timeouts, shared-buffer API, or cross-runtime support.
