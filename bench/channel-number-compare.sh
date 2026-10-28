#!/usr/bin/env bash
# Recreate the recorded pre-optimization baseline and alternate with current code.
set -euo pipefail
cd "$(dirname "$0")/.."
source_tmp=src/channel/knit-channel-number-baseline.tmp.ts
bench_tmp=bench/channel-number-baseline.tmp.ts
peer_tmp=bench/fixtures/channel-peer-number-baseline.tmp.ts
for path in "$source_tmp" "$bench_tmp" "$peer_tmp"; do
  if [[ -e "$path" ]]; then
    printf 'Refusing to overwrite %s\n' "$path" >&2
    exit 1
  fi
done
cleanup() { rm -f "$source_tmp" "$bench_tmp" "$peer_tmp"; }
trap cleanup EXIT
cp src/channel/knit-channel.ts "$source_tmp"
patch -s --fuzz=0 "$source_tmp" < bench/fixtures/channel-number-baseline.patch
python3 - <<'PY'
from pathlib import Path
p = Path('bench/fixtures/channel-peer.ts').read_text()
old = '../../src/channel/knit-channel.ts'
assert old in p
Path('bench/fixtures/channel-peer-number-baseline.tmp.ts').write_text(p.replace(old, '../../src/channel/knit-channel-number-baseline.tmp.ts'))
p = Path('bench/channel.ts').read_text()
old_source = '../src/channel/knit-channel.ts'
old_peer = './fixtures/channel-peer.ts'
assert old_source in p and old_peer in p
Path('bench/channel-number-baseline.tmp.ts').write_text(p.replace(old_source, '../src/channel/knit-channel-number-baseline.tmp.ts').replace(old_peer, './fixtures/channel-peer-number-baseline.tmp.ts'))
PY
runs=${KC_RUNS:-8}
host_cpu=${KC_HOST_CPU:-0}
peer_cpu=${KC_PEER_CPU:-1}
if [[ ! "$runs" =~ ^[1-9][0-9]*$ || ! "$host_cpu" =~ ^[0-9]+$ || ! "$peer_cpu" =~ ^[0-9]+$ || "$host_cpu" == "$peer_cpu" ]]; then
  printf 'KC_RUNS must be positive and host/peer CPUs must be distinct integers\n' >&2
  exit 1
fi
for ((run = 1; run <= runs; run++)); do
  if ((run % 2 == 0)); then order=(optimized baseline); else order=(baseline optimized); fi
  for variant in "${order[@]}"; do
    if [[ "$variant" == baseline ]]; then entry="$bench_tmp"; else entry=bench/channel.ts; fi
    KC_PEER_CPU="$peer_cpu" KC_VALUE=number KC_SYNC=1 KC_VARIANT="$variant" \
      KC_BATCH="${KC_BATCH:-100}" KC_SAMPLES="${KC_SAMPLES:-5000}" \
      KC_WARMUP="${KC_WARMUP:-1000}" taskset -c "$host_cpu" \
      node --no-warnings --experimental-transform-types "$entry"
  done
done
