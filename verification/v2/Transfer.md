# What the payout asks the token program to do

The AMM uses the same transfer helper for user payments and payouts. One branch passes signer seeds to the runtime. The other uses an existing signature. [Transfer.lean](Transfer.lean) proves how the compiled helper builds the signer request, then specifies which additional facts bind it to the original swap.

## What follows from the instructions

[The replay](README.md#replay) checks `Signer.signerOK` against the pinned AMM v2 executable. It checks the instructions at 44 sites, the stack register and all possible entries to the relevant blocks, including saved return addresses. These checks are on code. They require no transaction traces.

For paths from entry zero reaching the syscall with two callers, the following facts hold in the ordinary interpreter, regardless of earlier token behavior.

- **Signed branch at PC 1222.** `Signer.signed` derives one group with three slices. The first is the four bytes of `auth`. The second has a nonzero key pointer and length 32. The third contains one bump byte. The key pointer and bump come from the helper’s saved arguments. The header builder stores length 10 and the same account count passed to the syscall. The instruction pointer sent to the syscall comes from a saved argument.
- **Unsigned branch at PC 1230.** `Signer.unsigned` proves that the saved key pointer is zero. A program that merely jumps into the middle of the builder would invalidate the control-flow certificate.

## What still has to be checked on a swap

`Signer.descriptor` uses the input layout, the parsed records and the local `spills` checks to tie the helper’s saved pointers to its header and buffers. The saved key pointer must identify the first byte of the original pool key, and the pool key and bump must agree with the original input. The layout makes this pointer nonzero, ruling out the unsigned branch. The proof then follows the actual decoded header, including its metadata pointer, count, payload location and size.

`Signer.ordinary` applies to ordinary successful swaps with a **positive minimum output**, the pinned instruction certificates, the `SwapCalls` memory contract and the `Arguments` pre-call checks. The latter include `spills` and `remaining` at every reached payout site. They restrict this result to four accounts with no extra output accounts. The arguments still require the following bindings.

| Inner request | Swap record | Privileges requested |
| --- | --- | --- |
| Output vault | 6 | Writable |
| Output mint | 4 | Read only |
| Receiving account | 8 | Writable |
| Pool authority | 2 | Read only, signer |

Checks bind the public keys, account pointers, lengths, role flags, token program, mint and decimals. The requested amount must equal the caller’s amount in the swap stack frame. Establishing these facts for every possible swap, and deriving that amount from the pricing formula, are separate obligations. The checks do not use the CPI result or any post-transfer balance.

`Signer.effect` adds the kit's default token handler and supported syscall certificate. At that specific invocation, the requested amount leaves the output vault and reaches the receiving account. The other two token balances and the identity comparisons are preserved. The external SPL and Token-2022 implementations, PDA derivation, signature enforcement, transfer fees, hooks and transaction rollback remain outside that result.

## From one request to the entire swap

`Signer.settled_request` combines the request with [ordinary settlement](Ordinary.lean). Under the default handler, the two ordinary site hypotheses also imply the helper memory contract. Under those hypotheses, the argument bindings and the other assumptions above, the same execution meets the minimum output at exit and includes the signed payout with its exact local debit and credit. This does not equate a single call's quantity to the wallet's net change over an entire execution.

For a terminating run, `Signer.argument_characterization` proves that the finite `inspectArguments` pass at the same fuel is equivalent to the `Arguments` hypothesis. The corresponding [site characterization](Ordinary.lean) handles the two ordinary site hypotheses. Replay tests these conditions for specific inputs. Proving them for all successful swaps remains open.

## Regression tests

[CheckTransfer.lean](CheckTransfer.lean) checks the code certificate, rejects 44 individual instruction deletions and eight code edits, and exercises both finite passes on five successful synthetic swaps. It also rejects a one-step argument inspection for each swap. It rejects 59 altered arguments per payout, including changes to each metadata entry, account-info bindings, amount, decimals, program, seed-key argument and bump. The fixture with withheld credit exercises only the request checks. Its modified token handler is outside the exact-credit theorem.
