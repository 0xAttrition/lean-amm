import { stampV1, partialSignV1 } from "./v2wire.js";
// Lean AMM, as a client sees it: the program's accounts and instructions, the pool's arithmetic (the
// same formulas the program computes and LeanAmm.Math proves things about), and the transactions the
// market page sends. Nothing here holds a key: transactions are built and handed to a wallet to sign.

import {
  ComputeBudgetProgram, Keypair, PublicKey, SystemProgram, Transaction, TransactionInstruction,
} from "@solana/web3.js";
import { Buffer } from "buffer";

export const TOKEN = new PublicKey("TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA");
export const TOKEN_2022 = new PublicKey("TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb");
export const ATA = new PublicKey("ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL");
export const WSOL = new PublicKey("So11111111111111111111111111111111111111112");
export const POOL_SIZE = 256;
export const MAGIC = Buffer.from("LEANAMM1");
export const LOCKED = 1000n;
export const FEES = [1, 5, 30, 100]; // hundredths of a percent: 0.01%, 0.05%, 0.3%, 1%

// ------------------------------------------------------------------ addresses

export const authority = (program, pool) => PublicKey.findProgramAddressSync([Buffer.from("auth"), pool.toBuffer()], program);
export const ataOf = (owner, mint, tokenProgram) =>
  PublicKey.findProgramAddressSync([owner.toBuffer(), tokenProgram.toBuffer(), mint.toBuffer()], ATA)[0];

// ------------------------------------------------------------------ the pool account

const u64 = (b, o) => b.readBigUInt64LE(o);
const key = (b, o) => new PublicKey(b.subarray(o, o + 32));

export function parsePool(address, data) {
  const b = Buffer.from(data);
  if (b.length !== POOL_SIZE || !b.subarray(0, 8).equals(MAGIC)) return null;
  return {
    address, bump: b[8], decA: b[9], decB: b[10], fee: b.readUInt16LE(12),
    mintA: key(b, 16), mintB: key(b, 48), vaultA: key(b, 80), vaultB: key(b, 112),
    lpMint: key(b, 144), auth: key(b, 176),
    resA: u64(b, 208), resB: u64(b, 216), shares: u64(b, 224),
    virtA: u64(b, 232), virtB: u64(b, 240),
  };
}

export async function fetchPools(connection, program) {
  const accounts = await connection.getProgramAccounts(program, {
    filters: [{ dataSize: POOL_SIZE }, { memcmp: { offset: 0, bytes: "DkvLjahoKdr" /* "LEANAMM1" in base58 */ } }],
  });
  return accounts.map((a) => parsePool(a.pubkey, a.account.data)).filter(Boolean);
}

// ------------------------------------------------------------------ the arithmetic (LeanAmm.Math)

const isqrt = (x) => {
  if (x < 2n) return x;
  let y = BigInt(Math.floor(Math.sqrt(Number(x))));
  while (y * y > x) y -= 1n;
  while ((y + 1n) * (y + 1n) <= x) y += 1n;
  return y;
};
const MAX64 = (1n << 64n) - 1n;

/** What a swap of `amountIn` pays out: the fee stays in the pool. */
export function swapOut(resIn, resOut, amountIn, fee) {
  const after = (amountIn * BigInt(10000 - fee)) / 10000n;
  if (resIn + after === 0n) return 0n;
  return (after * resOut) / (resIn + after);
}

/** A launch curve's pool: it prices on virtual reserves besides its real ones. */
export const isCurve = (p) => (p.virtA ?? 0n) > 0n || (p.virtB ?? 0n) > 0n;

/** What a swap through pool `p` pays (A for B if aToB), as the program works it out: on real plus virtual
 * reserves, and nothing if it would pay out all the pool really holds or more. */
export function poolSwapOut(p, aToB, amountIn) {
  const [ri, ro, vi, vo] = aToB ? [p.resA, p.resB, p.virtA ?? 0n, p.virtB ?? 0n] : [p.resB, p.resA, p.virtB ?? 0n, p.virtA ?? 0n];
  if (ri + vi === 0n || ro + vo === 0n) return 0n;
  const out = swapOut(ri + vi, ro + vo, amountIn, p.fee);
  return out < ro ? out : 0n;
}

/** Shares a first deposit gets (before the 1,000 locked): √(a·b), or √a·√b where a·b does not fit. */
export const firstShares = (a, b) => (a * b <= MAX64 ? isqrt(a * b) : isqrt(a) * isqrt(b));

/** A later deposit of up to maxA and maxB: its shares, and what it pays for them, rounded up. */
export function depositQuote(pool, maxA, maxB) {
  if (pool.shares === 0n) {
    const s = firstShares(maxA, maxB);
    return { shares: s > LOCKED ? s - LOCKED : 0n, payA: maxA, payB: maxB };
  }
  const sA = (maxA * pool.shares) / pool.resA;
  const sB = (maxB * pool.shares) / pool.resB;
  const shares = sA < sB ? sA : sB;
  const ceil = (x, r) => (x * r + pool.shares - 1n) / pool.shares;
  return { shares, payA: ceil(shares, pool.resA), payB: ceil(shares, pool.resB) };
}

/** What withdrawing `shares` pays, rounded down. */
export const withdrawQuote = (pool, shares) => ({
  outA: pool.shares === 0n ? 0n : (shares * pool.resA) / pool.shares,
  outB: pool.shares === 0n ? 0n : (shares * pool.resB) / pool.shares,
});

/** Least acceptable amount for a slippage tolerance in hundredths of a percent. */
export const atLeast = (amount, slipBps) => (amount * BigInt(10000 - slipBps)) / 10000n;

// ------------------------------------------------------------------ instructions

const le64 = (v) => { const b = Buffer.alloc(8); b.writeBigUInt64LE(BigInt(v)); return b; };
const meta = (pubkey, isWritable, isSigner = false) => ({ pubkey, isWritable, isSigner });

export function openPoolIx(program, p) {
  const data = Buffer.alloc(4);
  data[0] = 0; data[1] = p.bump; data.writeUInt16LE(p.fee, 2);
  return new TransactionInstruction({
    programId: program, data,
    keys: [meta(p.address, true, true), meta(p.auth, true), meta(p.mintA, false), meta(p.mintB, false),
      meta(p.vaultA, false), meta(p.vaultB, false), meta(p.lpMint, false), meta(SystemProgram.programId, false),
      meta(TOKEN, false), meta(p.progA, false), meta(p.progB, false)],
  });
}

function liquidityIx(program, p, user, accs, op, x, y, z) {
  return new TransactionInstruction({
    programId: program, data: Buffer.concat([Buffer.from([op]), le64(x), le64(y), le64(z)]),
    keys: [meta(user, false, true), meta(p.address, true), meta(p.auth, false), meta(p.mintA, false), meta(p.mintB, false),
      meta(p.vaultA, true), meta(p.vaultB, true), meta(accs.a, true), meta(accs.b, true), meta(p.lpMint, true), meta(accs.lp, true),
      meta(TOKEN, false), meta(p.progA, false), meta(p.progB, false)],
  });
}

export const depositIx = (program, p, user, accs, maxA, maxB, minShares) => liquidityIx(program, p, user, accs, 1, maxA, maxB, minShares);
export const withdrawIx = (program, p, user, accs, shares, minA, minB) => liquidityIx(program, p, user, accs, 3, shares, minA, minB);

export function swapIx(program, p, user, accs, aToB, amountIn, minOut) {
  const [mi, mo, vi, vo, ui, uo, pi, po] = aToB
    ? [p.mintA, p.mintB, p.vaultA, p.vaultB, accs.a, accs.b, p.progA, p.progB]
    : [p.mintB, p.mintA, p.vaultB, p.vaultA, accs.b, accs.a, p.progB, p.progA];
  return new TransactionInstruction({
    programId: program, data: Buffer.concat([Buffer.from([2, aToB ? 0 : 1]), le64(amountIn), le64(minOut)]),
    keys: [meta(user, false, true), meta(p.address, true), meta(p.auth, false), meta(mi, false), meta(mo, false),
      meta(vi, true), meta(vo, true), meta(ui, true), meta(uo, true), meta(pi, false), meta(po, false)],
  });
}

export const createAtaIx = (payer, owner, mint, tokenProgram) => new TransactionInstruction({
  programId: ATA, data: Buffer.from([1]),
  keys: [meta(payer, true, true), meta(ataOf(owner, mint, tokenProgram), true), meta(owner, false), meta(mint, false),
    meta(SystemProgram.programId, false), meta(tokenProgram, false)],
});
const syncNativeIx = (account) => new TransactionInstruction({ programId: TOKEN, data: Buffer.from([17]), keys: [meta(account, true)] });
const closeIx = (account, owner) => new TransactionInstruction({
  programId: TOKEN, data: Buffer.from([9]), keys: [meta(account, true), meta(owner, true), meta(owner, false, true)],
});
export const initMintIx = (mint, decimals, authorityKey) => new TransactionInstruction({
  programId: TOKEN, data: Buffer.concat([Buffer.from([20, decimals]), authorityKey.toBuffer(), Buffer.from([0])]),
  keys: [meta(mint, true)],
});

// ------------------------------------------------------------------ transactions

/** The token program each of the pool's mints belongs to. */
export async function withPrograms(connection, pool) {
  const [a, b] = await connection.getMultipleAccountsInfo([pool.mintA, pool.mintB]);
  if (!a || !b) throw new Error("a mint of this pool is missing");
  return { ...pool, progA: a.owner, progB: b.owner };
}

/** The user's token accounts for a pool (associated ones; wrapped SOL for SOL). */
export const userAccounts = (p, user) => ({
  a: ataOf(user, p.mintA, p.progA), b: ataOf(user, p.mintB, p.progB), lp: ataOf(user, p.lpMint, TOKEN),
});

function budget(units, microLamports) {
  const ixs = [ComputeBudgetProgram.setComputeUnitLimit({ units })];
  if (microLamports > 0) ixs.push(ComputeBudgetProgram.setComputeUnitPrice({ microLamports }));
  return ixs;
}

/** Instructions that put `lamports` of SOL into the user's wrapped-SOL account (made if need be). */
function wrap(user, account, lamports) {
  return [createAtaIx(user, user, WSOL, TOKEN), SystemProgram.transfer({ fromPubkey: user, toPubkey: account, lamports }), syncNativeIx(account)];
}

/** A swap of `amountIn` (A for B if aToB), paying at least `minOut`. SOL in or out is wrapped and unwrapped. */
export function swapTx(program, p, user, aToB, amountIn, minOut, priority = 0) {
  const accs = userAccounts(p, user);
  const [mintIn, mintOut, progOut, accIn] = aToB ? [p.mintA, p.mintB, p.progB, accs.a] : [p.mintB, p.mintA, p.progA, accs.b];
  const tx = new Transaction().add(...budget(80_000, priority));
  if (mintIn.equals(WSOL)) tx.add(...wrap(user, accIn, amountIn));
  tx.add(createAtaIx(user, user, mintOut, progOut));
  tx.add(swapIx(program, p, user, accs, aToB, amountIn, minOut));
  if (mintIn.equals(WSOL) || mintOut.equals(WSOL)) tx.add(closeIx(ataOf(user, WSOL, TOKEN), user));
  return { tx, signers: [] };
}

/** Two swaps in one transaction: `amountIn` through `p1` for at least `mid` of the middle token, then exactly
 * `mid` of it through `p2` for at least `minOut`. Whatever the first swap pays beyond `mid` stays in the
 * wallet. SOL in or out is wrapped and unwrapped. */
export function swap2Tx(program, p1, aToB1, p2, aToB2, user, amountIn, mid, minOut, priority = 0) {
  const a1 = userAccounts(p1, user), a2 = userAccounts(p2, user);
  const [mintIn, mintMid, progMid, accIn] = aToB1 ? [p1.mintA, p1.mintB, p1.progB, a1.a] : [p1.mintB, p1.mintA, p1.progA, a1.b];
  const [mintOut, progOut] = aToB2 ? [p2.mintB, p2.progB] : [p2.mintA, p2.progA];
  const tx = new Transaction().add(...budget(200_000, priority));
  if (mintIn.equals(WSOL)) tx.add(...wrap(user, accIn, amountIn));
  tx.add(createAtaIx(user, user, mintMid, progMid), createAtaIx(user, user, mintOut, progOut));
  tx.add(swapIx(program, p1, user, a1, aToB1, amountIn, mid), swapIx(program, p2, user, a2, aToB2, mid, minOut));
  if ([mintIn, mintMid, mintOut].some((m) => m.equals(WSOL))) tx.add(closeIx(ataOf(user, WSOL, TOKEN), user));
  return { tx, signers: [] };
}

export function depositTx(program, p, user, maxA, maxB, minShares, priority = 0) {
  const accs = userAccounts(p, user);
  const tx = new Transaction().add(...budget(120_000, priority));
  if (p.mintA.equals(WSOL)) tx.add(...wrap(user, accs.a, maxA));
  if (p.mintB.equals(WSOL)) tx.add(...wrap(user, accs.b, maxB));
  tx.add(createAtaIx(user, user, p.lpMint, TOKEN));
  tx.add(depositIx(program, p, user, accs, maxA, maxB, minShares));
  if (p.mintA.equals(WSOL) || p.mintB.equals(WSOL)) tx.add(closeIx(ataOf(user, WSOL, TOKEN), user));
  return { tx, signers: [] };
}

export function withdrawTx(program, p, user, shares, minA, minB, priority = 0) {
  const accs = userAccounts(p, user);
  const tx = new Transaction().add(...budget(120_000, priority));
  tx.add(createAtaIx(user, user, p.mintA, p.progA), createAtaIx(user, user, p.mintB, p.progB));
  tx.add(withdrawIx(program, p, user, accs, shares, minA, minB));
  if (p.mintA.equals(WSOL) || p.mintB.equals(WSOL)) tx.add(closeIx(ataOf(user, WSOL, TOKEN), user));
  return { tx, signers: [] };
}

/** Opening a pool of `mintA` and `mintB` with a fee of `fee`: a new pool account and LP mint (keypairs
 * made here, which sign this transaction once and are then of no use), the vaults as associated token
 * accounts of the pool's authority, and the program's OpenPool. Returns the pool as it will be. */
export async function openPoolTx(connection, program, payer, mintA, mintB, fee, priority = 0) {
  const [infoA, infoB] = await connection.getMultipleAccountsInfo([mintA, mintB]);
  if (!infoA || !infoB) throw new Error("no such mint");
  const poolKey = Keypair.generate();
  const lpKey = Keypair.generate();
  const [auth, bump] = authority(program, poolKey.publicKey);
  const p = {
    address: poolKey.publicKey, auth, bump, fee, mintA, mintB, progA: infoA.owner, progB: infoB.owner,
    vaultA: ataOf(auth, mintA, infoA.owner), vaultB: ataOf(auth, mintB, infoB.owner), lpMint: lpKey.publicKey,
    decA: infoA.data[44], decB: infoB.data[44], resA: 0n, resB: 0n, shares: 0n,
  };
  const [poolRent, mintRent] = await Promise.all([
    connection.getMinimumBalanceForRentExemption(POOL_SIZE), connection.getMinimumBalanceForRentExemption(82)]);
  const tx = new Transaction().add(...budget(100_000, priority),
    SystemProgram.createAccount({ fromPubkey: payer, newAccountPubkey: poolKey.publicKey, lamports: poolRent, space: POOL_SIZE, programId: program }),
    SystemProgram.createAccount({ fromPubkey: payer, newAccountPubkey: lpKey.publicKey, lamports: mintRent, space: 82, programId: TOKEN }),
    initMintIx(lpKey.publicKey, 9, auth),
    createAtaIx(payer, auth, mintA, p.progA), createAtaIx(payer, auth, mintB, p.progB),
    openPoolIx(program, p));
  return { tx, signers: [poolKey, lpKey], pool: p };
}

/** Sends a transaction: the extra keypairs sign it, then `sign` (the wallet's, or a keypair's in tests). */
export async function send(connection, payer, built, sign) {
  const { blockhash, lastValidBlockHeight } = await connection.getLatestBlockhash("confirmed");
  let packet;
  if (built.wire) {
    packet = await partialSignV1(stampV1(built.wire,blockhash),built.signers);
  } else if (built.tx?.version === 0) {
    if (built.signers.length || !built.tx.message.staticAccountKeys[0].equals(payer) ||
        built.tx.message.header.numRequiredSignatures !== 1 || !built.beforeSign)
      throw Error("Review the versioned swap again.");
    built.beforeSign();
    built.tx.message.recentBlockhash = blockhash;
    packet = built.tx;
  } else {
    built.tx.feePayer = payer;
    built.tx.recentBlockhash = blockhash;
    if (built.signers.length) built.tx.partialSign(...built.signers);
    packet = built.tx;
  }
  const signature = await sign(packet);
  // followed by asking, not by a websocket: the page may reach the chain through a relay that has none
  for (;;) {
    const s = (await connection.getSignatureStatuses([signature])).value[0];
    if (s?.err) throw new Error(`the transaction failed: ${JSON.stringify(s.err)}`);
    if (s && (s.confirmationStatus === "confirmed" || s.confirmationStatus === "finalized")) return signature;
    if ((await connection.getBlockHeight("confirmed")) > lastValidBlockHeight) throw new Error("the transaction expired before it landed: try again");
    await new Promise((r) => setTimeout(r, 1000));
  }
}

/** Why the program refused, in words, from its error. */
export function explain(err) {
  const s = String(err?.message ?? err);
  if (s.includes("InvalidArgument") || s.includes('"Custom":8589934592') || s.includes("0x200000000")) return "the price moved past your slippage limit, or the amount is too small";
  if (s.includes('"Custom":1') || s.includes("insufficient")) return "not enough tokens or SOL";
  if (s.includes("InvalidAccountData")) return "the program refused an account (for a new pool: a token with a transfer fee, hook, permanent delegate or other unsupported extension)";
  return s.length > 200 ? s.slice(0, 200) + "…" : s;
}

// ------------------------------------------------------------------ launches (OpenCurve)

export const METADATA_PROGRAM = new PublicKey("metaqbxxUerdq28cj1RbAWkYQm3ybzjb6a8bt518x1s");
const borshString = (t) => { const b = Buffer.from(t, "utf8"); const l = Buffer.alloc(4); l.writeUInt32LE(b.length); return Buffer.concat([l, b]); };

/** Metaplex CreateMetadataAccountV3: the token's name, symbol and metadata URI, for wallets; immutable. */
export function createMetadataIx(mint, authorityKey, payer, { name, symbol, uri }) {
  const [metadata] = PublicKey.findProgramAddressSync([Buffer.from("metadata"), METADATA_PROGRAM.toBuffer(), mint.toBuffer()], METADATA_PROGRAM);
  const data = Buffer.concat([Buffer.from([33]), borshString(name), borshString(symbol), borshString(uri),
    Buffer.from([0, 0]), Buffer.from([0, 0, 0]), Buffer.from([0]), Buffer.from([0])]);
  return new TransactionInstruction({
    programId: METADATA_PROGRAM, data,
    keys: [meta(metadata, true), meta(mint, false), meta(authorityKey, false, true), meta(payer, true, true),
      meta(authorityKey, false), meta(SystemProgram.programId, false)],
  });
}
export const mintToIx = (mint, dest, authorityKey, amount) => new TransactionInstruction({
  programId: TOKEN, data: Buffer.concat([Buffer.from([7]), le64(amount)]), keys: [meta(mint, true), meta(dest, true), meta(authorityKey, false, true)],
});
/** SetAuthority: the mint authority set to none, so no more can ever be minted. */
export const revokeMintIx = (mint, authorityKey) => new TransactionInstruction({
  programId: TOKEN, data: Buffer.from([6, 0, 0]), keys: [meta(mint, true), meta(authorityKey, false, true)],
});

export function openCurveIx(program, p, creator, creatorA, virtB, amountA) {
  const ix = openPoolIx(program, p);
  ix.data = Buffer.concat([Buffer.from([4]), ix.data.subarray(1, 4), le64(virtB), le64(amountA)]);
  ix.keys[4] = meta(p.vaultA, true); // the supply goes into vault A
  ix.keys.splice(6, 1); // a curve has no LP mint
  ix.keys.push(meta(creator, false, true), meta(creatorA, true));
  return ix;
}

/** A launch, in one transaction: a new token (supply minted to its creator, named by Metaplex metadata,
 * minting then revoked for good), and its curve against `quote` (lSOL) with a virtual reserve `virtB`,
 * the whole supply in it. Returns the transaction, its extra signers, and the pool as it will be. */
export async function launchTx(connection, program, creator, { name, symbol, uri, supply, decimals, quote, virtB }, priority = 0) {
  const quoteInfo = await connection.getAccountInfo(quote);
  if (!quoteInfo) throw new Error("the quote token is missing");
  const mintKey = Keypair.generate(), poolKey = Keypair.generate();
  const mint = mintKey.publicKey;
  const [auth, bump] = authority(program, poolKey.publicKey);
  const p = {
    address: poolKey.publicKey, auth, bump, fee: 0, mintA: mint, mintB: quote, progA: TOKEN, progB: quoteInfo.owner,
    vaultA: ataOf(auth, mint, TOKEN), vaultB: ataOf(auth, quote, quoteInfo.owner), lpMint: PublicKey.default,
    decA: decimals, decB: quoteInfo.data[44], resA: supply, resB: 0n, shares: 0n, virtA: 0n, virtB,
  };
  const [poolRent, mintRent] = await Promise.all([connection.getMinimumBalanceForRentExemption(POOL_SIZE), connection.getMinimumBalanceForRentExemption(82)]);
  const creatorA = ataOf(creator, mint, TOKEN);
  const tx = new Transaction().add(...budget(300_000, priority),
    SystemProgram.createAccount({ fromPubkey: creator, newAccountPubkey: mint, lamports: mintRent, space: 82, programId: TOKEN }),
    initMintIx(mint, decimals, creator),
    createAtaIx(creator, creator, mint, TOKEN),
    mintToIx(mint, creatorA, creator, supply),
    createMetadataIx(mint, creator, creator, { name, symbol, uri }),
    revokeMintIx(mint, creator),
    SystemProgram.createAccount({ fromPubkey: creator, newAccountPubkey: poolKey.publicKey, lamports: poolRent, space: POOL_SIZE, programId: program }),
    createAtaIx(creator, auth, mint, TOKEN), createAtaIx(creator, auth, quote, p.progB),
    openCurveIx(program, p, creator, creatorA, virtB, supply));
  return { tx, signers: [mintKey, poolKey], pool: p };
}
