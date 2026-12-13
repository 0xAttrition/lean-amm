# Finalized Lean AMM v2 history

The read-only v2 routes use one shared snapshot. A refresh runs at startup and once a minute. A timer cannot overlap a refresh. Requests never start RPC work, and data older than three minutes returns 503. The server publishes pool state and history together. A history error leaves the pool view available with its own slot. Readers must treat missing history as unknown.

The server checks the pinned mainnet program and deployed bytes on each refresh. Only finalized transactions up through the verified slot are included. Legacy, v0 and v1 transactions are supported. A missing response or an undecodable swap creates a coverage gap. Do not use partial volume as a full-day total. To run without the v2 reads set the server option `AMM_HISTORY_DISABLED=1` before launch.

The response reports `programFrozen` and `upgradeAuthority`. A frozen deployment must still match the pinned executable and be read after its deployment slot. While upgrades are possible the authority must match the release record. The loader can retain unused bytes in a header after revocation, so the authority option tag determines which state applies.

## GET routes

All addresses use base58. Amounts and on-chain counters use decimal strings of raw units. Version 2 responses include the pinned program, digest, deployment and verification slots and an update time in milliseconds.

| Route | Query | Result |
| --- | --- | --- |
| `/v2/activity` | None | The last 1,024 trades in the covered window and observed OpenPool times for the web feed. The start advances past gaps and clipped rows. |
| `/v2/pools` | Optional `pool`, `mint`, `after`, `limit` | Each side has real `reserve`, pricing-only `virtual`, LP `owed`, unclaimed `protocol`, `book`, vault `balance` and token program. |
| `/v2/positions` | Optional `pool`, `nft`, `after`, `limit` | Stored position, NFT mint, unlocked, permanent and vesting balances, release schedule, fee checkpoints and pending counters. |
| `/v2/trades` | Required `pool`, optional `limit` from 1 to 200 | Most recent decoded executions first, with coverage. |
| `/v2/chart` | Required `pool`, optional `since` and `interval` of 60 to 86400 seconds | Execution-price candles, default 300 seconds. No artificial trades in empty buckets. |
| `/v2/volume` | Required Unix seconds `start` and `end` | Mint totals over the half-open interval from start up to, excluding, end. |

Pool and position pages default to 50 rows, up to 100. Use `nextAfter` as the next page's `after` with the same filters. A new refresh can change later pages.

## Accounting and data limits

- The index checks the finalized genesis hash, loader accounts, program data address, release authority, allocation, size, SHA-256 and trailing zeros against the candidate pins. Stale snapshots over three minutes old and failed deployment checks cause HTTP 503.
- Pool identity, mints and vaults are reread together per batch at the returned slot. Each vault must cover `reserve + owed + protocol`. The spendable token balance excludes Token-2022 withheld fees. Excess donations and virtual liquidity never enter TVL. An impaired pool or missing verified valuation returns null TVL. Authority flags describe pool creation. Read the current mints separately.
- Positions have their own scan slot. Pending counters exclude unrecorded accrual since settlement. Refresh the position, pool and wallet's NFT holding together before interpreting claims, lock expiry or ownership.
- History covers a bounded recent sample of at most 256 finalized program signatures, with at most 64 uncached transaction reads per refresh. It starts after the pinned deployment slot. `coverage.indexedFrom` and `coverage.indexedThrough` bound complete time queries. The first and last visible candle can be partial. A null lower bound means no complete interval is known. This is unsuitable for all-time totals.
- For v2 instruction 3, decode the two ordered Token Program TransferChecked calls. `in` is the gross input debit, `vaultIn` the input credit, `vaultOut` the outgoing vault debit and `out` the recipient credit. Token-2022 legs also require isolated, matching pre/post token balances. Unknown, missing, hook-dependent or overlapping effects become coverage gaps. The recent trades list exposes the unresolved count. Affected chart and volume requests return 503.
- The volume map sums gross input per mint. Input and output transfer fees have separate maps. Historical AMM fees remain null because executed transfers alone do not establish historical volatility, fee growth or the gross output before pool fees. Never substitute the current rate. Price is the executed ratio of whole B tokens to whole A tokens. Trades include the exact numerator and denominator. Candle prices use floating point for display.

## Offline checks

From the server folder run `node test/v2index.mjs`. The suite uses the repository's shared public LiteSVM fixture, synthetic RPC envelopes and an in-memory policy module for the enabled case. It does not start a server or contact an upstream. The tests cover deployment mismatch, integer precision, vault deficits and excesses, fee separation, positions, transaction coverage and trade direction.
