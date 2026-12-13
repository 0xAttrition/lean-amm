# Checking settlement on Lean AMM v2

`Settlement.lean` extends the published Lean proofs for the mainnet executable with SHA-256 `487a7a9b77bdb4a2f12bea1482d107440af0ebce31aad5214338e36756d8e640`. The proof is about this executable under the kit’s interpreter. A later upgrade would require a new check.

## What the theorem says

For a tag 3 input satisfying the layout conditions, the instruction certificates and a successful monitored run, `Settlement.settled` proves an ordinary interpreter exit with the same state. The original output account gains at least the requested minimum measured at exit. Each token vault still covers its recorded reserves, LP fees and protocol fees. The checks use natural numbers so a wrapped difference cannot satisfy an inequality.

The proof combines the compiled minimum-output guard with two checks of the observed output balance. At the first read the value must match the entry balance. At the second read it must match the exit balance. The executable checks the minimum between those observations. The monitor never compares the final increase directly to the user's minimum.

The compiled entry check establishes vault coverage before the swap. The additional check requires each vault’s change in assets to cover its change in obligations. In particular, it rejects erosion of a pre-existing surplus even if the vault would remain solvent. For records 5 to 8 we also **check** that the serialized keys, program owners, data lengths, token mints and token owners agree between entry and exit.

## Limits and review status

The monitor is an offline replay tool. It adds no guard to the deployed program. There is no proof here that every ordinary successful run passes it. Identity preservation and nondecreasing backing margins are monitored conditions. They do not establish initial authorization, valid token program behavior, correct fee provenance, genuine ownership of a wallet, or solvency under every possible external call.

The fixtures use the existing synthetic token and CPI model. A separate review of the byte offsets and proof scope found no offset errors. This is not a security audit. Before considering immutability, derive the external effects from validated CPI descriptors and token semantics, remove the reliance on monitored writes, and check authorization, hooks, rollback, liveness and remaining handlers against the exact candidate build.

## Replay

From the root of this repository with Git, curl, tar, sha256sum and elan installed, run the following in a Linux shell. The upstream script pins Lean and both dependencies, rebuilds the executable and checks the earlier proofs. Use a fresh directory.

```sh
set -eu
extension="$PWD/verification/v2"
work=$(mktemp -d)
cd "$work"
curl -fsSL 'https://proofs.leanclient.app/amm-evidence/lean-amm-v2-487a7a9b77bd-d2997fd3f6e6ad27.tar.gz' -o proofs.tar.gz
printf '%s  %s\n' '446521b8b312acb8ea0c00f1bbbac9fde49620ba495959f0fbb1afb699595464' proofs.tar.gz | sha256sum -c -
tar -xzf proofs.tar.gz
cd lean-amm-v2-487a7a9b77bd-d2997fd3f6e6ad27
nice -n 19 sh replay.sh
LEAN_NUM_THREADS=4 nice -n 19 lake --no-cache env sh "$extension/check.sh"
```

Expect only `propext`, `Classical.choice` and `Quot.sound` for the theorem. The finite replay checks five positive swaps covering both directions. For each it independently mutates the final token owner, output balance and vault backing and requires rejection of each corrupted state. These fifteen negative tests are regression evidence. They do not enumerate all executions.
