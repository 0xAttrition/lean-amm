# Lean AMM

Lean AMM is a token exchange and launchpad on Solana mainnet, written in Lean 4.
**v2 is live.** You can still trade in v1 pools and withdraw with your existing v1 liquidity provider (LP) tokens.

**[Swap tokens](https://amm.leanclient.app/#swap)** · **[Launch a token](https://amm.leanclient.app/#launch)** · [Explore pools](https://amm.leanclient.app/#pools) · [Read the guide](https://amm.leanclient.app/docs) · [Agent tools](https://amm.leanclient.app/agents) · [Proofs](https://proofs.leanclient.app/)

## Which version am I using?

| Version | Solana mainnet program | How liquidity works |
|---|---|---|
| [v2](https://amm.leanclient.app/docs#v2) | `E7t84KhzNoYonT5UmzYKPVvW3WJKazj2Q34A1fhiCDJs` | Each position has its own NFT. Its holder can withdraw unlocked liquidity and claim fees. |
| [v1](#v1-reference) | `AMXwyCL9aEBrbEWdMEi1ro89VCwPhNrQPdeRkGCf9n8E` | LP tokens represent a share of the original pool. Existing deposits and launch curves stay on v1. |

- **Swapping?** Compare the minimum received for the same input on each route. Anyone can create a market. Check both mint addresses, token controls and fees before signing.
- **Launching a token?** A [standard v2 launch](https://amm.leanclient.app/docs#v2-launch) puts the new token’s supply into a pool. Buyers supply the other token as they trade.
- **Providing liquidity?** Opening a [v2 position](https://amm.leanclient.app/docs#v2-positions) takes a separate deposit. Transferring the NFT transfers control of the position. A permanent lock cannot be undone.

Both programs are upgradeable. A program address can stay the same after its code changes.
Only use funds you can afford to lose.

## Build with Lean AMM

The `main` branch contains the **web client for both versions** and the **v1 on-chain program and proofs**.

| Goal | Start here |
|---|---|
| Get a quote with an agent | Follow the [MCP setup guide](https://amm.leanclient.app/agents). Use [`list_v2_pools`, `get_v2_pool` and `quote_v2_swap`](https://amm.leanclient.app/agents#v2-tools) for v2. Unversioned pool and swap tools use v1. |
| Build a v2 integration | The [JavaScript examples](https://amm.leanclient.app/docs#v2-agents) use [`v2client.js`](web/src/v2client.js) to check the deployment and prepare an unsigned swap. The [v2 client guide](web/V2.md) shows how to model a launch and reproduce browser checks. |
| Check v2 evidence | Review the [release checks](https://amm.leanclient.app/docs#v2-checks) and the [v2 build, proof assumptions and replay examples](https://proofs.leanclient.app/amm-v2). |
| Work on v1 | See the [program and instructions](#the-program), [proof scope](#what-is-proven), [tests](#tests), [build comparison](#build-deploy-verify) and [pool fee example](#opening-a-pool-with-a-fee). |
| Write a new Lean program | Start with [Lean Solana Kit](#write-your-own-program-in-lean). |

The [v2 release constants](web/src/v2deployment.js) identify the 44,616-byte executable at slot
480,486,410 by SHA-256 `487a7a9b77bdb4a2f12bea1482d107440af0ebce31aad5214338e36756d8e640`.
The public [v2 source snapshot at `c340e27`](https://github.com/Lean-Client/lean-amm/tree/c340e279d1ae09b3672209550ce1e38039d9f205)
predates the mainnet release. It does not identify the deployed revision or include the latest proofs.

## v1 reference

The rest of this reference covers the original constant-product pools (x · y = k) and launch curves.
[lean-svm](https://github.com/aeyakovenko/lean-svm) compiles the Lean source into one sBPF program that allocates no heap memory.

- **Fees.** v1 takes no platform fee. Each pool’s swap fee is fixed at opening, from 0% to 10%, and stays in the pool. The original v1 pool form sets it to zero.
- **Pool controls.** Anyone can open a pool for two eligible SPL Token or Token-2022 mints. No admin instruction can change or pause a pool, take a fee or withdraw its funds. The deployer can upgrade the program.
- **Proof scope.** Lean checks the swap, later deposit and withdrawal calculations. The compiled-program proof compares the v1 reference build with the source for the [inputs and assumptions below](#what-is-proven).

> The v1 program has not had a security audit. The [runtime tests](#tests) check which accounts each instruction accepts and how funds move between them. Those behaviors remain outside the proofs.

### The program

[`LeanAmm/Program.lean`](LeanAmm/Program.lean) extends Anatoly Yakovenko’s `Examples/Amm.lean` in lean-svm.

| Feature | lean-svm example | Lean AMM v1 |
|---|---|---|
| Shares | One pool counter lets **any signer withdraw the whole pool** | Depositors receive LP tokens. Holders burn them to withdraw. |
| Vaults | Any accounts named at opening | Token accounts owned by the pool authority, empty with no delegate or close authority. The program proves control by signing for the authority. It rejects an authority that already signed the transaction, which could otherwise pass the same check. |
| Token-2022 | Any mint | Rejects transfer fees, transfer hooks, permanent delegates, default-frozen accounts, pausing and unknown extensions that could put vault balances out of sync. Checks again at first deposit because a mint with a close authority could be closed and recreated while vaults are empty. |
| Accounts | Read in place | Requires full, distinct accounts except for repeated token programs. Checks mints, vaults, LP mint and authority against the pool record. |
| Deposits | Exact amounts, with the excess lost to the pool | The scarcer side determines the shares. The depositor pays their cost rounded up. |
| First deposit | √(a·b) in 64 bits can overflow | Computes √(a·b) without overflow. The pool permanently retains 1,000 shares. |
| Decimals | Taken from the instruction | Read from the mints |
| Opening | Anyone, any account | Requires the pool account’s own signature |

The header in `Program.lean` gives the byte layouts for these v1 instructions.

| Tag | Instruction and arguments | Accounts |
|---|---|---|
| 0 | **OpenPool** `bump, fee` | pool (signer), authority, mints, vaults, LP mint, programs |
| 1 | **Deposit** `maxA, maxB, minShares` | user, pool, authority, mints, vaults, the user's token accounts, LP mint, the user's LP account, programs |
| 2 | **Swap** `direction, amountIn, minOut` | user, pool, authority, mints, vaults, the user's token accounts, programs |
| 3 | **Withdraw** `shares, minA, minB` | as Deposit |
| 4 | **OpenCurve** `bump, fee, virtualB, amountA` | As OpenPool without the LP mint, followed by the creator (signer) and their token account. See [launches](#launches-one-curve-from-the-first-trade-on). |

The pool authority is the program-derived address with seeds `["auth", pool, bump]`. Its vaults can be its
associated token accounts. Only the authority can mint the SPL LP token.

### What is proven

Lean’s kernel checks three layers of v1 proofs without `sorry`.

**The program’s own arithmetic** ([`LeanAmm/Verify.lean`](LeanAmm/Verify.lean)). The program uses
`swapStep`, `depositStep` and `withdrawStep` to calculate the amounts moved by a swap, a later deposit
and a withdrawal. The first deposit uses `firstShares`, and a launch takes the amount its creator names.
The theorems cover successful calls to the three step functions in lean-svm’s `SolanaM` monad over its
machine state. They use lean-svm’s proven specification of 128-bit multiply-and-divide.

- `swapStep_ok` shows that the computed output equals `Math.swapOut` and meets the requested minimum. The reserve product never decreases and the output reserve stays positive.
- `depositStep_ok` shows that the computed share count equals `Math.sharesFor`. Each payment equals `Math.cost` rounded up, within the specified maximum. Neither reserve’s amount per share decreases.
- `withdrawStep_ok` shows that each computed payout equals `Math.payout` rounded down, within the corresponding reserve. Both reserves remain positive, the 1,000 locked shares stay in the pool and the value per remaining share never decreases.

**The formulas** ([`LeanAmm/Math.lean`](LeanAmm/Math.lean)). The steps rely on nine theorems,
from `swap_keeps_k` to `withdrawal_keeps_share_value`.

`make proofs` prints what each theorem rests on. The formulas rest on Lean’s own axioms (`propext`,
`Quot.sound`) alone. The program-level theorems also rest on `Classical.choice` and on lean-svm’s
multiply-and-divide lemmas. Some lemmas use `bv_decide`, whose SAT solver certificates Lean checks by
running compiled code. This adds 21 to 23 bit-level facts about 64-bit words, listed as `_native.bv_decide.ax_*`.

**The compiled program against its Lean source** ([`AmmSpec/Amm/AmmFinal.lean`](AmmSpec/Amm/AmmFinal.lean),
`amm_refines_cpi` and [`AmmProofs/Deployed.lean`](AmmProofs/Deployed.lean), `bytecode_succeeds`).
The proof concerns the instruction words of `build/lean_amm.so` (SHA-256 `c4f6e7e8…cfb48a`), the build
that mainnet program `AMXwyCL9aEBrbEWdMEi1ro89VCwPhNrQPdeRkGCf9n8E` ran on 2026-12-05.
[`make onchain`](#build-deploy-verify) checks a deployment.

Under [Lean Solana Kit](https://github.com/Lean-Client/lean-solana-kit)’s Lean semantics of sBPF v3,
every terminating run on a listed input shape (`AmmIx`) returns the same exit code and leaves the same
account bytes as `LeanAmm.entrypoint`. An exit code of 0 implies that the source also succeeded.
The proof requires three assumptions about calls to other programs.

1. `CpiSeesContents` makes the call’s outcome depend only on the call contents and account bytes, independent of where the caller stored the structures.
2. `CpiLensBounded` requires each writable account to hold at most 10 MiB of data after a successful call.
3. `CpiKeepsLens` requires token transfers to preserve account sizes.

Reading Agave’s code supports these assumptions, but no proof establishes them for Agave. The first
assumption models Agave without its checks on where call structures lie. Those checks abort the
transaction when they fail. [`AmmProofs/Handler.lean`](AmmProofs/Handler.lean) proves that a model
runtime answering the AMM’s calls as the System and token programs do in the common case satisfies
all three assumptions. This shows they are consistent and allow the calls the AMM needs to succeed.
The handwritten proof does not require trusting lean-svm’s compiler. `lake build AmmProofs.Deployed`
checks it (about 8 minutes and 14 GB of memory).

**Limits of the v1 theorems**

- `AmmIx` excludes some valid inputs, including a duplicate account entry followed by an account holding more than 0.0105 SOL. On mainnet this excludes most curve openings, plus deposits, withdrawals and openings with mint A on SPL Token and mint B on Token-2022. `AmmFinal.lean` explains why. Valid swaps are covered.
- The semantics has no compute meter or memory faults. The proof does not cover failed runs, compute exhaustion or whether the program succeeds whenever the source would.
- The proof does not establish how the called System and token programs behave or whether the kit’s sBPF semantics match Agave. Tests check the latter.
- The whole-instruction statements `EntrypointDone` and `bytecode_ok` in `AmmProofs/` hold for every outcome because the accounts are chosen by `∃`. They do not establish what happens to funds. Tests cover account selection, transfers and attacks, with SPL Token and Token-2022 trusted.

**Correction (December 2026).** Before Lean Solana Kit v0.2.0, the first assumption was too strong for any
runtime that hands memory back. Every successful instruction calls the token or System program, so the
bytecode theorem said nothing about runs with a call. Kit v0.2.0 restated the assumption. These proofs
check against it with no changes to the proofs or program. The kit’s
[CHANGELOG](https://github.com/Lean-Client/lean-solana-kit/blob/main/CHANGELOG.md) gives the details.

### Tests

`make test` runs the v1 build `build/lean_amm.so` in [LiteSVM](https://github.com/LiteSVM/litesvm) (Agave's runtime,
with mainnet's features, so p-token as SPL Token, and the real Token-2022 and associated token account
programs). The suite has 71 checks.

- Pool lifecycle tests for SPL Token, Token-2022 and mixed pairs cover opening, the first deposit, a deposit
  that offers more of one side than the price asks, swaps both ways (each output compared with the formula
  to the unit, k checked after each), a withdrawal, everything withdrawn but the locked shares.
- Rejection tests cover a vault that belongs to someone else, an authority that is not the program's (or
  another bump, or one that signed the opening itself), a vault with a delegate, an LP mint with a freeze authority or another minter, a fee above
  10%, a pool of a token with itself, an opening without the pool's signature, a second opening, a swap
  paying from an account that is not the vault, a vault named twice, a fake token program, a pool never
  opened, withdrawing shares one does not hold, slippage below the minimum, Token-2022 mints with a transfer
  fee or a permanent delegate (and one with a metadata pointer taken), a first deposit of a mint closed and
  made again (with a permanent delegate, or other decimals) after the pool opened, and an opener's first
  deposit, guarded as the page guards it, after someone else's at a false price.
- Four users make 2,000 random swaps, deposits and withdrawals. After each, the vaults hold exactly what the
  pool counts, the LP supply is the shares less those locked, and k has not fallen through a swap.

The v1 page also has end-to-end tests. [`web/test/e2e.mjs`](web/test/e2e.mjs) opens, funds,
swaps on and empties a token pair and a SOL pair on `solana-test-validator` 4.3 (SOL wrapped and unwrapped
in the same transaction), and the page itself was driven in headless Chromium with a Wallet Standard test
wallet. The test opened a pool and received exactly the amount quoted for a swap.

### Build, deploy, verify

These commands build and test **v1**.

```sh
make                 # build/lean_amm.so (Lean 4.36, lean-svm is fetched by Lake)
make test            # the LiteSVM checks (Rust)
```

The following command deploys a v1 program to mainnet and spends SOL.

```sh
WALLET=~/.config/solana/id.json URL=mainnet-beta scripts/deploy.sh
```

`scripts/deploy.sh` needs the Solana CLI 4.x (3.x does not know sBPF v3, which mainnet has run since slot
428,976,000). It makes the program's address (`keys/program.json`, kept out of git) on its first run,
deploys (about 0.14 SOL of rent), and points the page at it. The wallet that deploys is the upgrade
authority. `solana program set-upgrade-authority <PROGRAM> --final` makes the program immutable.

The [v1 reference revision `80794fa`](https://github.com/Lean-Client/lean-amm/tree/80794fab1dca45922d6600684723a74f4e146fa9)
produces a 22,408-byte `build/lean_amm.so` with SHA-256
`c4f6e7e839035d6678a063f2bd9044472736e1db6e0ce46c183dd3bae0cfb48a`.

- `make onchain PROGRAM=<address>` builds the checkout, checking the formulas and arithmetic in `LeanAmm/`. It dumps the deployed program and compares the bytes, requiring zero padding beyond the executable.
- `lake build AmmProofs.Deployed` checks the separate bytecode proof.
- `make built-words` uses the kit’s `spec-gen` to decode the build again and compare it with [`AmmSpec/Built/lean_amm.lean`](AmmSpec/Built/lean_amm.lean). A script performs this comparison outside the kernel.

[solana-verify](https://github.com/solana-foundation/solana-verifiable-build) supports the verified build
marks on Solscan and Solana Explorer. It builds the repository with `cargo build-sbf` in Docker and
compares the output with the chain. [`verify/`](verify/) supplies the program name and an image where
that command runs `make` with Lean’s official toolchain. [`verify/Dockerfile`](verify/Dockerfile) defines
the image published by `.github/workflows/verify-image.yml`.

```sh
solana-verify verify-from-repo --program-id <PROGRAM> https://github.com/Lean-Client/lean-amm \
  --library-name lean_amm --workspace-path verify \
  --base-image ghcr.io/midtermdev/lean-amm-verify@sha256:9f5e73defc1187e2011d9f3e7b3509da2db9f3b9bd38f30c199391896c1d6d19
```

For a larger build, the runtime requires an extension of at least 10,240 bytes. `solana program deploy`
does not extend the account by that amount automatically. Run `solana program extend <PROGRAM> 10240`
before `solana program deploy build/lean_amm.so --program-id <PROGRAM>`.

### The market page

[`web/`](web/) now serves both versions. This section describes the original v1 controls.
The page lists v1 pools, quotes with the program’s own formulas in [`web/src/amm.js`](web/src/amm.js)
and sends each transaction for approval through Wallet Standard (Phantom, Solflare, Backpack and others).

- **Swap.** Choose input and output tokens. For a direct v1 trade, the page compares pools for the pair and picks the best output. Half and Max shortcuts, a live quote with its dollar value, price impact highlighted above 1% and 5%, minimum received and slippage presets help you review the trade before signing.
- **Token picker.** [`web/src/picker.js`](web/src/picker.js) searches Jupiter’s list by name, symbol or mint address, lists your tokens with their value and flags unverified, Token-2022 and freezable tokens. It shows the start of each mint address and recognizes a short list of mints by name, including SOL, USDC, USDT and LEAN. Check the full mint address to distinguish tokens with the same symbol.
- **Open a pool.** The original v1 form takes a pair and a first deposit with zero swap fee. It explains unsupported features such as a transfer fee, hook or permanent delegate and offers any existing pool for that pair. It warns if the opening price differs from the market by more than 2% and can set the second amount to the market price. Trades can correct an off-market price at the depositor’s expense. Opening and depositing take two transactions. You can complete the second later.
- **Stake.** Exchange SOL for lSOL through a separate standard SPL stake pool delegated to the Lean validator. It earns rewards only in epochs when the validator votes.
- **Pools.** Review liquidity in dollars, prices, reserves and your share. Deposit or withdraw in place with automatic SOL wrapping and unwrapping. Settings include a priority fee and RPC endpoint.

`web/config.js` holds the program's address and the backend the page reads from. The backend,
[`server/`](server/) (Node, no dependencies), serves the pools with their tokens and prices in one cached
answer (`/pools`), a cached token search (`/tokens`, `/token-info`), and a JSON-RPC relay (`/rpc`) that
passes on only what the page needs to the RPC node in `HELIUS_RPC_URL`, kept on the server. These calls cover listing this
program's pools, reading accounts, and sending transactions that call this program, at one person's rate.
`cd server && npm start` runs it (`PORT`, `HELIUS_RPC_URL`, `ALLOWED_ORIGINS`). Without a backend the page
falls back to [`web/api/rpc.js`](web/api/rpc.js), the same relay as a serverless function. `cd web && npm ci
&& npm run build` rebuilds `app.js` from `src/`. On Vercel, set the project's Root Directory to `web`.

### Launches (one curve, from the first trade on)

The v1 `OpenCurve` instruction (tag 4) opens a market for a new token A against a quote token B.
The original page used lSOL for B. One instruction moves the creator’s entire supply into the vault.
Pricing includes a *virtual* reserve of B, so the initial price is that reserve divided by the supply
even though nobody deposits B at opening.

Buyers bring real B and take A along the constant-product curve. Sellers can receive only the real B
the pool holds, so the curve price cannot fall below its starting point. A v1 curve allows no liquidity
deposits, withdrawals or migration. It remains the token’s market.

The original page set the initial market cap at $5,000 using $5,000 of virtual lSOL at the day’s price.
At seven times the initial price ($35,000 market cap), the page marked the launch as *bonded*.
At that point buyers had supplied √7 − 1 ≈ 1.65 times the virtual reserve in real lSOL (about $8,200)
and bought 1 − 1/√7 ≈ 62% of the supply.

### Opening a pool with a fee

The original v1 form opens pools with no swap fee. The v1 program accepts 0 to 1,000 hundredths of a percent
(0% to 10%) at opening. The fee stays fixed and goes entirely to liquidity providers.
This [v1 client](web/src/amm.js) example opens a mainnet pool with a 0.3% fee and sends the first deposit.
It assumes a funded `payer`, two token mints and deposit amounts in base units.

```js
import { Connection, PublicKey } from "@solana/web3.js";
import * as amm from "./web/src/amm.js";

const connection = new Connection("https://api.mainnet-beta.solana.com", "confirmed");
const program = new PublicKey("AMXwyCL9aEBrbEWdMEi1ro89VCwPhNrQPdeRkGCf9n8E");
// fee in hundredths of a percent: 30 is 0.3%
const sign = async (tx) => { tx.partialSign(payer); return connection.sendRawTransaction(tx.serialize()); };
const built = await amm.openPoolTx(connection, program, payer.publicKey, mintA, mintB, 30);
await amm.send(connection, payer.publicKey, built, sign);
// then the first deposit, which sets the price:
await amm.send(connection, payer.publicKey, amm.depositTx(program, built.pool, payer.publicKey, amountA, amountB, 0n), sign);
```

`OpenPool` encodes its data as `[0, bump, fee u16 little-endian]`. The header of
[`LeanAmm/Program.lean`](LeanAmm/Program.lean) lists the accounts. The page lists this pool with other v1 pools.

## Write your own program in Lean

[Lean Solana Kit](https://github.com/Lean-Client/lean-solana-kit) provides the building blocks used
here, with theorems for account checks, checked arithmetic, lamport transfers, program-derived addresses,
and calls to the token and System programs. It also includes the sBPF semantics and automatic prover.

Follow the [getting-started guide](https://github.com/Lean-Client/lean-solana-kit/blob/main/docs/getting-started.md)
to create, build and test a program with `lsk`. The tool attempts to prove that the compiled bytes match
the source and prints the deployment and verification commands.

## The Lean Client project

[Lean Client](https://leanclient.app) develops open-source Solana software in Lean 4.
The [project guide](https://leanclient.app/docs) connects these components.

| Part | What it is | Code | Open it |
|---|---|---|---|
| **The validator** | Solana validator written in Lean 4 with a public mainnet node | [lean-Solana-client](https://github.com/Lean-Client/lean-Solana-client) | [the public node](https://leanclient.app/#node) |
| **The compiler** (`leanc`) | Compiles the validator from a subset of Lean 4 to a Linux executable | [lean-Solana-client, `leanc/`](https://github.com/Lean-Client/lean-Solana-client/tree/main/leanc) | [docs](https://leanclient.app/docs#compiler) |
| **Lean Solana Kit** | Building blocks, proofs and the `lsk` command for Solana programs in Lean | [lean-solana-kit](https://github.com/Lean-Client/lean-solana-kit) | [docs](https://leanclient.app/docs#kit) |
| **Lean AMM** | Token exchange and launchpad on Solana mainnet | [lean-amm](https://github.com/Lean-Client/lean-amm) | [amm.leanclient.app](https://amm.leanclient.app) |
| **Lean Verify** | Verified builds for Solana programs written in Lean | [lean-Solana-client, `verify/`](https://github.com/Lean-Client/lean-Solana-client/tree/main/verify) | [leanclient.app/verify](https://leanclient.app/verify) |

## Credits

Lean AMM grew from Anatoly Yakovenko’s AMM example in
[lean-svm](https://github.com/aeyakovenko/lean-svm), the Lean-to-sBPF compiler used by Lean AMM
and Lean Solana Kit. See [LICENSE](LICENSE) and [NOTICE](NOTICE) for the Apache-2.0 license.
