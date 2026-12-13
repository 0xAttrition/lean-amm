#!/bin/sh
# Run from inside the published source snapshot, under lake env.
set -eu
export LEAN_NUM_THREADS=4
here=$(CDPATH='' cd -- "$(dirname -- "$0")" && pwd)
sha256sum --quiet -c SOURCE-SHA256SUMS
printf '%s  %s\n' '487a7a9b77bdb4a2f12bea1482d107440af0ebce31aad5214338e36756d8e640' 'build/lean_amm_v2.so' | sha256sum -c -
out=$(mktemp -d)
trap 'rm -f "$out/Settlement.olean" "$out/Settlement.olean.private" "$out/Settlement.olean.server" "$out/Settlement.ir" "$out/Settlement.olean.hash" "$out/Settlement.ilean" "$out/Settlement.ilean.hash" "$out/Settlement.trace" "$out/Settlement.c"; rmdir "$out"' EXIT
export LEAN_PATH="$out:${LEAN_PATH:?Run from the snapshot under lake env}"
nice -n 19 lean -j4 -M 8192 --root="$here" -o "$out/Settlement.olean" "$here/Settlement.lean"
nice -n 19 lean -j4 -M 8192 --root="$here" "$here/CheckSettlement.lean"
