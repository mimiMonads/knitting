#!/usr/bin/env python3
"""Reproduce the 8-byte pointer round-trip comparison (Linux, two cores)."""
import argparse
import hashlib
import itertools
import json
import os
from pathlib import Path
import platform
import random
import shutil
import statistics
import subprocess

ROOT = Path(__file__).resolve().parents[2]
parser = argparse.ArgumentParser(description=__doc__)
parser.add_argument('--output', type=Path, required=True)
parser.add_argument('--cpus', default='2,3')
parser.add_argument('--seconds', type=float, default=0.5)
parser.add_argument('--repetitions', type=int, default=5)
parser.add_argument('--smoke', action='store_true')
args = parser.parse_args()
assert args.seconds > 0 and args.repetitions > 0
cpus = list(map(int, args.cpus.split(',')))
assert len(cpus) == 2 and cpus[0] != cpus[1]
assert set(cpus) <= os.sched_getaffinity(0)
out = args.output.resolve()
out.mkdir(parents=True, exist_ok=False)
sources = sorted((ROOT / 'ipc').glob('*.hpp')) + [
    ROOT / 'ipc' / name for name in ['mapping.cpp', 'buffer.cpp', 'sender.cpp', 'receiver.cpp']
] + [ROOT / 'ipc/benchmarks' / name for name in ['pointer.cpp', 'pointer.py', 'support.hpp', 'checksum.hpp']]
hashes = {}
for source in sources:
    relative = source.relative_to(ROOT)
    target = out / 'sources' / relative
    target.parent.mkdir(parents=True, exist_ok=True)
    shutil.copy2(source, target)
    hashes[str(relative)] = hashlib.sha256(source.read_bytes()).hexdigest()
compiler = os.environ.get('CXX', 'g++')
metadata = dict(platform=platform.platform(), cpus=cpus, source_hashes=hashes,
                compiler=subprocess.check_output([compiler, '--version'], text=True),
                cpuinfo=Path('/proc/cpuinfo').read_text(), commands=[],
                smoke=args.smoke, seconds=args.seconds, repetitions=args.repetitions,
                git_status=subprocess.check_output(['git', 'status', '--short'], cwd=ROOT, text=True))
for width in [32, 64]:
    frozen = out / 'sources/ipc'
    command = [compiler, '-std=c++20', '-O3', '-flto', '-Wall', '-Wextra', '-Werror',
               f'-DKNITTING_IPC_QUEUE_SLOTS={width}', f'-I{frozen}',
               str(frozen / 'benchmarks/pointer.cpp')]
    command += [str(frozen / name) for name in ['mapping.cpp', 'buffer.cpp', 'sender.cpp', 'receiver.cpp']]
    command += ['-o', str(out / f'pointer{width}')]
    subprocess.run(command, check=True)
    metadata['commands'].append(command)
    metadata[f'binary{width}_sha256'] = hashlib.sha256((out / f'pointer{width}').read_bytes()).hexdigest()
(out / 'metadata.json').write_text(json.dumps(metadata, indent=2))

def run(case, rounds):
    width, mode, window = case
    command = [str(out / f'pointer{width}'), mode, str(window), str(rounds), *map(str, cpus)]
    result = subprocess.run(command, text=True, capture_output=True, timeout=65)
    if result.returncode:
        raise RuntimeError(f'{command}: {result.returncode}\n{result.stderr}')
    record = json.loads(result.stdout)
    record['command'] = command
    return record

cases = [(width, mode, window) for width, mode, window in itertools.product(
    [32, 64], ['fastforward', 'ipc-copy', 'ipc-direct'], [1, 32, 64]) if window <= width]
round_counts = {}
for case in cases:
    pilot = run(case, 5000 if args.smoke else 100000)
    round_counts[case] = 5000 if args.smoke else max(1000, min(100000000,
        int(100000 * args.seconds / pilot['seconds'])))
records = []
randomizer = random.Random(20261026)
with (out / 'runs.jsonl').open('w') as raw:
    for repetition in range(args.repetitions):
        randomizer.shuffle(cases)
        for case in cases:
            record = run(case, round_counts[case])
            record['repetition'] = repetition
            raw.write(json.dumps(record) + '\n')
            raw.flush()
            records.append(record)
        print(f'Finished repetition {repetition + 1}/{args.repetitions}', flush=True)
summary = []
for width, mode, window in sorted(cases):
    group = [r for r in records if (r['queue_slots'], r['mode'], r['window']) == (width, mode, window)]
    rates = [r['calls_per_second'] for r in group]
    summary.append(dict(queue_slots=width, mode=mode, window=window,
                        median_calls_per_second=statistics.median(rates),
                        min_calls_per_second=min(rates), max_calls_per_second=max(rates),
                        median_amortized_ns=statistics.median(r['amortized_ns'] for r in group)))
(out / 'summary.json').write_text(json.dumps(summary, indent=2))
lines = ['# Pointer round trips', '', 'FastForward is our algorithm reproduction, not an official source release.',
         '8-byte pointer request and reply; both processes dereference and validate every pointer.',
         'Scalar polling on two pinned cores, GCC -O3 -flto; setup and warmup excluded.',
         'Windows above one report amortized time, not individual latency.', '',
         '| Slots | Window | Mode | Median M round trips/s | Range | Amortized ns |',
         '| ---: | ---: | --- | ---: | ---: | ---: |']
for r in summary:
    lines.append(f"| {r['queue_slots']} | {r['window']} | {r['mode']} | "
                 f"{r['median_calls_per_second']/1e6:.2f} | "
                 f"{r['min_calls_per_second']/1e6:.2f}–{r['max_calls_per_second']/1e6:.2f} | "
                 f"{r['median_amortized_ns']:.2f} |")
ratios = [r['cpu_wall_ratio'] for r in records]
lines += ['', f'CPU sum / wall: minimum {min(ratios):.3f}, median {statistics.median(ratios):.3f}.',
          f"Validated {sum(r['calls'] for r in records):,} measured round trips.",
          'Smoke results are correctness checks only.' if args.smoke else 'Five repetitions by default; randomized case order.']
(out / 'report.md').write_text('\n'.join(lines) + '\n')
print('\n'.join(lines))
