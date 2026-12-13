// The server deploys separately from the web client, with no npm dependencies.
// Import the release pins from the same source as the relay. Every read is finalized.
import { createHash } from "node:crypto";
import {
  V2_PROGRAM, V2_BUILD_SIZE, V2_BUILD_SHA256, V2_UPGRADE_AUTHORITY, V2_GENESIS,
  POOL_SIZE, POOL_MAGIC, POSITION_SIZE, POSITION_MAGIC,
} from "./v2deployment.mjs";

export const TOKEN = "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA";
export const TOKEN_2022 = "TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb";
const LOADER = "BPFLoaderUpgradeab1e11111111111111111111111";
// Public upgradeable-loader PDA for the pinned v2 program (bump 255).
const PROGRAM_DATA = "2tjHEXtdLZv9uFeTcVSp9wKaMHQr9tCp3fMfP9EJMrYi";
const BASE58 = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
const MAX = (1n << 64n) - 1n;
const sha = () => createHash("sha256");
export const check = (ok) => { if (!ok) throw Error("Incomplete v2 index data"); };
export const positive = n => Number.isSafeInteger(n) && n > 0;
export const textAmounts = value => JSON.stringify(value, (_, n) => typeof n === "bigint" ? String(n) : n);

export function decode(text) {
  check(typeof text === "string" && text.length <= 256);
  let n = 0n;
  for (const ch of text) {
    const i = BASE58.indexOf(ch);
    check(i >= 0);
    n = n * 58n + BigInt(i);
  }
  const h = n.toString(16);
  return Buffer.concat([Buffer.alloc(text.match(/^1*/)[0].length),
    n === 0n ? Buffer.alloc(0) : Buffer.from(h.length % 2 ? "0" + h : h, "hex")]);
}

export function encode(bytes) {
  let n = BigInt("0x" + bytes.toString("hex")), text = "";
  while (n > 0n) { text = BASE58[Number(n % 58n)] + text; n /= 58n; }
  for (const b of bytes) { if (b) break; text = "1" + text; }
  return text;
}

export const isAddress = text => typeof text === "string" && /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(text)
  && decode(text).length === 32;
const key = (b, i) => encode(b.subarray(i, i+32));
const opt = (b, i) => b.subarray(i,i+32).some(Boolean) ? key(b,i) : null;
const u64 = (b, i) => b.readBigUInt64LE(i);
const u128 = (b, i) => u64(b,i) | (u64(b,i+8) << 64n);
const unique = keys => new Set(keys).size === keys.length;

function raw(acc, owner, executable = false) {
  check(acc?.owner === owner && acc.executable === executable && Array.isArray(acc.data) &&
    acc.data[1] === "base64" && typeof acc.data[0] === "string");
  const b = Buffer.from(acc.data[0], "base64");
  check(b.toString("base64") === acc.data[0]);
  return b;
}

async function accounts(rpc, method, target, extra = {}) {
  const response = await rpc(method, [target, { encoding: "base64", commitment: "finalized", ...extra }]);
  const slot = response?.context?.slot;
  check(positive(slot) && slot >= (extra.minContextSlot || 0) && Array.isArray(response.value));
  if (Array.isArray(target)) check(response.value.length === target.length);
  return { slot, rows: response.value };
}

export async function deployment(rpc) {
  check(await rpc("getGenesisHash", []) === V2_GENESIS);
  const { slot, rows } = await accounts(rpc, "getMultipleAccounts", [V2_PROGRAM, PROGRAM_DATA]);
  const program = raw(rows[0], LOADER, true), data = raw(rows[1], LOADER);
  check(program.length === 36 && program.readUInt32LE(0) === 2 && key(program,4) === PROGRAM_DATA);
  check([V2_BUILD_SIZE, V2_BUILD_SIZE * 2].includes(data.length - 45) &&
    data.readUInt32LE(0) === 3 && (data[12] === 0 || data[12] === 1));
  // Loader None may leave the former authority in the fixed 45-byte header.
  const programFrozen = data[12] === 0;
  const upgradeAuthority = programFrozen ? null : key(data,13);
  check(programFrozen || upgradeAuthority === V2_UPGRADE_AUTHORITY);
  const image = data.subarray(45, 45+V2_BUILD_SIZE);
  check(sha().update(image).digest("hex") === V2_BUILD_SHA256 && !data.subarray(45+V2_BUILD_SIZE).some(Boolean));
  const deployedSlot = Number(u64(data,4));
  check(positive(deployedSlot) && deployedSlot < slot);
  return { slot, deployedSlot, programFrozen, upgradeAuthority };
}

function parsePool(address, account) {
  const d = raw(account, V2_PROGRAM);
  check(isAddress(address) && d.length === POOL_SIZE && d.toString("utf8",0,8) === "LEANAMM2");
  const auth = key(d,144);
  const derived = sha().update("auth").update(decode(address)).update(d.subarray(8,9))
    .update(decode(V2_PROGRAM)).update("ProgramDerivedAddress").digest();
  check(encode(derived) === auth);
  const side = i => {
    const reserve = u64(d,176+8*i), virtual = u64(d,192+8*i);
    const owed = u64(d,256+8*i), protocol = u64(d,272+8*i);
    const book = reserve + owed + protocol;
    check(book <= MAX && reserve + virtual <= MAX);
    const off = 424 + 128*i;
    return { mint:key(d,16+32*i), vault:key(d,80+32*i), decimals:d[9+i],
      reserve, virtual, owed, protocol, book, flagsAtOpen:d.readUInt32LE(376+4*i),
      authoritiesAtOpen:{ permanentDelegate:opt(d,off), freeze:opt(d,off+32),
        transferHook:opt(d,off+64), pause:opt(d,off+96) } };
  };
  const a = side(0), b = side(1);
  const liquidity = u64(d,208), permanent = u64(d,216), positions = u64(d,384);
  const cliff = u64(d,288), periods = u64(d,296), frequency = u64(d,304), reduction = u64(d,312);
  const compound = d.readUInt16LE(328);
  check(unique([address,auth,a.mint,b.mint,a.vault,b.vault]) && permanent <= liquidity && positions > 0n);
  check(d[11] <= 2 && d[12] <= 1 && d[13] <= 1 && d[14] <= 2 && d[15] <= 1 &&
    cliff >= 500000n && cliff <= 890000000n && compound <= 10000 && (d[11] === 2 || !compound) &&
    periods <= 65535n && (!d[14] || (frequency && periods && reduction &&
      (d[14] === 1 ? reduction*periods <= cliff : reduction < 10000n))));
  return { address, auth, creator:key(d,392), a, b, liquidity, permanent, positions,
    accA:u128(d,224), accB:u128(d,240), mode:d[11], adjustable:Boolean(d[12]), byTime:Boolean(d[13]),
    schedule:d[14], dynamic:Boolean(d[15]), cliff, periods, frequency, reduction, activation:u64(d,320), compound };
}

function parsePosition(address, account) {
  const d = raw(account, V2_PROGRAM);
  check(isAddress(address) && d.length === POSITION_SIZE && d.toString("utf8",0,8) === "LEANPOS2");
  const unlocked = u64(d,72), permanent = u64(d,80), vesting = u64(d,88);
  const liquidity = unlocked + permanent + vesting;
  check(liquidity <= MAX);
  return { address, pool:key(d,8), nft:key(d,40), liquidity, unlocked, permanent, vesting,
    cliff:u64(d,96), frequency:u64(d,104), cliffAmount:u64(d,112), perPeriod:u64(d,120),
    periods:u64(d,128), released:u64(d,136), checkpointA:u128(d,144), checkpointB:u128(d,160),
    pendingA:u64(d,176), pendingB:u64(d,184) };
}

// Vault amount excludes Token-2022 withheld fees in its TLV data. Donations
// above the book do not increase this pool's recorded liquidity either.
function attach(side, auth, mintAccount, vaultAccount) {
  const tokenProgram = mintAccount?.owner;
  check([TOKEN, TOKEN_2022].includes(tokenProgram));
  const m = raw(mintAccount, tokenProgram), v = raw(vaultAccount, tokenProgram);
  check((m.length === 82 || (tokenProgram === TOKEN_2022 && m.length >= 166 && m[165] === 1)) &&
    m[45] === 1 && m[44] === side.decimals && m.readUInt32LE(0) <= 1 && m.readUInt32LE(46) <= 1);
  check((v.length === 165 || (tokenProgram === TOKEN_2022 && v.length >= 166 && v[165] === 2)) &&
    key(v,0) === side.mint && key(v,32) === auth && [1,2].includes(v[108]) &&
    !v.readUInt32LE(72) && !v.readUInt32LE(129));
  const balance = u64(v,64);
  Object.assign(side, { tokenProgram, balance, frozen:v[108] === 2, impaired:balance < side.book });
}

function valueUsd(side, info) {
  if (side.reserve === 0n) return 0;
  const q = info[side.mint];
  if (!q?.verified || q.decimals !== side.decimals || !Number.isFinite(q.usd) || q.usd <= 0) return null;
  const value = Number(side.reserve) / 10**side.decimals * q.usd;
  return Number.isFinite(value) ? value : null;
}

const scan = (rpc, dataSize, magic, minContextSlot) => accounts(rpc, "getProgramAccounts", V2_PROGRAM,
  { withContext:true, minContextSlot, filters:[{ dataSize }, { memcmp:{ offset:0, bytes:magic } }] });
const keys = p => [p.address, p.a.mint, p.b.mint, p.a.vault, p.b.vault];

// Accounts in a valuation batch share a finalized RPC context. Positions
// have their own scan slot. Never extrapolate pending fees across these reads.
export async function loadState(rpc, prices, verified) {
  const initial = await scan(rpc, POOL_SIZE, POOL_MAGIC, verified.slot);
  const headers = initial.rows.map(({ pubkey,account }) => parsePool(pubkey,account));
  const scanned = await scan(rpc, POSITION_SIZE, POSITION_MAGIC, initial.slot);
  const positions = scanned.rows.map(({ pubkey,account }) => parsePosition(pubkey,account));
  const pools = new Map(), counts = new Map();
  check(unique(positions.map(p => p.address)) && unique(positions.map(p => p.nft)));
  for (const p of positions) counts.set(p.pool, (counts.get(p.pool) || 0)+1);
  for (let offset = 0; offset < headers.length; offset += 20) {
    const batch = headers.slice(offset,offset+20);
    const ids = [...new Set(batch.flatMap(keys))];
    const { slot, rows } = await accounts(rpc, "getMultipleAccounts", ids, { minContextSlot:scanned.slot });
    const map = new Map(ids.map((id,i) => [id,rows[i]]));
    for (const h of batch) {
      const p = parsePool(h.address, map.get(h.address));
      check(!pools.has(p.address) && keys(h).every((k,i) => k === keys(p)[i]));
      for (const side of [p.a,p.b]) attach(side,p.auth,map.get(side.mint),map.get(side.vault));
      p.slot = slot;
      p.impaired = p.a.impaired || p.b.impaired;
      p.indexedPositions = counts.get(p.address) || 0;
      check(p.positions === BigInt(p.indexedPositions));
      pools.set(p.address,p);
    }
  }
  check(positions.every(p => pools.has(p.pool)));
  const mints = [...new Set([...pools.values()].flatMap(p => [p.a.mint,p.b.mint]))];
  let info = {};
  try { if (mints.length) info = await prices(mints); } catch { /* Pricing is optional. */ }
  for (const p of pools.values()) {
    const a = valueUsd(p.a,info), b = valueUsd(p.b,info);
    p.tvlUsd = p.impaired || a == null || b == null || !Number.isFinite(a+b) ? null : a+b;
  }
  return { pools, positions, poolScanSlot:initial.slot, positionScanSlot:scanned.slot };
}
