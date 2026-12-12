# Lean AMM v2 source snapshot

[Use the current app](https://amm.leanclient.app) · [Read the v2 guide](https://amm.leanclient.app/docs#v2) · [Check mainnet evidence](https://proofs.leanclient.app/amm-v2)

This branch contains an earlier v2 implementation. The deployed build went through further changes. For the matching program, hashes and replay package, use the [AMM v2 evidence page](https://proofs.leanclient.app/amm-v2).

- [V2 source](LeanAmmV2) and [design notes](DESIGN-v2.md) describe the implementation in this branch.
- [Current interface and version guide](https://github.com/Lean-Client/lean-amm) explains the live v2 pool fees, token launch options and support for existing v1 pools.

## Original v1 documentation

The pool formulas, fee policy, addresses and build instructions below apply to v1. In v2 the protocol share comes from the pool fee.

A token exchange and launchpad on Solana mainnet, **written in Lean 4**: constant-product pools (x · y = k) and
launch curves, compiled by [lean-svm](https://github.com/aeyakovenko/lean-svm).
The app: **[amm.leanclient.app](https://amm.leanclient.app)**.

- **No platform fee.** A pool's swap fee is fixed when it opens, from 0% to 10%, and stays in the pool.
  Pools opened from the page have no swap fee. Neither the program nor the page takes anything.
- **No admin instruction.** No instruction lets any key change a pool, pause it, take a fee from it or take
  from it. The program itself can be upgraded by its deployer; the build on chain is verified against this
  repository. Anyone can open a pool for any two SPL Token or Token-2022 tokens.
- **Proven arithmetic.** Lean's kernel checks the formulas and the functions a swap, a later deposit and a
  withdrawal compute their amounts with: a swap's new reserves never have a lower product, a deposit pays for
  its shares (rounded up), a withdrawal is paid no more than its shares are worth (rounded down). That each
  whole instruction moves exactly those amounts between the right accounts is tested, not yet proven.
- **Compiled program proven against its source.** On every run that finishes, the deployed bytes return what
  the Lean source returns and leave the same account bytes, for the inputs and under the three assumptions
  about calls to other programs stated [below](#what-is-proven).
- **Small.** One sBPF program with no heap allocation.

> **Unaudited.** This is new code. It is tested in Agave's own runtime (below) but has not been audited.
> Pools are permissionless: check the mint addresses of what you trade. Use only what you can afford to lose.

## The Lean Client project

[Lean Client](https://leanclient.app) is open-source software for Solana, built around Lean 4. It has five parts, in three repositories. Each part, one level deeper: **[leanclient.app/docs](https://leanclient.app/docs)**

| Part | What it is | Code | Open it |
|---|---|---|---|
| **The validator** | A Solana validator client written in Lean 4. A public node runs it on mainnet | [lean-Solana-client](https://github.com/Lean-Client/lean-Solana-client) | [the public node](https://leanclient.app/#node) |
| **The compiler** (`leanc`) | Our own compiler, from a subset of Lean 4 to a Linux program. It builds the validator | [lean-Solana-client, `leanc/`](https://github.com/Lean-Client/lean-Solana-client/tree/main/leanc) | [docs](https://leanclient.app/docs#compiler) |
| **Lean Solana Kit** | For writing Solana programs in Lean: building blocks that come with theorems, and the `lsk` command | [lean-solana-kit](https://github.com/Lean-Client/lean-solana-kit) | [docs](https://leanclient.app/docs#kit) |
| **Lean AMM** | A token exchange and launchpad on Solana mainnet. Its on-chain program is written in Lean | [lean-amm](https://github.com/Lean-Client/lean-amm) | [amm.leanclient.app](https://amm.leanclient.app) |
| **Lean Verify** | Verified builds for Solana programs written in Lean | [lean-Solana-client, `verify/`](https://github.com/Lean-Client/lean-Solana-client/tree/main/verify) | [leanclient.app/verify](https://leanclient.app/verify) |

**You are here:** Lean AMM. The app: [amm.leanclient.app](https://amm.leanclient.app).

The kit and Lean AMM build on [lean-svm](https://github.com/aeyakovenko/lean-svm), Anatoly Yakovenko's Lean-to-sBPF compiler. Proofs and verified builds are not an audit.

## The program

[`LeanAmm/Program.lean`](LeanAmm/Program.lean) starts from lean-svm's `Examples/Amm.lean` (Anatoly
Yakovenko) and adds what an AMM that holds funds needs:

| | lean-svm's example | Lean AMM |
|---|---|---|
| Shares | one counter in the pool: **any signer could withdraw the whole pool** | an LP token, minted to depositors and burnt by its holder on withdrawal |
| Vaults | any accounts named at opening | token accounts of the pool's authority, which the program proves is its own by signing for it (an authority that signed the transaction itself is refused: it would pass that proof too); empty, no delegate, no close authority |
| Token-2022 | any mint | mints with a transfer fee, transfer hook, permanent delegate, default-frozen accounts, pausing or any unknown extension refused: they would let the vault drift from what the pool counts; checked again at the first deposit, since a mint with a close authority could be closed and made again while the vaults are empty |
| Accounts | read in place | every account must be a full, distinct one (only token programs may repeat), and the pool's own: its mints, vaults, LP mint and authority as recorded |
| Deposits | exact amounts, the excess lost to the pool | as many shares as the scarcer side pays for; the depositor pays their worth, rounded up |
| First deposit | √(a·b) in 64 bits (overflows) | √(a·b) without overflow; 1,000 shares stay with the pool for ever |
| Decimals | taken from the instruction | read from the mints |
| Opening | anyone, any account | only with the pool account's own signature |

Instructions (the layouts are in the file's header):

| | | accounts |
|---|---|---|
| 0 | **OpenPool** `bump, fee` | pool (signer), authority, mints, vaults, LP mint, programs |
| 1 | **Deposit** `maxA, maxB, minShares` | user, pool, authority, mints, vaults, the user's token accounts, LP mint, the user's LP account, programs |
| 2 | **Swap** `direction, amountIn, minOut` | user, pool, authority, mints, vaults, the user's token accounts, programs |
| 3 | **Withdraw** `shares, minA, minB` | as Deposit |
| 4 | **OpenCurve** `bump, fee, virtualB, amountA` | as OpenPool without the LP mint, then the creator (signer) and the creator's token account: a launch, see [Launches](#launches-one-curve-from-the-first-trade-on) |

The pool's authority is the address `["auth", pool, bump]` of the program; its vaults can be its
associated token accounts; the LP mint is an SPL Token mint whose only minter is the authority.

## What is proven

Three layers, each checked by Lean's kernel, with no `sorry`. None of this is an audit.

**The program's own arithmetic** ([`LeanAmm/Verify.lean`](LeanAmm/Verify.lean)). The amounts a swap, a
later deposit and a withdrawal move come from three functions in the program: `swapStep`, `depositStep`,
`withdrawStep`. The first deposit's shares come from `firstShares`, and a launch takes the amount its creator
names. The theorems are about those functions themselves, as lean-svm runs them
(its `SolanaM` monad over its machine state), using lean-svm's proven specification of its 128-bit
multiply-and-divide. Whenever one succeeds:

- `swapStep_ok`: it pays exactly `Math.swapOut` of its inputs; the reserves it returns have a product no
  lower than before; the reserve paid from is not empty; and it pays at least the minimum asked.
- `depositStep_ok`: the shares are exactly `Math.sharesFor`, each side's payment exactly `Math.cost`
  (rounded up), never above the maximum given; and the reserves and share count it returns leave what each
  share is worth, in either token, no lower.
- `withdrawStep_ok`: each payout is exactly `Math.payout` (rounded down), no more than the reserve; neither
  reserve is left empty, the 1,000 locked shares stay, and what each remaining share is worth is no lower.

**The formulas** ([`LeanAmm/Math.lean`](LeanAmm/Math.lean)): nine theorems that the steps above rest on,
from `swap_keeps_k` to `withdrawal_keeps_share_value`.

`make proofs` prints what each theorem rests on. The formulas rest on Lean's own axioms (`propext`,
`Quot.sound`) alone. The program-level theorems also rest on `Classical.choice` and on lean-svm's
multiply-and-divide lemmas, some of which lean-svm proved with `bv_decide`: a SAT solver whose certificates
Lean checks by running compiled code rather than in the kernel alone (21 to 23 bit-level facts about 64-bit
words, listed as `_native.bv_decide.ax_*`).

**The compiled program against its Lean source** ([`AmmSpec/Amm/AmmFinal.lean`](AmmSpec/Amm/AmmFinal.lean),
`amm_refines_cpi`; [`AmmProofs/Deployed.lean`](AmmProofs/Deployed.lean), `bytecode_succeeds`). Take the
instruction words of `build/lean_amm.so` (SHA-256 `c4f6e7e8…cfb48a`, the build mainnet's
`AMXwyCL9aEBrbEWdMEi1ro89VCwPhNrQPdeRkGCf9n8E` ran on 2026-12-05; `make onchain` checks a deployment) and run them under
[Lean Solana Kit](https://github.com/Lean-Client/lean-solana-kit)'s Lean semantics of sBPF v3, on an input of one of
the shapes the theorem lists (`AmmIx`). Every run that finishes returns the same exit code and leaves the same
account bytes as the Lean source, `LeanAmm.entrypoint`; a run that exits with 0 is a successful run of the source.
This holds provided the runtime's handling of calls to other programs has three properties:

1. a call's outcome depends only on what the call contains and on the accounts' bytes, not on where in its own
   memory the caller kept the call's structures (`CpiSeesContents`);
2. a successful call never leaves a writable account above 10 MiB of data (`CpiLensBounded`);
3. a token transfer changes no account's size (`CpiKeepsLens`).

That Solana's runtime (Agave) has them is argued from its code, not proven; for the first, the runtime meant is
Agave without its checks of where the call's structures lie, which abort the transaction when they fail.
[`AmmProofs/Handler.lean`](AmmProofs/Handler.lean) proves that a model runtime, which answers the AMM's calls as
the System and token programs do in their common case, has all three: they are consistent and do not rule out
the calls the AMM's instructions need succeeding. The proof was written by hand; lean-svm's compiler is not trusted. `lake build AmmProofs.Deployed`
checks it (about 8 minutes and 14 GB of memory).

Not covered by these theorems:

- inputs outside the listed shapes, which are not every valid input: an input in which a duplicate account entry is
  followed by an account holding more than 0.0105 SOL is left out. On mainnet that excludes most curve openings,
  and deposits, withdrawals and openings with mint A on SPL Token and mint B on Token-2022 (AmmFinal.lean says
  why). Valid swaps are covered;
- runs that fail or run out of compute (the semantics has no compute meter and no memory faults), and whether
  the program succeeds whenever the source would;
- what the called token and System programs do;
- whether the kit's Lean semantics of sBPF match Agave: that is tested, not proven;
- what each whole instruction does with funds. `AmmProofs/` states it (`EntrypointDone`, `bytecode_ok`), but as
  written those statements hold of every outcome (the accounts are chosen by `∃`), so it is tested, not proven.

**Correction (December 2026).** Until lean-solana-kit v0.2.0 the first assumption was stated too strongly for any
runtime that hands memory back to meet. Every successful instruction calls the token or System program, so for runs
with a call the bytecode theorem said nothing. Kit v0.2.0 restates the assumption, and these proofs check against it
with no proof changed; the program is unchanged. The kit's
[CHANGELOG](https://github.com/Lean-Client/lean-solana-kit/blob/main/CHANGELOG.md) has the details.

**Not proven, and tested instead:** what each whole instruction does with accounts (which accounts it accepts,
what it moves between them) and the token programs themselves (SPL Token and Token-2022 are trusted). The tests
below cover them, attacks included.

## Tests

`make test` runs `build/lean_amm.so` in [LiteSVM](https://github.com/LiteSVM/litesvm) (Agave's runtime,
with mainnet's features, so p-token as SPL Token, and the real Token-2022 and associated token account
programs): 71 checks.

- The life of a pool for SPL Token, Token-2022 and mixed pairs: opening, the first deposit, a deposit
  that offers more of one side than the price asks, swaps both ways (each output compared with the formula
  to the unit, k checked after each), a withdrawal, everything withdrawn but the locked shares.
- What must be refused: a vault that belongs to someone else, an authority that is not the program's (or
  another bump, or one that signed the opening itself), a vault with a delegate, an LP mint with a freeze authority or another minter, a fee above
  10%, a pool of a token with itself, an opening without the pool's signature, a second opening, a swap
  paying from an account that is not the vault, a vault named twice, a fake token program, a pool never
  opened, withdrawing shares one does not hold, slippage below the minimum, Token-2022 mints with a transfer
  fee or a permanent delegate (and one with a metadata pointer taken), a first deposit of a mint closed and
  made again (with a permanent delegate, or other decimals) after the pool opened, and an opener's first
  deposit, guarded as the page guards it, after someone else's at a false price.
- 2,000 random swaps, deposits and withdrawals by four users: after each, the vaults hold exactly what the
  pool counts, the LP supply is the shares less those locked, and k has not fallen through a swap.

The market page's transactions are tested too: [`web/test/e2e.mjs`](web/test/e2e.mjs) opens, funds,
swaps on and empties a token pair and a SOL pair on `solana-test-validator` 4.3 (SOL wrapped and unwrapped
in the same transaction), and the page itself was driven in headless Chromium with a Wallet Standard test
wallet: a pool opened from the page, and a swap that received exactly what the page quoted.

## Build, deploy, verify

```sh
make                 # build/lean_amm.so (Lean 4.36; lean-svm is fetched by Lake)
make test            # the LiteSVM checks (Rust)
WALLET=~/.config/solana/id.json URL=mainnet-beta scripts/deploy.sh
```

`scripts/deploy.sh` needs the Solana CLI 4.x (3.x does not know sBPF v3, which mainnet has run since slot
428,976,000). It makes the program's address (`keys/program.json`, kept out of git) on its first run,
deploys (about 0.14 SOL of rent), and points the page at it. The wallet that deploys is the upgrade
authority; `solana program set-upgrade-authority <PROGRAM> --final` makes the program immutable.

The build is reproducible: `make` from this commit gives `build/lean_amm.so` with SHA-256
`c4f6e7e839035d6678a063f2bd9044472736e1db6e0ce46c183dd3bae0cfb48a` (22,408 bytes). To check a deployed
program, `make onchain PROGRAM=<address>`: it builds from this commit (checking the theorems in `LeanAmm/`, the
formulas and the arithmetic), dumps what runs at that address, and compares the two byte for byte (a program's
account can be larger than its code; the rest must be zeros). It does not check the bytecode proof:
`lake build AmmProofs.Deployed` does. `make built-words` checks that the instruction words that proof is about
(`AmmSpec/Built/lean_amm.lean`) are this build's: the kit's `spec-gen` decodes the build again and the two are
compared (a script's check, not the kernel's).

The same check is published the way Solana explorers read it: [solana-verify](https://github.com/solana-foundation/solana-verifiable-build),
behind the "verified" mark on Solscan and the Solana Explorer, builds a program from its repository in a
Docker image and compares it with the chain. It builds through `cargo build-sbf`, so `verify/` gives it a
name for the program and an image in which that command is `make`, with Lean's official toolchain
(`verify/Dockerfile`, published by `.github/workflows/verify-image.yml`):

```sh
solana-verify verify-from-repo --program-id <PROGRAM> https://github.com/Lean-Client/lean-amm \
  --library-name lean_amm --workspace-path verify \
  --base-image ghcr.io/midtermdev/lean-amm-verify@sha256:9f5e73defc1187e2011d9f3e7b3509da2db9f3b9bd38f30c199391896c1d6d19
```

Upgrading to a larger build: the runtime extends a program's account only by 10,240 bytes or more at a
time, which `solana program deploy` does not do by itself, so extend first:
`solana program extend <PROGRAM> 10240`, then `solana program deploy build/lean_amm.so --program-id <PROGRAM>`.

## The market page

[`web/`](web/) is a static page: it lists every pool of the program, quotes with the program's own
formulas ([`web/src/amm.js`](web/src/amm.js)), and hands each transaction to the user's wallet (any Wallet
Standard wallet: Phantom, Solflare, Backpack, ...). Five views: Swap, Stake, Launch, Pools and Create.

- **Swap** by token, not by pool: pick what you pay and what you receive, and the page routes through the
  pool of that pair that pays the most. Half and Max, a live quote with its dollar value, price impact
  (colored past 1% and 5%), minimum received, slippage presets, and a review step before the wallet signs.
- **The token picker** ([`web/src/picker.js`](web/src/picker.js)) searches Jupiter's token list by name,
  symbol or mint address, lists your own tokens with their value, and marks what Jupiter has not verified,
  Token-2022 tokens and freezable ones. Every token shows the start of its mint, so that one of the many
  fake "USDC"s cannot pass for the real one; a short list of mints (SOL, USDC, USDT, LEAN, ...) goes by name.
- **Opening a pool**: two token buttons and the first deposit (pools opened from the page have no swap
  fee), checked before anything is sent: a token the program would refuse (a transfer fee, a hook, a permanent delegate, ...) is named with
  the reason; a pool of the pair that already exists is offered instead; and the opening price is compared
  with the market's, with a warning past 2% and a button that sets the second amount to the market price,
  since a pool opened off the market price is traded back to it at its depositor's expense. Two
  transactions, shown as two steps; if the second is not signed, it can be made later.
- **Stake**: SOL for lSOL, a standard SPL stake pool (not Lean code) delegated to the Lean validator; it
  earns rewards only in epochs the validator votes in.
- **Pools**: every pool with its liquidity in dollars, price and reserves, your share of each, and
  deposit and withdraw in place; SOL is wrapped and unwrapped for you. Settings: priority fee, RPC endpoint.

`web/config.js` holds the program's address and the backend the page reads from. The backend,
[`server/`](server/) (Node, no dependencies), serves the pools with their tokens and prices in one cached
answer (`/pools`), a cached token search (`/tokens`, `/token-info`), and a JSON-RPC relay (`/rpc`) that
passes on only what the page needs to the RPC node in `HELIUS_RPC_URL`, kept on the server: listing this
program's pools, reading accounts, and sending transactions that call this program, at one person's rate.
`cd server && npm start` runs it (`PORT`, `HELIUS_RPC_URL`, `ALLOWED_ORIGINS`). Without a backend the page
falls back to [`web/api/rpc.js`](web/api/rpc.js), the same relay as a serverless function. `cd web && npm ci
&& npm run build` rebuilds `app.js` from `src/`. On Vercel, set the project's Root Directory to `web`.

## Launches: one curve, from the first trade on

`OpenCurve` (instruction 4) opens a launch: a pool of a new token (A) against a quote token (B, lSOL on
the market page) that prices as if it held a *virtual* reserve of B besides what it really holds, and
takes the token's whole supply from its creator into its vault in the same instruction. No one deposits
any B to start it: at first the price is the virtual reserve over the supply. Buyers bring real B and
take A along the constant-product curve; sellers take back real B, never more than the pool really holds
(so the price can never fall below where it started). A curve has no liquidity to add or withdraw, ever,
and no migration: it is the token's market for good.

On the market page a launch starts at a $5,000 market cap (the virtual reserve is $5,000 of lSOL at the
day's price) and is *bonded* at seven times that price, $35,000: by then √7 − 1 ≈ 1.65 times the virtual
reserve has come in as real lSOL (about $8,200), and 1 − 1/√7 ≈ 62% of the supply has been sold.

## Opening a pool with a fee

The market page opens pools with no swap fee. The program takes any fee from 0 to 1,000 hundredths of a
percent (0% to 10%), fixed when the pool is opened and paid entirely to its liquidity providers. With the
page's own client ([`web/src/amm.js`](web/src/amm.js)):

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

`OpenPool`'s data is `[0, bump, fee u16 little-endian]`; its accounts are listed at the top of
[`LeanAmm/Program.lean`](LeanAmm/Program.lean). A pool opened this way shows on the page like any other.

## Write your own program in Lean

The proven blocks this repository's proofs use (account checks, checked arithmetic, lamport moves, PDAs, token and
system calls, each with a theorem), the sBPF semantics and the automatic prover are their own package,
[Lean Solana Kit](https://github.com/Lean-Client/lean-solana-kit). Its `lsk` command creates, builds and tests a
program, tries to prove its compiled bytes against the source, and prints the deploy and verify commands; see its
[getting-started guide](https://github.com/Lean-Client/lean-solana-kit/blob/main/docs/getting-started.md).

## Credits

Built on [lean-svm](https://github.com/aeyakovenko/lean-svm) by Anatoly Yakovenko, whose AMM example
this program grew from. Part of [Lean Client](https://leanclient.app). Apache-2.0: see
[LICENSE](LICENSE) and [NOTICE](NOTICE).
