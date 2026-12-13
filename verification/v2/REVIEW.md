# AMM v2 review brief

**Scope.** Review mainnet [E7t84…CDJs](https://explorer.solana.com/address/E7t84KhzNoYonT5UmzYKPVvW3WJKazj2Q34A1fhiCDJs) and the [pinned executable and proof replay](README.md#replay). The 44,616-byte ELF hashes to `487a7a9b77bdb4a2f12bea1482d107440af0ebce31aad5214338e36756d8e640`. Confirm this prefix and the zero-filled remainder of the program allocation independently. The program remains upgradeable.

**Decision.** Keep the upgrade authority while the obligations below remain open. A change to the executable needs a new proof review. A Fair Launch settlement adapter can also depend on the full padded payload, so check downstream pins before any code or allocation change.

## What the internal review checked

The review compared the signer instruction certificate with the executable, traced the prerequisites of the swap theorems and examined negative controls. The earlier invocation proof admits a branch with zero seed groups. The new [signer proof](Transfer.md) rules out that branch for the specified arguments and four-account payout. We also separated wallet debits from spendable credits after observing that one withheld unit invalidates the full-credit equations.

## Questions for an independent reviewer

| Priority | Obligation | Evidence needed to close it |
| --- | --- | --- |
| 1 | Reachable writes and transfer arguments | Derive `Sites`, `HelperSites` and `Arguments` from ordinary swap entry conditions and the bytes. Include all admitted input layouts. A successful replay checks one trace. |
| 2 | Pricing and books | Derive the selected rate, the quantity saved by the caller, and all six pool postings from the actual execution. Include both directions, dynamic fees, compounding and edge arithmetic. |
| 3 | Token authority | Bind the signer seeds to the canonical pool address and bump and prove the runtime's signer and account privilege checks. Compare the kit handler with the exact SPL Token and Token-2022 builds and feature set. |
| 4 | Token extensions and failure | Establish the active epoch fee, actual withheld fields, output extras and hook behavior. Verify atomic rollback, alias handling and changed account lengths. Classify unsupported paths explicitly. |
| 5 | Whole-program scope | Review the other instruction handlers, position custody, permanent locks, admin powers, liveness and dependencies. The swap result alone cannot justify making the entire program immutable. |

## Reproduction and reporting

Start from a fresh checkout at the revision under review. Follow [the replay instructions](README.md#replay) on an isolated machine. Record the Git SHA, toolchain, ELF and padded hashes, feature set, archive digest, theorem names and full hypotheses. Check that the declaration scan rejects any unexpected axiom. Report a counterexample with synthetic account data and a local reproducer, together with the earliest failed condition or observed effect. Keep findings that could affect live deposits private until remediation.

**Runtime cross-check.** An internal LiteSVM run with both tokens using transfer-fee extensions exercised eight swaps in both directions across four fee configurations. It checked spendable and withheld balances separately. A minimum one unit above the net credit was rejected and seven account snapshots remained unchanged. This was a finite internal test with the pinned AMM executable. The public Lean replay linked in the README uses synthetic handlers and can be run independently. External review is still outstanding.
