"""Measure the Python worker's awake/park policy. No third-party packages.

Run from the repository root: python3 python/bench_idle_policy.py

This measures a single spawned process worker, not a JavaScript thread worker.
Startup, warmup and shutdown are excluded. The latency samples cover submission
through result receipt; the parent sleeps between calls where requested. The
idle CPU estimate uses process_time() inside the worker across an idle interval,
so it excludes parent CPU and includes the small cost of the measurement calls.
"""

import argparse
import math
import statistics
import time

from knitting import create_pool


def echo(value):
    return value


def worker_cpu_time(_):
    return time.process_time()


def percentile(samples, fraction):
    samples = sorted(samples)
    position = (len(samples) - 1) * fraction
    low = int(position)
    high = min(low + 1, len(samples) - 1)
    return samples[low] + (samples[high] - samples[low]) * (position - low)


def parse_park(value):
    if value.lower() == "none":
        return None
    try:
        result = float(value)
    except ValueError as exc:
        raise argparse.ArgumentTypeError("park must be a number in milliseconds or 'none'") from exc
    if not math.isfinite(result) or result < 0:
        raise argparse.ArgumentTypeError("park must be nonnegative and finite")
    return result


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--samples", type=int, default=200, help="calls per gap and trial")
    parser.add_argument("--trials", type=int, default=3)
    parser.add_argument("--idle-seconds", type=float, default=1.0)
    parser.add_argument("--park-ms", type=parse_park, default=1,
                        help="worker park timeout in milliseconds, or 'none' for notification-only")
    parser.add_argument("--spins", type=float, nargs="+", default=[0, 50, 100],
                        help="spin budgets in microseconds")
    parser.add_argument("--gaps", type=float, nargs="+", default=[0, 50, 1000],
                        help="requested delays between calls, in microseconds")
    args = parser.parse_args()
    if (args.samples < 1 or args.trials < 1 or not math.isfinite(args.idle_seconds)
            or args.idle_seconds <= 0
            or any(not math.isfinite(value) or value < 0 for value in args.spins + args.gaps)):
        parser.error("samples, trials, and idle-seconds must be positive; spins and gaps must be nonnegative")

    if len(set(args.spins)) != len(args.spins):
        parser.error("spin budgets must be distinct")

    # Only one pool exists at a time, so idle workers using the other policies
    # cannot consume CPU during a measurement. Rotate trial order to reduce
    # the effect of changing background load. Pool startup is not timed.
    latencies = {(spin, gap): [] for spin in args.spins for gap in args.gaps}
    actual_gaps = {(spin, gap): [] for spin in args.spins for gap in args.gaps}
    idle_cpu = {spin: [] for spin in args.spins}
    for trial in range(args.trials):
        spins = args.spins[trial % len(args.spins):] + args.spins[:trial % len(args.spins)]
        for spin in spins:
            with create_pool({"echo": echo, "cpu": worker_cpu_time}, workers=1,
                             spin_microseconds=spin, park_ms=args.park_ms) as pool:
                for _ in range(30):
                    assert pool.call.echo(1).result(timeout=10) == 1
                for gap in args.gaps:
                    for _ in range(args.samples):
                        if gap:
                            before_sleep = time.perf_counter_ns()
                            time.sleep(gap / 1_000_000)
                            actual_gaps[spin, gap].append((time.perf_counter_ns() - before_sleep) / 1000)
                        start = time.perf_counter_ns()
                        result = pool.call.echo(1).result(timeout=10)
                        elapsed_us = (time.perf_counter_ns() - start) / 1000
                        if result != 1:
                            raise AssertionError("incorrect worker result")
                        latencies[spin, gap].append(elapsed_us)

                before = pool.call.cpu(None).result(timeout=10)
                start = time.perf_counter()
                time.sleep(args.idle_seconds)
                after = pool.call.cpu(None).result(timeout=10)
                elapsed = time.perf_counter() - start
                idle_cpu[spin].append((after - before, elapsed))

    park = "notification-only" if args.park_ms is None else f"{args.park_ms:g} ms"
    print(f"Single worker; {args.trials} trials × {args.samples} calls per gap; park {park}; "
          "warmup/startup/shutdown excluded")
    print("Times are submission-to-result latency in microseconds; gaps are requested sleep durations.")
    for spin in args.spins:
        samples = idle_cpu[spin]
        cpu_ms = statistics.median(cpu * 1000 for cpu, _ in samples)
        elapsed = statistics.median(elapsed for _, elapsed in samples)
        cpu_percent = statistics.median(100 * cpu / elapsed for cpu, elapsed in samples)
        print(f"\nSpin {spin:g} µs; idle worker CPU median {cpu_ms:.3f} ms over "
              f"{elapsed:.3f} s ({cpu_percent:.3f}% of one core)")
        for gap in args.gaps:
            samples = latencies[spin, gap]
            extra = "" if not gap else f"; actual sleep median {statistics.median(actual_gaps[spin, gap]):.1f} µs"
            print(f"  gap {gap:g} µs: p50 {percentile(samples, .50):.1f}, "
                  f"p95 {percentile(samples, .95):.1f}, p99 {percentile(samples, .99):.1f} µs{extra}")


if __name__ == "__main__":
    main()
