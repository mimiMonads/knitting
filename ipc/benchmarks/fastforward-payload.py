#!/usr/bin/env python3
"""Compare FastForward pointer-to-payload traffic with buffer IPC, 8 B–64 KiB."""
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
parser.add_argument('--seconds', type=float, default=0.3)
parser.add_argument('--repetitions', type=int, default=5)
parser.add_argument('--sizes', default='8,64,128,256,512,513,1024,4096,16384,65536')
parser.add_argument('--windows', default='1,64')
parser.add_argument('--modes', default='ff-direct,ipc-direct,ff-copy,ipc-copy')
parser.add_argument('--smoke', action='store_true')
args = parser.parse_args()
assert args.seconds > 0 and args.repetitions > 0
cpus = list(map(int, args.cpus.split(',')))
sizes = list(map(int, args.sizes.split(',')))
windows = list(map(int, args.windows.split(',')))
modes = args.modes.split(',')
assert len(cpus) == 2 and cpus[0] != cpus[1]
assert set(cpus) <= os.sched_getaffinity(0)
assert sizes and all(8 <= size <= 65536 for size in sizes)
assert windows and all(1 <= window <= 64 for window in windows)
assert modes and set(modes) <= {'ff-direct', 'ipc-direct', 'ff-copy', 'ipc-copy'}
out = args.output.resolve()
out.mkdir(parents=True, exist_ok=False)
sources = sorted((ROOT / 'ipc').glob('*.hpp')) + [
    ROOT / 'ipc' / name for name in ['mapping.cpp', 'buffer.cpp', 'sender.cpp', 'receiver.cpp']
] + [ROOT / 'ipc/benchmarks' / name for name in [
    'fastforward-payload.cpp', 'fastforward-payload.py', 'support.hpp', 'checksum.hpp', 'checksum.cpp']]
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
                options=vars(args) | {'output': str(out)},
                git_status=subprocess.check_output(['git', 'status', '--short'], cwd=ROOT, text=True))
frozen = out / 'sources/ipc'
# One opaque checksum function for all modes. It cannot be folded into the caller.
commands = [[compiler, '-std=c++20', '-O3', '-fno-lto', '-c',
             str(frozen / 'benchmarks/checksum.cpp'), '-o', str(out / 'checksum.o')]]
command = [compiler, '-std=c++20', '-O3', '-flto', '-Wall', '-Wextra', '-Werror',
           '-DKNITTING_IPC_QUEUE_SLOTS=64', f'-I{frozen}',
           str(frozen / 'benchmarks/fastforward-payload.cpp')]
command += [str(frozen / name) for name in ['mapping.cpp', 'buffer.cpp', 'sender.cpp', 'receiver.cpp']]
command += [str(out / 'checksum.o'), '-o', str(out / 'payload64')]
commands.append(command)
for command in commands:
    subprocess.run(command, check=True)
metadata['commands'] = commands
metadata['binary_sha256'] = hashlib.sha256((out / 'payload64').read_bytes()).hexdigest()
(out / 'metadata.json').write_text(json.dumps(metadata, indent=2))

def run(case, rounds):
    size, window, mode = case
    command = [str(out / 'payload64'), mode, str(size), str(window), str(rounds), *map(str, cpus)]
    result = subprocess.run(command, text=True, capture_output=True, timeout=65)
    if result.returncode:
        raise RuntimeError(f'{command}: {result.returncode}\n{result.stderr}')
    record = json.loads(result.stdout)
    record['command'] = command
    return record

cases = list(itertools.product(sizes, windows, modes))
round_counts = {}
for case in cases:
    size, window, _ = case
    rounds = max(16, min(20000, 1048576 // (size * window)))
    pilot = run(case, rounds)
    if not args.smoke and pilot['seconds'] < 0.02:
        rounds = max(rounds, min(100000000, int(rounds * 0.025 / pilot['seconds'])))
        pilot = run(case, rounds)
    round_counts[case] = rounds if args.smoke else max(16, min(100000000,
        int(rounds * args.seconds / pilot['seconds'])))
print(f'Calibration passed for {len(cases)} cases.', flush=True)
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
for size, window, mode in sorted(cases):
    group = [r for r in records if (r['bytes'], r['window'], r['mode']) == (size, window, mode)]
    rates = [r['calls_per_second'] for r in group]
    summary.append(dict(bytes=size, mode=mode, window=window,
                        median_calls_per_second=statistics.median(rates),
                        min_calls_per_second=min(rates), max_calls_per_second=max(rates),
                        median_payload_gb_per_second=statistics.median(r['payload_gb_per_second'] for r in group),
                        median_amortized_ns=statistics.median(r['amortized_ns'] for r in group)))
(out / 'summary.json').write_text(json.dumps(summary, indent=2))
lines = ['# FastForward payload sweep', '',
         'FastForward is our reproduction with a fixed shared-buffer pool, not an official release.',
         'Both paths fill every payload byte; the same opaque checksum reads every byte.',
         'IPC uses scalar receive; FastForward queues 8-byte pointers to payloads.',
         f'{args.repetitions} repetitions, CPUs {cpus}, target {args.seconds}s/sample.', '',
         '| Bytes | Window | Mode | Median M round trips/s | Range M/s | Amortized ns | Payload GB/s |',
         '| ---: | ---: | --- | ---: | ---: | ---: | ---: |']
for r in summary:
    lines.append(f"| {r['bytes']} | {r['window']} | {r['mode']} | "
                 f"{r['median_calls_per_second']/1e6:.3f} | "
                 f"{r['min_calls_per_second']/1e6:.3f}–{r['max_calls_per_second']/1e6:.3f} | "
                 f"{r['median_amortized_ns']:.2f} | {r['median_payload_gb_per_second']:.3f} |")
ratios = [r['cpu_wall_ratio'] for r in records]
lines += ['', f'CPU sum / wall: minimum {min(ratios):.3f}, median {statistics.median(ratios):.3f}.',
          f"Validated {sum(r['calls'] for r in records):,} measured round trips.",
          'Smoke results are correctness checks only.' if args.smoke else 'Case order randomized for each repetition.']
(out / 'report.md').write_text('\n'.join(lines) + '\n')
print('\n'.join(lines))
