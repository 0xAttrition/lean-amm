# Checking settlement on Lean AMM v2

These modules extend the published Lean proofs for the mainnet executable with SHA-256 `487a7a9b77bdb4a2f12bea1482d107440af0ebce31aad5214338e36756d8e640`. The claims concern this executable under the kit’s interpreter. A later upgrade would require a new check.

At finalized mainnet slot 481,104,686 the ELF matched the first 44,616 bytes of the deployment, followed by 44,616 zero bytes. The full padded payload hashes to `a63b91054d46052e87021c84cf9904d2f368b8385ca6a59a3b91c6d21fa4181d`. The [review brief](REVIEW.md) lists the remaining obligations.

## Ordinary swap execution

[`Ordinary.settled`](Ordinary.lean) starts with a successful tag 3 exit in the ordinary `Spec.run` interpreter. Under the conditions below, the original receiving account gains at least the specified minimum at exit. The four token records retain their serialized identity fields. The input vault gains exactly what the input wallet loses, and the output wallet gains exactly what the output vault loses. These statements compare natural numbers, so unsigned wrap cannot satisfy them.

The proof uses local facts about how each instruction can write. It derives the balance changes over the entire execution, including the instructions before the first balance read and after the last one. In particular, the minimum theorem needs no equality between a balance at a special program counter and an entry or exit balance.

| Required evidence | Scope |
| --- | --- |
| Instruction certificates, entry point and tag | The v2 swap control flow, checked against the executable, and a correctly laid out serialized input |
| `Sites` | Every reached direct store and clock write ends before the first vault. Every reached invocation has the token transfer shape and connects the original balance pointers for records 7 to 5 or 6 to 8. |
| `HelperSites` | Nested stores and clock writes stay inside the helper write range. For token calls, isolation follows from the decoded balance addresses and the model's writeback semantics. |
| Default CPI handler | Successful token transfers debit and credit the same amount in the kit's token model. This model omits signer authorization, real transfer fees and hooks. |

The site conditions are explicit hypotheses. [`site_characterization`](Ordinary.lean) proves that on a terminating run the finite `inspectSites` pass checks exactly these local hypotheses. It checks addresses and descriptors before instructions execute. The proof that *all* successful swaps satisfy those conditions remains open.

### Vault backing and the source quote

`Ordinary.backed` adds two requirements. The compiled entry coverage certificate checks the original vault obligations. A separate `reconciles` comparison re-runs the source `swapStep` using a supplied fee rate. It checks the two wallet changes and all six resulting reserve, LP-fee and protocol-fee fields. The comparison never reads an exit vault balance. The theorem then proves that each vault's assets cover its recorded obligations at exit and that its exact initial excess is preserved.

The supplied rate still needs to be linked to the fee actually selected by the program. The comparison uses the gross instruction amount at offset 2 and assumes full output credit. The program prices using the *measured* input vault credit. These coincide in the full-credit examples. Proving those pool postings and fee selection directly from arbitrary compiled runs remains open.

[`CheckOrdinary.lean`](CheckOrdinary.lean) exercises five successful swaps across both directions, including prior fees and surplus. It checks 20 invalid instruction footprints and 30 modified pool fields. Two negative controls withhold one unit from either the input or output credit. Both can pass the local address tests and break exact pair conservation. The reverse input fixture uses the Token-2022 program ID. Both controls use synthetic handlers and execute no external token binary.

### Token-2022 fees and spendable balances

[`NetFees.measured_credit`](NetFees.lean) proves that the source `pullIn` returns the actual increase in the input vault's balance on success, even if the transfer implementation is supplied externally. For a transfer that obeys the supplied fee rule, `priced_credit` derives the spendable amount from the gross debit. This rule rounds the basis-point fee up and applies a cap, as in the [Token-2022 calculation](https://github.com/solana-program/token-2022/blob/main/interface/src/extension/transfer_fee/mod.rs).

`NetFees.backed` combines the compiled entry coverage certificate with a separate reconciliation of four balance changes, the source price and six pool fields. It proves conservation including the calculated withheld amounts and exact preservation of both vault margins. The reconciliation checks the external effects as hypotheses. It does not decode the active epoch or withheld extension balances, validate a transfer hook or establish a minimum for every fee-bearing swap.

[`CheckNetFees.lean`](CheckNetFees.lean) exercises eight synthetic swaps with input, output and two-sided fees. It rejects 16 fee-rule substitutions and 32 balance changes. The [review brief](REVIEW.md) separates this check from external program tests and lists the open obligations.

## Earlier monitored settlement

For a tag 3 input satisfying the layout conditions, the instruction certificates and a successful monitored run, `Settlement.settled` proves an ordinary interpreter exit with the same state. The original output account gains at least the requested minimum measured at exit. Each token vault still covers its recorded reserves, LP fees and protocol fees. The checks use natural numbers so a wrapped difference cannot satisfy an inequality.

The proof combines the compiled minimum-output guard with two checks of the observed output balance. At the first read the value must match the entry balance. At the second read it must match the exit balance. The executable checks the minimum between those observations. The monitor never compares the final increase directly to the user's minimum.

The compiled entry check establishes vault coverage before the swap. The additional check requires each vault’s change in assets to cover its change in obligations. In particular, it rejects erosion of a pre-existing surplus even if the vault would remain solvent. For records 5 to 8 we also **check** that the serialized keys, program owners, data lengths, token mints and token owners agree between entry and exit.

## Where the output comes from

For a positive minimum, `Payout.checked_positive` locates a successful invocation in the compiled swap. The certificate admits the branch at PC 1222 with one signer seed group and the branch at PC 1230 with none. The [descriptor proof](Transfer.md) examines the signing information separately. A zero return code alone says nothing about the recipient or the amount. Two other checks address this gap.

* `CpiFrame.clear_bytes` shows that a range outside the model's possible write regions keeps its bytes across an invocation, even with an arbitrary handler. The range check accounts for permitted account growth.
* `Output.checked_payout` links that call to the kit's default handler. Given the instruction certificates, a successful monitored swap, a positive minimum and the descriptor checks, the output vault (6) loses exactly the requested transfer amount and the receiving token account (8) gains the same amount. Across that call, balances in 5 and 7 stay unchanged. Each identity comparison against the original records has the same Boolean result on either side of the call. A pre-existing mismatch can therefore remain a mismatch. The ordinary whole-run theorem above starts from the original records and establishes true identity comparisons at exit. The requested amount here comes from the invocation. The separate settlement theorem concerns the final minimum.

These are conditional results about the interpreter. The descriptor monitor runs on a trace and the payout equation assumes the default handler at entry. It does not prove equivalence to deployed SPL Token, Token-2022, transfer fees or arbitrary hooks.

## Limits and review status

All replay checks run offline and add no guard to the deployed program. The earlier settlement result uses monitored identity and backing conditions. The ordinary results use the local conditions and model described above. They do not establish initial authorization, valid token program behavior, correct fee provenance, genuine ownership of a wallet, or solvency under every possible external call.

The fixtures use the existing synthetic token and CPI model. A separate review of the byte offsets and proof scope found no offset errors. This is not a security audit. Before considering immutability, establish how the external token programs handle each allowed descriptor, prove the reachable write and pricing conditions for the deployed instructions, and check authorization, hooks, rollback, liveness and remaining handlers against the exact candidate build.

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

The inventory checks all 394 theorem declarations across seven modules, including generated and private declarations, for dependencies outside `propext`, `Classical.choice` and `Quot.sound`. Five positive swaps cover both directions. The checks reject 15 corrupted exits, 25 instruction deletions, two syscall substitutions and 100 changes to transfer descriptors across both legs. They also check a synthetic withheld credit, four positive-minimum payouts and rejection of an unknown syscall. The [signer checks](Transfer.md#regression-tests) and the ordinary and fee checks above run in the same script. These finite tests do not enumerate all executions.
