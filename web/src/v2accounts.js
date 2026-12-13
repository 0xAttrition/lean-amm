// Read only from the caller's configured network. The pool list is a discovery
// hint. Use a single getMultipleAccounts snapshot for every priced pool, its
// clock, both mints and both vaults. Never infer balances from an index.
import { PublicKey, SYSVAR_CLOCK_PUBKEY } from "@solana/web3.js";
import { Buffer } from "buffer";
import { TOKEN, TOKEN_2022, WSOL } from "./amm.js";
import { U64, readPool, readPosition, feeRate, pointOf, positionState } from "./v2.js";
import { trackHookPool, inspectPoolHooks } from "./v2hooks.js";

import { POOL_SIZE, POSITION_SIZE, POOL_MAGIC, POSITION_MAGIC } from "./v2deployment.js";
export { POOL_SIZE, POSITION_SIZE };
export { WSOL };
// Public Solana mainnet addresses pinned by the token picker in tokens.js.
export const LSOL = new PublicKey("LSoLDHpfdqaM4DSe76EX5Yj72ZT14UgLQFb7964QCib");
export const USDC = new PublicKey("EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v");
export const USDT = new PublicKey("Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB");
export const DEFAULT_LAUNCH_SUPPLY = 1_000_000_000_000_000n;
const SYSVAR_OWNER = new PublicKey("Sysvar1111111111111111111111111111111111111");
const nameOf = k => k.toBase58();
const key = b => new PublicKey(b);
const eq = (a, b) => a.equals(b);
const readKey = (b, i) => key(b.subarray(i, i+32));
const optKey = (b, i) => b.subarray(i, i+32).some(Boolean) ? readKey(b, i) : null;
const check = (ok, msg) => { if (!ok) throw Error(msg); };

export function programKey(value) {
  check(value && (value instanceof PublicKey || typeof value === "string"), "Configure the v2 program first");
  const program = new PublicKey(value);
  check(![PublicKey.default, TOKEN, TOKEN_2022].some(k => eq(k, program)), "Invalid v2 program");
  return program;
}

function clockOf(info) {
  check(info && eq(info.owner, SYSVAR_OWNER) && info.data.length === 40, "Missing chain clock");
  const d = Buffer.from(info.data);
  const unixTime = d.readBigInt64LE(32);
  check(unixTime >= 0n, "Invalid chain clock");
  return { slot: d.readBigUInt64LE(0), epoch: d.readBigUInt64LE(16), unixTime };
}

function extensions(d, kind) {
  const list = new Map();
  if (d.length === (kind === 1 ? 82 : 165)) return list;
  check(d.length >= 166 && d[165] === kind, "Invalid Token-2022 account type");
  for (let o = 166; o < d.length; ) {
    if (o + 2 > d.length || d.readUInt16LE(o) === 0) {
      check(!d.subarray(o).some(Boolean), "Invalid extension padding");
      break;
    }
    check(o + 4 <= d.length, "Missing extension length");
    const type = d.readUInt16LE(o), size = d.readUInt16LE(o+2);
    o += 4;
    check(!list.has(type) && o+size <= d.length && list.size < 64, "Invalid token extension");
    list.set(type, d.subarray(o, o+size));
    o += size;
  }
  return list;
}

// Token-2022 TransferFeeConfig holds two packed 18-byte schedules after
// two authorities and the withheld token amount. Select by on-chain epoch.
function readFee(d, epoch) {
  const read = offset => {
    const bps = BigInt(d.readUInt16LE(offset+16));
    check(bps <= 10000n, "Invalid transfer fee rate");
    return { epoch: d.readBigUInt64LE(offset), maximum: d.readBigUInt64LE(offset+8), bps };
  };
  const older = read(72), newer = read(90);
  check(newer.epoch >= older.epoch, "Invalid fee schedule");
  return { fee: epoch >= newer.epoch ? newer : older, upcomingFee: epoch < newer.epoch ? newer : null,
    feeAuthority: optKey(d, 0) };
}

const flagFor = type => 2 ** (type <= 28 ? type : 30);
const lengths = new Map([[1,108],[3,32],[6,1],[9,0],[12,32],[14,64],[26,33]]);
const passive = new Set([18,19,20,21,22,23]); // metadata, groups and pointers
export function readMint(mint, account, epoch, checkHookSeparately = false) {
  check(account && !account.executable && (eq(account.owner, TOKEN) || eq(account.owner, TOKEN_2022)),
    "Mint belongs to an unsupported token program");
  const d = Buffer.from(account.data);
  check(d.length >= 82 && (d.length === 82 || eq(account.owner, TOKEN_2022)) &&
    d[45] === 1 && d.readUInt32LE(0) <= 1 && d.readUInt32LE(46) <= 1, "Malformed mint");
  check(!eq(mint, WSOL) || (eq(account.owner, TOKEN) && d[44] === 9), "Invalid wrapped SOL mint");
  const authorities = { permanentDelegate: null, freeze: d[46] ? readKey(d,50) : null, transferHook: null, pause: null };
  const notes = [], blocks = [];
  const mintAuthority = d[0] ? readKey(d,4) : null;
  if (mintAuthority) notes.push(nameOf(mintAuthority) + " can mint more tokens.");
  if (authorities.freeze) notes.push(nameOf(authorities.freeze) + " can freeze token accounts.");
  let flags = authorities.freeze ? 2**31 : 0;
  let fees = { fee: null, upcomingFee: null, feeAuthority: null };
  for (const [type, value] of extensions(d, 1)) {
    flags = (flags | flagFor(type)) >>> 0;
    if (lengths.has(type)) check(value.length === lengths.get(type), "Malformed mint extension");
    if (type === 1) {
      fees = readFee(value, epoch);
      notes.push("Transfer fee of " + fees.fee.bps + " bps, capped at " + fees.fee.maximum + " base units.");
      if (fees.upcomingFee) notes.push("Transfer fees change in epoch " + fees.upcomingFee.epoch + ".");
      if (fees.feeAuthority) notes.push(nameOf(fees.feeAuthority) + " can change transfer fees.");
    } else if (type === 3) {
      const close = optKey(value, 0);
      if (close) notes.push(nameOf(close) + " can close an empty mint.");
    } else if (type === 6) {
      check(value[0] === 1 || value[0] === 2, "Invalid default token account state");
      if (value[0] === 2) {
        flags = (flags | 2**29) >>> 0;
        blocks.push("New accounts start frozen. Transfers need a thawed account.");
      }
    } else if (type === 9) {
      blocks.push("Tokens are non-transferable.");
    } else if (type === 12) {
      authorities.permanentDelegate = optKey(value,0);
      if (authorities.permanentDelegate) notes.push(nameOf(authorities.permanentDelegate) + " can move or burn tokens in this pool.");
    } else if (type === 14) {
      const authority = optKey(value, 0);
      if (authority) notes.push(nameOf(authority) + " can change the transfer hook.");
      authorities.transferHook = optKey(value, 32);
      if (authorities.transferHook) {
        notes.push("Hook " + nameOf(authorities.transferHook) + " can stop transfers.");
        if (!checkHookSeparately) blocks.push("Hook accounts require a supported v2 swap. Pool creation is unavailable.");
      }
    } else if (type === 26) {
      authorities.pause = optKey(value, 0);
      if (authorities.pause) notes.push(nameOf(authorities.pause) + " can pause transfers.");
      if (value[32]) blocks.push("Transfers are paused.");
    } else if (type === 10 || type === 25) {
      blocks.push("This token uses a custom display amount. The current form does not convert that amount.");
    } else if (!passive.has(type)) {
      blocks.push("Unsupported Token-2022 mint extension " + type + ".");
    }
  }
  return { mint, program: account.owner, decimals: d[44], supply:d.readBigUInt64LE(36), mintAuthority, flags, authorities, ...fees,
    warnings: [...blocks, ...notes], blocked: blocks[0] ?? null };
}

function pairOf(mintA, mintB, rawA, rawB, clock, poolRead=false) {
  check(!eq(mintA, mintB), "Choose two different mints");
  const infoA = readMint(mintA, rawA, clock.epoch, poolRead), infoB = readMint(mintB, rawB, clock.epoch, poolRead);
  const warnings = [...infoA.warnings.map(s => "Token A · " + s), ...infoB.warnings.map(s => "Token B · " + s)];
  const blocked = infoA.blocked ? "Token A · " + infoA.blocked : infoB.blocked ? "Token B · " + infoB.blocked : null;
  return { mintA, mintB, progA: infoA.program, progB: infoB.program, decA: infoA.decimals, decB: infoB.decimals,
    infoA, infoB, clock, warnings, blocked };
}

export async function inspectPair(connection, mintA, mintB) {
  const a = key(mintA), b = key(mintB);
  const [rawA, rawB, rawClock] = await connection.getMultipleAccountsInfo([a,b,SYSVAR_CLOCK_PUBKEY], "confirmed");
  return pairOf(a,b,rawA,rawB,clockOf(rawClock));
}

// Store only public mint settings across the two approvals. Outstanding supply
// can move without changing the denomination or authorities of a quote token.
export function quoteFingerprint(info) {
  return [nameOf(info.mint), nameOf(info.program), info.decimals,
    info.mintAuthority?.toBase58() ?? "-", info.authorities.freeze?.toBase58() ?? "-"].join("|");
}

export function validateLaunchQuote(info, expected = null) {
  const { mint, program, decimals, mintAuthority, authorities } = info;
  check(program.equals(TOKEN) && !info.blocked, "Choose a classic SPL quote mint. Token-2022 extensions are unsupported for launches.");
  check(Number.isInteger(decimals) && decimals >= 0 && decimals <= 255, "Invalid quote decimals.");
  const warnings = [...info.warnings];
  if (mint.equals(LSOL)) {
    const [withdraw] = PublicKey.findProgramAddressSync([
      key("FCYwiSDonugcEKUpMvAAuMiGhDErxG2kkLPMCkSFAYAM").toBuffer(), Buffer.from("withdraw"),
    ], key("SPoo1Ku8WFXoNDMHPsrGSTSG1Y47rzgn41SLUNakuHy"));
    check(decimals === 9 && !authorities.freeze && (!mintAuthority || mintAuthority.equals(withdraw)),
      "Unexpected lSOL mint settings");
  } else if (mint.equals(WSOL)) {
    check(decimals === 9 && !mintAuthority && !authorities.freeze && info.supply === 0n, "Unexpected wrapped SOL mint settings.");
  } else if (mint.equals(USDC) || mint.equals(USDT)) {
    check(decimals === 6, "Unexpected stablecoin mint settings.");
  } else {
    warnings.unshift("Custom quote mint " + nameOf(mint) + ". Verify its address, decimals, liquidity and value independently. Anyone can create a token with a familiar name.");
    if (!info.supply && !mintAuthority) warnings.push("This quote mint has zero supply and no mint authority. No tokens are available to trade against the pool.");
  }
  if (expected != null) {
    const reviewed = typeof expected === "string" ? expected : quoteFingerprint(expected);
    check(reviewed === quoteFingerprint(info), "Quote mint settings changed. Review its address, decimals and authorities again.");
  }
  return { ...info, warnings };
}

async function launchQuoteSnapshot(connection, quote, expected) {
  const mint = key(quote);
  check(![PublicKey.default, TOKEN, TOKEN_2022, SYSVAR_CLOCK_PUBKEY].some(k => k.equals(mint)), "Invalid launch quote mint.");
  let raw, time;
  try { [raw, time] = await connection.getMultipleAccountsInfo([mint, SYSVAR_CLOCK_PUBKEY], "confirmed"); }
  catch { throw Error("Could not read the quote mint and chain clock. Try again."); }
  check(raw?.owner?.equals(TOKEN) && !raw.executable && raw.data?.length === 82,
    "Use an initialized classic SPL quote mint. Other programs and extensions are unsupported.");
  const clock = clockOf(time);
  const infoB = validateLaunchQuote(readMint(mint, raw, clock.epoch), expected);
  return { infoB, clock };
}

export async function readLaunchQuote(connection, quote = LSOL, expected = null) {
  return (await launchQuoteSnapshot(connection, quote, expected)).infoB;
}

// This preview models the new mint after issuance and authority removal.
// The quote mint and the clock always come from the same confirmed read.
export async function inspectLaunchPair(connection, mint, quote = LSOL, supply = DEFAULT_LAUNCH_SUPPLY, expected = null) {
  const a = key(mint), b = key(quote);
  check(!eq(a,b), "Choose a different quote mint.");
  check(typeof supply === "bigint" && supply > 0n && supply <= U64, "Invalid launch supply.");
  const { infoB, clock } = await launchQuoteSnapshot(connection, b, expected);
  const infoA={ mint:a,program:TOKEN,decimals:6,supply,mintAuthority:null,flags:0,
    authorities:{permanentDelegate:null,freeze:null,transferHook:null,pause:null},
    fee:null,upcomingFee:null,feeAuthority:null,warnings:[],blocked:null };
  return { mintA:a,mintB:b,progA:TOKEN,progB:TOKEN,decA:6,decB:infoB.decimals,infoA,infoB,clock,
    warnings:infoB.warnings,blocked:null };
}

function vaultOf(account, info, authority) {
  check(account && !account.executable && eq(account.owner, info.program), "Wrong token program for vault");
  const d = Buffer.from(account.data);
  check(d.length >= 165 && (d.length === 165 || eq(info.program, TOKEN_2022)) &&
    eq(readKey(d,0), info.mint) && eq(readKey(d,32), authority) &&
    (d[108] === 1 || d[108] === 2) && d.readUInt32LE(72) === 0 && d.readUInt32LE(129) === 0,
    "Invalid v2 vault");
  let blocked = d[108] === 2 ? "Vault is frozen." : null;
  for (const [type, value] of extensions(d, 2)) {
    if ([2, 7, 15, 27].includes(type)) continue;
    if ((type === 8 || type === 11) && value[0] === 0) continue;
    blocked = "Unsupported Token-2022 vault extension " + type + ".";
  }
  return { balance: d.readBigUInt64LE(64), blocked };
}

export function verifyPool(program, pool) {
  check(pool?.version === 2 && eq(pool.program, program), "Unexpected v2 deployment");
  // The contract verifies the stored bump. An alternate valid bump can
  // produce a different authority than findProgramAddressSync's first one.
  const auth = PublicKey.createProgramAddressSync([Buffer.from("auth"), pool.address.toBuffer(),
    Buffer.from([pool.bump])], program);
  check(eq(pool.auth, auth), "Wrong pool authority");
  check(new Set([pool.address, pool.auth, pool.mintA, pool.mintB, pool.vaultA, pool.vaultB].map(nameOf)).size === 6,
    "Overlapping pool accounts");
  check(eq(pool.mintA, pool.a.mint) && eq(pool.mintB, pool.b.mint) &&
    eq(pool.vaultA, pool.a.vault) && eq(pool.vaultB, pool.b.vault), "Inconsistent pool addresses");
}

function header(program, address, account) {
  check(account && !account.executable && eq(account.owner, program), "Wrong pool owner");
  const p = readPool(account.data,key);
  check(account.data[12] <= 1 && account.data[13] <= 1 && account.data[15] <= 1 &&
    p.mode <= 2 && p.schedule <= 2 && p.compound <= 10000 && (p.mode === 2 || !p.compound) &&
    p.cliff >= 500000n && p.cliff <= 890000000n && p.periods <= 65535n &&
    (!p.schedule || (p.frequency && p.periods && p.reduction &&
      (p.schedule === 1 ? p.reduction * p.periods <= p.cliff : p.reduction < 10000n))) &&
    (!p.dynamic || (p.filter < p.decay && p.dynamicReduction < 10000 && p.maxVolatility < 16777216 &&
      p.control < 16777216n && p.volatility <= BigInt(p.maxVolatility))) &&
    p.permanent <= p.liquidity &&
    p.a.reserve + p.a.virtual <= U64 && p.b.reserve + p.b.virtual <= U64,
    "Invalid pool parameters");
  const pool = { ...p, program, address,
    mintA: p.a.mint, mintB: p.b.mint, vaultA: p.a.vault, vaultB: p.b.vault,
    resA: p.a.reserve, resB: p.b.reserve, virtA: p.a.virtual, virtB: p.b.virtual };
  verifyPool(program, pool);
  return pool;
}

function complete(p, rawA, rawB, vaultA, vaultB, clock) {
  const pair = pairOf(p.mintA,p.mintB,rawA,rawB,clock,true);
  const warnings = pair.warnings;
  let blocked = pair.blocked, impaired = false;
  if (p.adjustable) warnings.unshift("Adjustable pool. Its sole position holder can move the price while all liquidity is unlocked.");
  for (const [side, state, mint, vault] of [["A",p.a,pair.infoA,vaultA],["B",p.b,pair.infoB,vaultB]]) {
    check(state.decimals === mint.decimals, "Token decimals changed");
    const status = vaultOf(vault,mint,p.auth);
    state.balance = status.balance;
    if (state.balance < state.reserve + state.owed + state.protocol) {
      impaired = true;
      blocked = "Vault " + side + " holds less than the pool accounts for.";
      warnings.push(blocked);
    }
    if (status.blocked) {
      blocked = "Vault " + side + " · " + status.blocked;
      warnings.push(blocked);
    }
    if (state.flags !== mint.flags || Object.keys(state.authorities).some(k =>
      state.authorities[k]?.toBase58() !== mint.authorities[k]?.toBase58())) {
      warnings.push("Token " + side + " permissions have changed since this pool opened. Review current authorities.");
    }
  }
  const point = pointOf({ ...p, clock });
  const active = point >= p.activation;
  if (!active) warnings.push("Swaps open at " + (p.byTime ? "Unix time " : "slot ") + p.activation + ".");
  // Full withdrawal leaves the position's fee entitlement intact.
  if (!p.liquidity) warnings.push("No liquidity remains. Existing positions may still claim accrued fees.");
  return { ...p, ...pair, active, rate: active ? feeRate(p,point) : null, warnings, impaired, blocked };
}

const accountsOf = p => [p.address, p.mintA, p.mintB, p.vaultA, p.vaultB];
function fromSnapshot(p, data, clock) {
  const current = header(p.program,p.address,data[0]);
  check(accountsOf(current).every((k,i) => eq(k, accountsOf(p)[i])), "Changed account identities");
  const pool = complete(current,data[1],data[2],data[3],data[4],clock);
  return trackHookPool(pool,data.slice(0,5));
}

// Read-only checks already have the pool, mints, vaults and Clock in one
// finalized batch. Quoting or signing still requires hook and rent checks.
export function inspectPoolSnapshot(p,data) {
  return fromSnapshot(p,data,clockOf(data[5]));
}

async function attachRent(connection, pools) {
  await inspectPoolHooks(connection,pools);
  const native = pools.filter(p => eq(p.mintA, WSOL) || eq(p.mintB, WSOL));
  if (native.length) {
    const rent = await connection.getMinimumBalanceForRentExemption(165, "confirmed");
    check(Number.isSafeInteger(rent) && rent > 0, "Missing wrapped SOL account rent");
    for (const pool of native) pool.nativeRent = rent;
  }
  return pools;
}

export async function fetchPool(connection, program, address) {
  const id = programKey(program), k = key(address);
  const p = header(id,k,await connection.getAccountInfo(k,"confirmed"));
  const data = await connection.getMultipleAccountsInfo([...accountsOf(p),SYSVAR_CLOCK_PUBKEY],"confirmed");
  const pool = fromSnapshot(p,data,clockOf(data[5]));
  await attachRent(connection,[pool]);
  return pool;
}

export async function fetchPools(connection, program) {
  const id = programKey(program);
  const found = await connection.getProgramAccounts(id, {
    commitment: "confirmed", filters: [{ dataSize: POOL_SIZE }, { memcmp: { offset: 0, bytes: POOL_MAGIC } }],
  });
  const candidates = [], pools = [];
  for (const row of found) {
    try { candidates.push(header(id,row.pubkey,row.account)); }
    catch { /* Ignore unrecognized or unrelated accounts. */ }
  }
  for (let i = 0; i < candidates.length; i += 19) {
    const group = candidates.slice(i,i+19);
    const data = await connection.getMultipleAccountsInfo([SYSVAR_CLOCK_PUBKEY, ...group.flatMap(accountsOf)],"confirmed");
    const clock = clockOf(data[0]);
    group.forEach((p,j) => {
      try { pools.push(fromSnapshot(p, data.slice(1+5*j,6+5*j), clock)); }
      catch { /* An invalid account must not disable unrelated pools. */ }
    });
  }
  return attachRent(connection,pools);
}

function holderMint(user, account) {
  const d = account?.data;
  if (!d || !eq(account.owner, TOKEN) || d.length !== 165 || !d[108] || !eq(readKey(d,32), user) ||
      Buffer.from(d).readBigUInt64LE(64) !== 1n) return null;
  return readKey(d,0);
}

export async function fetchPositions(connection, program, user, pools) {
  const id = programKey(program), wallet = key(user);
  const byPool = new Map(pools.filter(p => p.version === 2 && eq(p.program,id)).map(p => [nameOf(p.address), p]));
  if (!byPool.size) return [];
  const owned = await connection.getTokenAccountsByOwner(wallet, { programId: TOKEN }, "confirmed");
  const nfts = new Map(), positions = [];
  for (const entry of owned.value) {
    const mint = holderMint(wallet,entry.account);
    if (mint) nfts.set(nameOf(mint),entry.pubkey);
  }
  if (!nfts.size) return [];
  // One filtered query per candidate when the wallet holds a few NFTs.
  // Wallets with many collectibles get one batched position-account scan.
  const filters = [{ dataSize: POSITION_SIZE }, { memcmp: { offset: 0, bytes: POSITION_MAGIC } }];
  const queries = nfts.size > 4 ? [filters] : [...nfts.keys()].map(bytes =>
    [...filters,{ memcmp: { offset: 40, bytes } }]);
  for (const f of queries) {
    const entries = await connection.getProgramAccounts(id,{commitment:"confirmed",filters:f});
    for (const row of entries) {
      if (!eq(row.account.owner,id) || row.account.executable) continue;
      try {
        const pos = readPosition(row.account.data,key);
        const nftAccount = nfts.get(nameOf(pos.nft)), pool = byPool.get(nameOf(pos.pool));
        if (!pool || !nftAccount) continue;
        positions.push(positionState(pool, { ...pos, address: row.pubkey, nftAccount, owner: wallet }));
      } catch { /* Skip a malformed or stale record. A builder also refreshes the position. */ }
    }
  }
  return positions;
}

// Reread all accounts used by an owned position before creating instructions.
export async function refreshOwned(connection, program, p, user, position) {
  const id = programKey(program);
  verifyPool(id,p);
  const data = await connection.getMultipleAccountsInfo([...accountsOf(p), SYSVAR_CLOCK_PUBKEY,
    position.address, position.nftAccount], "confirmed");
  const pool = fromSnapshot(p,data,clockOf(data[5]));
  check(data[6] && eq(data[6].owner,id) && !data[6].executable, "Missing v2 position");
  const state = readPosition(data[6].data,key), nft = holderMint(user,data[7]);
  check(nft && eq(nft,state.nft) && eq(nft,position.nft) && eq(state.pool,p.address),
    "Wallet no longer holds the position NFT");
  await attachRent(connection,[pool]);
  return { pool, position: positionState(pool, { ...state, address: position.address,
    nftAccount: position.nftAccount, owner:user }) };
}
