"""Compare warmed worker pools. Run: python3 python/bench_workers.py

The benchmark intentionally uses small payloads and identical functions and
worker counts. It measures complete batches, including submission and result
collection, but excludes pool startup, warmup, and shutdown.
"""

import argparse
from concurrent.futures import ProcessPoolExecutor, ThreadPoolExecutor
import multiprocessing
import statistics
import time

from knitting import create_pool


def small(value):
    return value + 1


def cpu_work(rounds):
    value = 0
    for i in range(rounds):
        value = (value * 3 + i) % 1000000007
    return value


def io_wait(milliseconds):
    time.sleep(milliseconds / 1000)
    return milliseconds


def measure(submit, argument, count, expected):
    start = time.perf_counter()
    calls = [submit(argument) for _ in range(count)]
    results = [call.result() for call in calls]
    elapsed = time.perf_counter() - start
    if not all(result == expected for result in results):
        raise AssertionError("worker returned an incorrect result")
    return elapsed


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--workers", type=int, default=4)
    parser.add_argument("--repeats", type=int, default=3)
    parser.add_argument("--small-count", type=int, default=400)
    parser.add_argument("--cpu-count", type=int, default=24)
    parser.add_argument("--cpu-rounds", type=int, default=250000)
    parser.add_argument("--io-count", type=int, default=40)
    args = parser.parse_args()
    if min(args.workers, args.repeats, args.small_count, args.cpu_count, args.cpu_rounds, args.io_count) < 1:
        parser.error("all arguments must be positive")

    ctx = multiprocessing.get_context("spawn")
    expected_cpu = cpu_work(args.cpu_rounds)
    with (create_pool({"small": small, "cpu": cpu_work, "io": io_wait}, workers=args.workers,
                      max_result_bytes=4096) as knitting,
          ThreadPoolExecutor(max_workers=args.workers) as threads,
          ProcessPoolExecutor(max_workers=args.workers, mp_context=ctx) as processes):
        pools = {
            "knitting": (knitting.call.small, knitting.call.cpu, knitting.call.io),
            "threads": (lambda x: threads.submit(small, x),
                        lambda x: threads.submit(cpu_work, x),
                        lambda x: threads.submit(io_wait, x)),
            "processes": (lambda x: processes.submit(small, x),
                          lambda x: processes.submit(cpu_work, x),
                          lambda x: processes.submit(io_wait, x)),
        }
        # Long enough to start all process workers before recording times.
        for small_submit, cpu_submit, io_submit in pools.values():
            measure(small_submit, 1, args.workers * 4, 2)
            measure(cpu_submit, 10000, args.workers * 4, cpu_work(10000))
            measure(io_submit, 20, args.workers * 4, 20)

        times = {name: {"small": [], "cpu": [], "io": []} for name in pools}
        names = list(pools)
        for trial in range(args.repeats):
            # Rotate order to reduce systematic ordering effects.
            for name in names[trial % len(names):] + names[:trial % len(names)]:
                small_submit, cpu_submit, io_submit = pools[name]
                times[name]["small"].append(measure(small_submit, 1, args.small_count, 2))
                times[name]["cpu"].append(measure(cpu_submit, args.cpu_rounds,
                                                  args.cpu_count, expected_cpu))
                times[name]["io"].append(measure(io_submit, 10, args.io_count, 10))

    print(f"Workers: {args.workers}; trials: {args.repeats}; startup/warmup/shutdown excluded")
    for workload, count in (("small", args.small_count), ("cpu", args.cpu_count), ("io", args.io_count)):
        print(f"\n{workload}: {count} calls" +
              (f", {args.cpu_rounds} Python loop iterations/call" if workload == "cpu" else
               ", 10 ms sleep/call" if workload == "io" else ""))
        for name in names:
            samples = times[name][workload]
            median = statistics.median(samples)
            print(f"  {name:9s} {median:.4f} s median  {count / median:,.1f} calls/s  "
                  f"samples: {', '.join(f'{sample:.4f}' for sample in samples)}")


if __name__ == "__main__":
    main()
