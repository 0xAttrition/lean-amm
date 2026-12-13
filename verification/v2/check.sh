#!/bin/sh
# Run from inside the published source snapshot, under lake env.
set -eu
export LEAN_NUM_THREADS=4
here=$(CDPATH='' cd -- "$(dirname -- "$0")" && pwd)
sha256sum --quiet -c SOURCE-SHA256SUMS
printf '%s  %s\n' '487a7a9b77bdb4a2f12bea1482d107440af0ebce31aad5214338e36756d8e640' 'build/lean_amm_v2.so' | sha256sum -c -
out=$(mktemp -d)
trap 'rm -f "$out/Settlement.olean" "$out/Payout.olean" "$out/CpiFrame.olean" "$out/Output.olean" "$out/Ordinary.olean" "$out/Transfer.olean" "$out/NetFees.olean"; rmdir "$out"' EXIT
export LEAN_PATH="$out:${LEAN_PATH:?Run from the snapshot under lake env}"
for module in Settlement Payout CpiFrame Output Ordinary Transfer NetFees; do
  nice -n 19 lean -j2 -M 6144 -DwarningAsError=true --root="$here" -o "$out/$module.olean" "$here/$module.lean"
  nice -n 19 lean -j2 -M 6144 -DwarningAsError=true --root="$here" "$here/Check$module.lean"
done
nice -n 19 lean -j2 -M 6144 -DwarningAsError=true --root="$here" "$here/Axioms.lean"
