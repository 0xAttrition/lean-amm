import { createV2Index } from "./v2index.mjs";
// Lean AMM's backend: what the market page asks a server for, so that a visitor's browser does as little
// as possible and never holds an RPC key.
//
//   POST /rpc            a JSON-RPC relay to the RPC node named by HELIUS_RPC_URL (else mainnet's public
//                        RPC), passing on only what the page needs: listing this program's pools, reading
//                        accounts, sending a transaction that calls this program and following it
//   GET  /pools          every pool of the program, with its tokens (names, icons, decimals, USD prices,
//                        whether Jupiter verifies them), reserves and depth, refreshed every 10 s
//   GET  /tokens?q=...   Jupiter's token search, cached for a minute
//   GET  /volume?start=&end=  swap volume and fees between two unix times, by input mint (raw units),
//                        from every pool's transactions, indexed as they happen
//   POST /metadata       a launch's name, symbol, description, image (a data URL) and links (website,
//                        twitter, telegram): pinned to IPFS through Pinata (PINATA_JWT), else kept on the
//                        service's volume (served at PUBLIC_URL); answered with the metadata URI its token
//                        points at
//   GET  /m/<id>.json    that metadata (the standard token metadata JSON), and /m/<id>.<ext> its image
//   GET  /chart?pool=&interval=  a pool's price (B per A) as candles; GET /trades?pool=  its latest trades
//   GET  /health         ok
//
// No dependencies: Node 20's http and fetch.

import http from "node:http";
import { createHash, randomBytes } from "node:crypto";
import { mkdirSync, writeFileSync, readFileSync, existsSync } from "node:fs";

const PORT = Number(process.env.PORT || 8080);
const UPSTREAM = process.env.HELIUS_RPC_URL || process.env.RPC_URL || "https://api.mainnet-beta.solana.com";
const PROGRAM = process.env.LEAN_AMM_PROGRAM || "AMXwyCL9aEBrbEWdMEi1ro89VCwPhNrQPdeRkGCf9n8E";
const ORIGINS = (process.env.ALLOWED_ORIGINS || "https://amm.leanclient.app,https://leanclient.app").split(",");
const JUP = "https://lite-api.jup.ag";
const SOL = "So11111111111111111111111111111111111111112";
const TOKEN = "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA";
const TOKEN_2022 = "TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb";
const TRUSTED = {
  [SOL]: "SOL", EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v: "USDC", Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB: "USDT",
  B2HU7PEkoKmhkMhfZa5tFN3YJdwLeLq6Fg85saoo111: "LEAN", LSoLDHpfdqaM4DSe76EX5Yj72ZT14UgLQFb7964QCib: "lSOL", JUPyiwrYJFskUPiHa7hkeR8VUtAeFoSYbKedZNsDvCN: "JUP",
  DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263: "BONK", J1toso1uCk3RLmjorhTtrVwY9HJ7X8V9yYac6Y7kGCPn: "JitoSOL",
  mSoLzYCxHdYgdzU16g5QSh3i5K3z3KZK7ytfqcJm7So: "mSOL", "2b1kV6DkPAnxd5ixfnxCpjxmKwqjjaYmCZfHsFu24GXo": "PYUSD",
};

// ------------------------------------------------------------------ base58 and the program's key

const B58 = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
const decode58 = (s) => Buffer.from([...s].reduce((n, c) => n * 58n + BigInt(B58.indexOf(c)), 0n).toString(16).padStart(64, "0"), "hex");
function encode58(b) {
  let n = BigInt("0x" + (Buffer.from(b).toString("hex") || "0")), s = "";
  while (n > 0n) { s = B58[Number(n % 58n)] + s; n /= 58n; }
  for (const x of b) { if (x !== 0) break; s = "1" + s; }
  return s;
}
const PROGRAM_KEY = decode58(PROGRAM);
// lSOL's stake pool: a stake-pool program call is passed on when the transaction names this pool
const STAKE_POOL_KEY = decode58("SPoo1Ku8WFXoNDMHPsrGSTSG1Y47rzgn41SLUNakuHy");
const LSOL_POOL_KEY = decode58(process.env.LSOL_POOL || "FCYwiSDonugcEKUpMvAAuMiGhDErxG2kkLPMCkSFAYAM");

// ------------------------------------------------------------------ the RPC relay

const ALLOWED = new Set([
  "getProgramAccounts", "getMultipleAccounts", "getAccountInfo", "getBalance", "getLatestBlockhash",
  "getMinimumBalanceForRentExemption", "getBlockHeight", "getSignatureStatuses", "sendTransaction",
  "getTokenAccountBalance", "getSlot", "getTokenAccountsByOwner", "getEpochInfo",
]);

// the stake program: lSOL's full-value unstake leaves the user a stake account, deactivated, which they claim
const STAKE_KEY = decode58("Stake11111111111111111111111111111111111111");

/** A getProgramAccounts of the stake program for one withdrawer's accounts: exactly the page's query (stake
 * accounts, by one wallet's key at offset 44), which is then passed on as rebuilt here. */
function walletStakes(params) {
  const f = params[1]?.filters, m = Array.isArray(f) && f.length === 2 && f.some((x) => x?.dataSize === 200) && f.find((x) => x?.memcmp)?.memcmp;
  if (!(params[0] === "Stake11111111111111111111111111111111111111" && m && m.offset === 44 && (m.encoding ?? "base58") === "base58"
    && isKey(m.bytes) && !/^1+$/.test(m.bytes))) return false;
  params[1] = { encoding: "base64", filters: [{ dataSize: 200 }, { memcmp: { offset: 44, bytes: m.bytes } }],
    ...(["processed", "confirmed", "finalized"].includes(params[1].commitment) && { commitment: params[1].commitment }) };
  return true;
}

/** Is this transaction (base64, legacy or v0) one the page builds? Every instruction's program must be one
 * the page calls (or a wallet's compute budget, memo or Lighthouse check), and one of them this program or
 * lSOL's stake pool (its first account the pool), or else the transaction a claim: a stake Withdraw with
 * nothing else that moves funds. The stake program is passed only as the page calls it: Withdraw (a claim)
 * and Deactivate (after the pool's WithdrawStake). A program called is always among a message's own keys,
 * never a lookup table's. */
const WALLET_PROGRAMS = [
  "ComputeBudget111111111111111111111111111111", "MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr",
  "Memo1UhkJRfHyvLMcVucJwxXeuD728EqVDDwQDxFMNo", "L2TExMFKdjpN9kozasaurPirfHy9P8sbXoAN1qA3S95",
].map(decode58);
const PAGE_PROGRAMS = [...WALLET_PROGRAMS, ...[
  "11111111111111111111111111111111", TOKEN, TOKEN_2022,
  "ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL", "metaqbxxUerdq28cj1RbAWkYQm3ybzjb6a8bt518x1s",
].map(decode58)];
function pageTransaction(base64) {
  if (typeof base64 !== "string" || base64.length > 1700) return false;
  const b = Buffer.from(base64, "base64");
  let o = 0;
  const len = () => { let n = 0, s = 0, x; do { x = b[o++]; n |= (x & 0x7f) << s; s += 7; } while (x & 0x80 && s < 21); return n; };
  const skip = (size) => { const n = len(); o += size * n; return n; }; // (not o += …: that reads o before len moves it)
  skip(64); // signatures
  if (b[o] & 0x80) o++; // a versioned message's prefix
  o += 3;
  const keys = len(), at = o;
  o += 32 * keys + 32; // the keys, the blockhash
  if (o > b.length) return false;
  const key = (j) => b.subarray(at + 32 * j, at + 32 * j + 32);
  let ours = false, claim = false, moves = false;
  const n = len();
  for (let i = 0; i < n; i++) {
    if (o >= b.length) return false;
    const k = b[o++];
    if (k >= keys) return false;
    const p = key(k), na = skip(1), first = b[o - na], size = len(), tag = b[o];
    o += size; // its accounts, then its data
    if (p.equals(PROGRAM_KEY) || (p.equals(STAKE_POOL_KEY) && na > 0 && first < keys && key(first).equals(LSOL_POOL_KEY))) ours = true;
    else if (p.equals(STAKE_KEY)) { if (size === 12 && tag === 4) claim = true; else if (!(size === 4 && tag === 5)) return false; }
    else if (!PAGE_PROGRAMS.some((q) => q.equals(p))) return false;
    else if (!WALLET_PROGRAMS.some((q) => q.equals(p))) moves = true; // the system, token, ATA or metadata program
  }
  return (ours || (claim && !moves)) && o <= b.length;
}

/** The client's address: X-Real-IP, which Railway's edge sets to it (X-Forwarded-For ends with the edge's own
 * address, and a client's own value there is dropped, but X-Real-IP says it alone); an IPv6 address by its
 * /64, which one subscriber holds whole (written out in full first: `::` can stand for prefix groups). */
function clientIp(req) {
  const ip = String(req.headers["x-real-ip"] || req.socket.remoteAddress || "").trim().replace(/^::ffff:/i, "");
  if (!ip.includes(":")) return ip;
  let h; try { h = new URL(`http://[${ip}]/`).hostname.slice(1, -1); } catch { return ip; }
  const [a, b = ""] = h.split("::"), x = a ? a.split(":") : [], y = b ? b.split(":") : [];
  return [...x, ...Array(Math.max(0, 8 - x.length - y.length)).fill("0"), ...y].slice(0, 4).join(":") + "::/64";
}

/** Requests in the last minute, by address: at most 300, of which 12 transactions. When the table is full,
 * the entries whose minute is over go first, then the oldest: never everyone's at once. */
const recent = new Map();
function tooMany(ip, sending) {
  const now = Date.now();
  let r = recent.get(ip);
  if (!r || now - r.since > 60000) {
    if (r) recent.delete(ip);
    if (recent.size >= 20000) for (const [k, v] of recent) { if (recent.size < 15000 && now - v.since <= 60000) break; recent.delete(k); }
    r = { since: now, all: 0, sent: 0 };
    recent.set(ip, r);
  }
  r.all++;
  if (sending) r.sent++;
  return r.all > 300 || r.sent > 12;
}

/** The largest answer the relay passes on: 4 MiB for the lists that grow (this program's pools, a wallet's
 * token accounts), 1 MiB for anything else (a few accounts at most). */
const maxAnswer = (method) => (method === "getProgramAccounts" || method === "getTokenAccountsByOwner" ? 4 << 20 : 1 << 20);

/** Asks the RPC node; with `cap`, an answer longer than that many bytes is dropped as it comes (status 413). */
async function upstream(method, params, id = 1, cap = 0) {
  const r = await fetch(UPSTREAM, {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id, method, params }), signal: AbortSignal.timeout(15000),
  });
  if (!cap) return { status: r.status, body: Buffer.from(await r.arrayBuffer()) };
  const parts = [];
  let size = 0;
  for await (const chunk of r.body) {
    size += chunk.length;
    if (size > cap) return { status: 413, body: Buffer.alloc(0) }; // (leaving the loop cancels the rest)
    parts.push(chunk);
  }
  return { status: r.status, body: Buffer.concat(parts) };
}

async function rpc(req, body, ip) {
  const fail = (id, message, code = -32601) => ({ status: 200, json: { jsonrpc: "2.0", id: id ?? null, error: { code, message } } });
  if (!body || Array.isArray(body) || typeof body.method !== "string") return fail(null, "one JSON-RPC request at a time");
  const { method, params = [], id } = body;
  if (!Array.isArray(params)) return fail(id, "params: an array", -32602);
  if (!ALLOWED.has(method)) return fail(id, `${method} is not passed on here`);
  if (tooMany(ip, method === "sendTransaction")) return { status: 429, json: { jsonrpc: "2.0", id, error: { code: -32005, message: "too many requests: wait a minute" } } };
  if (method === "sendTransaction") {
    if (!(params[1]?.encoding === "base64" && pageTransaction(params[0]))) return fail(id, "only the page's own transactions are sent from here");
    params[1] = { encoding: "base64", skipPreflight: false, preflightCommitment: "confirmed", maxRetries: Math.min(5, Number(params[1].maxRetries) || 0) };
  }
  if (method === "getProgramAccounts" && params[0] !== PROGRAM && !walletStakes(params)) return fail(id, "only this program's accounts, or one wallet's stake accounts, are listed here");
  if (method === "getMultipleAccounts" && !(Array.isArray(params[0]) && params[0].length <= 100)) return fail(id, "at most 100 accounts at a time");
  if (method === "getSignatureStatuses" && !(Array.isArray(params[0]) && params[0].length <= 50)) return fail(id, "at most 50 signatures at a time");
  try {
    const r = await upstream(method, params, id, maxAnswer(method));
    if (r.status === 413) return fail(id, "the answer is too large to pass on", -32000);
    return { status: r.status, raw: r.body };
  } catch {
    return { status: 502, json: { jsonrpc: "2.0", id, error: { code: -32000, message: "the RPC node did not answer" } } };
  }
}

// ------------------------------------------------------------------ tokens (Jupiter), cached

const tokenCache = new Map(); // mint → { info, at }, at most 20,000 (the oldest go first)
const remember = (m, entry) => {
  tokenCache.delete(m);
  tokenCache.set(m, entry);
  if (tokenCache.size > 20000) tokenCache.delete(tokenCache.keys().next().value);
};
/** A base58 string that is 32 bytes: a key. */
const isKey = (s) => typeof s === "string" && /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(s) && encode58(decode58(s)) === s && decode58(s).length === 32;
const searchCache = new Map(); // query → { list, at }

/** Asks Jupiter. What visitors' requests cause is at most 100 calls a minute for the whole server (random
 * searches must not use up this server's standing with Jupiter); the pools' own refresh is not counted. */
let jupMinute = { at: 0, n: 0 };
async function jup(path, visitor = true) {
  if (Date.now() - jupMinute.at > 60000) jupMinute = { at: Date.now(), n: 0 };
  if (visitor && ++jupMinute.n > 100) throw refuse("token search is busy: try again in a minute");
  const r = await fetch(JUP + path, { signal: AbortSignal.timeout(8000) });
  if (!r.ok) throw new Error(`jupiter ${r.status}`);
  return r.json();
}
const fromJupiter = (t) => ({
  mint: t.id, symbol: TRUSTED[t.id] || t.symbol || "", name: t.name || "", icon: t.icon || "", decimals: t.decimals,
  verified: !!t.isVerified || !!TRUSTED[t.id], trusted: !!TRUSTED[t.id], tokenProgram: t.tokenProgram || TOKEN,
  freezable: !!t.freezeAuthority, usd: typeof t.usdPrice === "number" ? t.usdPrice : null, liquidity: t.liquidity || 0,
  organic: t.organicScoreLabel || "",
});

/** What Jupiter knows of these mints, at most a minute old (unlisted ones: null, asked again after 10 min). */
async function tokenInfo(mints, visitor = true) {
  const now = Date.now();
  const want = [...new Set(mints)].filter((m) => { const c = tokenCache.get(m); return !c || now - c.at > (c.info ? 60000 : 600000); });
  for (let i = 0; i < want.length; i += 100) {
    const part = want.slice(i, i + 100);
    try {
      const found = await jup(`/tokens/v2/search?query=${part.join(",")}`, visitor);
      for (const t of found) if (part.includes(t.id)) remember(t.id, { info: fromJupiter(t), at: now });
      for (const m of part) if (!found.some((t) => t.id === m)) remember(m, { info: tokenCache.get(m)?.info || null, at: now });
    } catch (e) { if (e.visitor) throw e; /* (over the budget: 503, and the page asks Jupiter itself) stale names are better than none */ }
  }
  return Object.fromEntries(mints.map((m) => [m, tokenCache.get(m)?.info || null]));
}

async function search(q) {
  q = String(q || "").trim().slice(0, 100);
  if (!q) return [];
  const c = searchCache.get(q);
  if (c && Date.now() - c.at < 60000) return c.list;
  const list = (await jup(`/tokens/v2/search?query=${encodeURIComponent(q)}`)).map(fromJupiter)
    .sort((a, b) => Number(b.trusted) - Number(a.trusted) || Number(b.verified) - Number(a.verified) || b.liquidity - a.liquidity)
    .slice(0, 50);
  for (const t of list) remember(t.mint, { info: t, at: Date.now() });
  if (searchCache.size > 2000) searchCache.clear();
  searchCache.set(q, { list, at: Date.now() });
  return list;
}

// ------------------------------------------------------------------ the pools, cached

const POOL_SIZE = 256;
let pools = { at: 0, body: null, byAddr: new Map(), refreshing: null, failedAt: 0, error: null }, poolInfo = {};

/** Is the pool's recorded authority the address derived from "auth", the pool and its bump (the program's
 * own: it signed a zero-byte allocation for it on opening, so that address is off the curve)? Only then does
 * the program alone control the vaults; a pool opened otherwise, before the check on chain, is not listed. */
function ownAuthority(p) {
  const pda = createHash("sha256").update("auth").update(decode58(p.address)).update(Buffer.from([p.bump]))
    .update(PROGRAM_KEY).update("ProgramDerivedAddress").digest();
  return pda.equals(decode58(p.auth));
}

function parsePool(address, b) {
  if (b.length !== POOL_SIZE || b.subarray(0, 8).toString() !== "LEANAMM1") return null;
  const key = (o) => encode58(b.subarray(o, o + 32));
  return {
    address, fee: b.readUInt16LE(12), decA: b[9], decB: b[10], mintA: key(16), mintB: key(48), vaultA: key(80), vaultB: key(112),
    lpMint: key(144), auth: key(176), resA: b.readBigUInt64LE(208).toString(), resB: b.readBigUInt64LE(216).toString(),
    shares: b.readBigUInt64LE(224).toString(), bump: b[8],
    virtA: b.readBigUInt64LE(232).toString(), virtB: b.readBigUInt64LE(240).toString(),
  };
}


const LSOL_MINT = process.env.LSOL_MINT || "LSoLDHpfdqaM4DSe76EX5Yj72ZT14UgLQFb7964QCib";
const LSOL_POOL_ADDR = process.env.LSOL_POOL || "FCYwiSDonugcEKUpMvAAuMiGhDErxG2kkLPMCkSFAYAM";
async function lsolPrice(solUsd) {
  if (!solUsd) return null;
  try {
    const j = JSON.parse((await upstream("getAccountInfo", [LSOL_POOL_ADDR, { encoding: "base64", dataSlice: { offset: 258, length: 16 } }])).body.toString());
    const b = Buffer.from(j.result.value.data[0], "base64");
    const total = Number(b.readBigUInt64LE(0)), supply = Number(b.readBigUInt64LE(8));
    return solUsd * (supply ? total / supply : 1);
  } catch { return solUsd; }
}
/** When a pool was opened: its oldest transaction's time (kept, it never changes). */
const opened = new Map();
async function openedAt(pool) {
  if (opened.has(pool)) return opened.get(pool);
  let before, t = null;
  try {
    for (let page = 0; page < 20; page++) {
      const j = JSON.parse((await upstream("getSignaturesForAddress", [pool, { limit: 1000, ...(before ? { before } : {}) }])).body.toString());
      const sigs = j.result || [];
      if (!sigs.length) break;
      t = sigs[sigs.length - 1].blockTime ?? t;
      if (sigs.length < 1000) break;
      before = sigs[sigs.length - 1].signature;
    }
  } catch {}
  if (t) opened.set(pool, t);
  return t;
}
async function loadPools() {
  const r = await upstream("getProgramAccounts", [PROGRAM, { encoding: "base64", filters: [{ dataSize: POOL_SIZE }, { memcmp: { offset: 0, bytes: "DkvLjahoKdr" } }] }]);
  const j = JSON.parse(r.body.toString());
  if (j.error) throw new Error(j.error.message);
  const list = j.result.map((a) => parsePool(a.pubkey, Buffer.from(a.account.data[0], "base64"))).filter((p) => p && ownAuthority(p));
  const mints = [...new Set(list.flatMap((p) => [p.mintA, p.mintB]))];
  // each mint's token program, from the chain
  const owners = {};
  for (let i = 0; i < mints.length; i += 100) {
    const part = mints.slice(i, i + 100);
    const m = JSON.parse((await upstream("getMultipleAccounts", [part, { encoding: "base64", dataSlice: { offset: 0, length: 0 } }])).body.toString());
    (m.result?.value || []).forEach((acc, k) => { owners[part[k]] = acc?.owner || TOKEN; });
  }
  // (what was known of a pool's mints is kept here too: visitors' lookups can push them out of the cache)
  const info = await tokenInfo([...mints, SOL], false);
  for (const m in info) info[m] ??= poolInfo[m] ?? null;
  poolInfo = info;
  // lSOL, until Jupiter prices it: SOL's price at the stake pool's rate (total lamports over supply)
  const lsolUsd = await lsolPrice(info[SOL]?.usd);
  if (lsolUsd) info[LSOL_MINT] = { ...(info[LSOL_MINT] || { mint: LSOL_MINT, symbol: "lSOL", name: "Lean Staked SOL", icon: "https://amm.leanclient.app/lsol.png", decimals: 9, tokenProgram: TOKEN }), usd: lsolUsd, verified: true, trusted: true };
  const usd = (mint, units, dec) => { const t = info[mint]; return t?.verified && t.usd ? (Number(units) / 10 ** dec) * t.usd : 0; };
  const now = Math.floor(Date.now() / 1000);
  const out = [];
  for (const p0 of list) {
    const p = { ...p0, progA: owners[p0.mintA] || TOKEN, progB: owners[p0.mintB] || TOKEN, tvl: usd(p0.mintA, p0.resA, p0.decA) + usd(p0.mintB, p0.resB, p0.decB) };
    if (BigInt(p.virtB) > 0n) {
      // a launch: market cap (the curve's price times the supply it began with: (real + virtual)² / virtual
      // in B), progress to bonded (7 × the first price: (√7 − 1) × virtual of real B in), when it opened
      const eb = Number(p.resB) + Number(p.virtB), bUsd = info[p.mintB]?.usd;
      p.mcap = bUsd ? (eb * eb / Number(p.virtB) / 10 ** p.decB) * bUsd : null;
      p.progress = Number(p.resB) / ((Math.sqrt(7) - 1) * Number(p.virtB));
      p.created = await openedAt(p.address);
      const trades = poolSwaps(p.address);
      p.trades = trades.length;
      p.trades24h = trades.filter((x) => x.t >= now - 86400).length;
      p.lastTrade = trades.at(-1)?.t || null;
    }
    out.push(p);
  }
  out.sort((a, b) => b.tvl - a.tvl);
  const tokens = Object.fromEntries(mints.map((m) => [m, info[m]]));
  return JSON.stringify({ program: PROGRAM, updated: Date.now(), pools: out, tokens });
}

async function poolsBody() {
  if (pools.body && Date.now() - pools.at < 10000) return pools.body;
  // after a failed refresh the node is not asked again for 5 s: a failing node is not asked once per visitor
  if (!pools.refreshing && Date.now() - pools.failedAt > 5000) {
    pools.refreshing = loadPools().then((body) => {
      pools = { at: Date.now(), body, byAddr: new Map(JSON.parse(body).pools.map((p) => [p.address, p])), refreshing: null, failedAt: 0, error: null };
      return body;
    }).catch((e) => {
      console.log("pools:", e.message);
      Object.assign(pools, { refreshing: null, failedAt: Date.now(), error: e });
      if (pools.body) return pools.body;
      throw e;
    });
  }
  // a stale answer at once if there is one (of any age, while the node fails); the refresh lands for the next visitor
  if (pools.body && (Date.now() - pools.at < 120000 || !pools.refreshing)) return pools.body;
  return pools.refreshing || Promise.reject(pools.error);
}

// ------------------------------------------------------------------ swaps, indexed (volume and fees)
//
// Every pool's transactions, followed from the newest back to the ones already seen, each Swap of the
// program (top level or called by another program) noted at its input amount: { t, pool, mint, amount,
// fee }. Kept in memory and rebuilt from the chain on a restart (the program is young; this is small).

const CONCURRENCY = Number(process.env.INDEX_CONCURRENCY || (UPSTREAM.includes("helius") ? 16 : 3));
const seen = new Set(); // every signature looked at, a swap or not, so that none is fetched twice
const byPool = new Map(); // pool → { list: its swaps [{ t, pool, mint, amount, fee, ... }], sorted }
const note = (x) => { const e = byPool.get(x.pool); if (e) { e.list.push(x); e.sorted = false; } else byPool.set(x.pool, { list: [x], sorted: true }); };
/** A pool's swaps, oldest first (sorted when asked for: they are found newest first, page by page). */
const poolSwaps = (pool) => { const e = byPool.get(pool); if (!e) return []; if (!e.sorted) { e.list.sort((a, b) => a.t - b.t); e.sorted = true; } return e.list; };
const newest = new Map(); // pool → newest signature seen
let indexedAt = 0, indexing = null;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function call(method, params) {
  for (let i = 0; ; i++) {
    const r = await upstream(method, params).catch(() => ({ status: 599 }));
    if (r.status === 200) {
      const j = JSON.parse(r.body.toString());
      if (!j.error) return j.result;
      if (i >= 6 || !/429|Too many|rate/i.test(j.error.message)) throw new Error(j.error.message);
    } else if (i >= 6) throw new Error(`rpc ${r.status}`);
    await sleep(500 * 2 ** i);
  }
}

/** The swaps of the program in a transaction: when, which pool, the mint and amount in, and, read from the
 * vaults' balances after it, the amount out, the trader, and the pool's two reserves right after. */
function swapsOf(tx, fees, sig = "") {
  const m = tx.transaction.message;
  const keys = [...m.accountKeys, ...(tx.meta?.loadedAddresses?.writable ?? []), ...(tx.meta?.loadedAddresses?.readonly ?? [])];
  const ixs = [...m.instructions, ...(tx.meta?.innerInstructions ?? []).flatMap((i) => i.instructions)];
  const bal = (list, k) => { const e = (list || []).find((b) => keys[b.accountIndex] === k); return e ? BigInt(e.uiTokenAmount.amount) : null; };
  const out = [];
  for (const ix of ixs) {
    if (keys[ix.programIdIndex] !== PROGRAM) continue;
    const data = Buffer.from(decode58Any(ix.data));
    if (data.length < 18 || data[0] !== 2) continue;
    const pool = keys[ix.accounts[1]], f = fees.get(pool) || {};
    const vaultIn = keys[ix.accounts[5]], vaultOut = keys[ix.accounts[6]];
    const preOut = bal(tx.meta?.preTokenBalances, vaultOut), postOut = bal(tx.meta?.postTokenBalances, vaultOut), postIn = bal(tx.meta?.postTokenBalances, vaultIn);
    const mint = keys[ix.accounts[3]], aIn = mint === f.mintA;
    out.push({
      t: tx.blockTime, sig, pool, mint, amount: data.readBigUInt64LE(2), fee: f.fee ?? 0, user: keys[ix.accounts[0]],
      out: preOut != null && postOut != null ? preOut - postOut : null,
      resA: aIn ? postIn : postOut, resB: aIn ? postOut : postIn,
    });
  }
  return out;
}
function decode58Any(s) {
  let n = 0n;
  for (const c of s) n = n * 58n + BigInt(B58.indexOf(c));
  let hex = n.toString(16); if (hex.length % 2) hex = "0" + hex;
  const body = n === 0n ? Buffer.alloc(0) : Buffer.from(hex, "hex");
  let zeros = 0; for (const c of s) { if (c !== "1") break; zeros++; }
  return Buffer.concat([Buffer.alloc(zeros), body]);
}

async function indexSwaps() {
  const r = await call("getProgramAccounts", [PROGRAM, { encoding: "base64", dataSlice: { offset: 12, length: 36 }, filters: [{ dataSize: POOL_SIZE }, { memcmp: { offset: 0, bytes: "DkvLjahoKdr" } }] }]);
  // each pool's fee and mint A (bytes 12..14 and 16..48)
  const fees = new Map(r.map((a) => { const b = Buffer.from(a.account.data[0], "base64"); return [a.pubkey, { fee: b.readUInt16LE(0), mintA: encode58(b.subarray(4, 36)) }]; }));
  for (const pool of fees.keys()) {
    const stop = newest.get(pool);
    let before, first = null;
    for (let page = 0; page < 500; page++) {
      const sigs = await call("getSignaturesForAddress", [pool, { limit: 1000, ...(before ? { before } : {}), ...(stop ? { until: stop } : {}) }]);
      if (!sigs.length) break;
      first = first || sigs[0].signature;
      const todo = sigs.filter((s) => !s.err && !seen.has(s.signature));
      for (let i = 0; i < todo.length; i += CONCURRENCY) {
        await Promise.all(todo.slice(i, i + CONCURRENCY).map(async (s) => {
          const tx = await call("getTransaction", [s.signature, { encoding: "json", maxSupportedTransactionVersion: 1, commitment: "confirmed" }]);
          if (seen.has(s.signature)) return;
          seen.add(s.signature);
          if (tx && !tx.meta?.err) swapsOf(tx, fees, s.signature).forEach(note);
        }));
      }
      if (sigs.length < 1000) break;
      before = sigs[sigs.length - 1].signature;
    }
    if (first) newest.set(pool, first);
  }
  indexedAt = Date.now();
}
function keepIndexing() {
  if (!indexing) indexing = indexSwaps().catch((e) => console.log("indexing:", e.message)).finally(() => { indexing = null; });
  return indexing;
}
setInterval(keepIndexing, 60000);
keepIndexing();


/** A pool's price history as candles: B per A after each swap (real plus virtual reserves), bucketed. */
function candles(pool, virtA, virtB, seconds, since) {
  const list = poolSwaps(pool).filter((x) => x.resA != null && x.resB != null && x.t >= since);
  const out = [];
  for (const x of list) {
    const price = Number(x.resB + virtB) / Number(x.resA + virtA);
    const at = Math.floor(x.t / seconds) * seconds;
    const last = out[out.length - 1];
    if (last && last.time === at) { last.high = Math.max(last.high, price); last.low = Math.min(last.low, price); last.close = price; last.trades++; }
    else out.push({ time: at, open: last ? last.close : price, high: Math.max(price, last ? last.close : price), low: Math.min(price, last ? last.close : price), close: price, trades: 1 });
  }
  return out;
}
/** Volume and fees between two unix times, by input mint, in raw units (each pool's swaps from the first at
 * `start`, found by halving). */
function volume(start, end) {
  const vol = {}, fee = {};
  let count = 0;
  for (const pool of byPool.keys()) {
    const list = poolSwaps(pool);
    let lo = 0, hi = list.length;
    while (lo < hi) { const mid = (lo + hi) >> 1; if (list[mid].t < start) lo = mid + 1; else hi = mid; }
    for (let i = lo; i < list.length && list[i].t < end; i++) {
      const s = list[i];
      count++;
      vol[s.mint] = (vol[s.mint] ?? 0n) + s.amount;
      fee[s.mint] = (fee[s.mint] ?? 0n) + (s.amount * BigInt(s.fee)) / 10000n;
    }
  }
  const text = (o) => Object.fromEntries(Object.entries(o).map(([k, v]) => [k, v.toString()]));
  return { start, end, swaps: count, volume: text(vol), fees: text(fee), indexedThrough: Math.floor(indexedAt / 1000) };
}

// ------------------------------------------------------------------ launch metadata, on the volume

const DATA = process.env.DATA_DIR || "/data";
const IMAGES = { "image/png": "png", "image/jpeg": "jpg", "image/webp": "webp", "image/gif": "gif" };
const TYPES = Object.fromEntries(Object.entries(IMAGES).map(([t, e]) => [e, t]));
try { mkdirSync(`${DATA}/m`, { recursive: true }); } catch {}
// the address the stored files are served at (fixed: not the request's Host, which a client chooses)
const PUBLIC_URL = (process.env.PUBLIC_URL || (process.env.RAILWAY_PUBLIC_DOMAIN ? `https://${process.env.RAILWAY_PUBLIC_DOMAIN}` : "https://lean-amm-api-production.up.railway.app")).replace(/\/$/, "");
const posted = new Map(); // address → times of its posts in the last 10 minutes (every attempt)
/** An error whose message is meant for the visitor (their request was at fault, or the server is busy); any
 * other is logged, not shown. */
const refuse = (m) => Object.assign(new Error(m), { visitor: true });

/** Pins a file to IPFS through Pinata (PINATA_JWT): its gateway URL. */
async function pin(bytes, filename, type) {
  const form = new FormData();
  form.append("file", new Blob([bytes], { type }), filename);
  const r = await fetch("https://api.pinata.cloud/pinning/pinFileToIPFS", {
    method: "POST", headers: { Authorization: `Bearer ${process.env.PINATA_JWT.trim()}` }, body: form, signal: AbortSignal.timeout(30000),
  });
  if (!r.ok) throw new Error(`IPFS upload failed (${r.status})`);
  // (Pinata's gateway: ipfs.io and dweb.link now answer with a notice, not the file)
  return `https://gateway.pinata.cloud/ipfs/${(await r.json()).IpfsHash}`;
}

/** A launch's metadata: its image and the token metadata JSON, pinned to IPFS when PINATA_JWT is set
 * (else kept on the service's volume). Returns the URI the token's metadata points at. */
async function storeMetadata(body, base) {
  const text = (v, n) => String(v ?? "").trim().slice(0, n);
  const link = (v) => { const u = text(v, 200); return /^https:\/\/[^\s"<>]+$/.test(u) ? u : ""; };
  const name = text(body.name, 32), symbol = text(body.symbol, 10).replace(/\s/g, "");
  if (!name || !symbol) throw refuse("a name and a symbol are needed");
  const m = /^data:(image\/(?:png|jpeg|webp|gif));base64,([A-Za-z0-9+/=]+)$/.exec(String(body.image || ""));
  if (!m) throw refuse("an image (png, jpeg, webp or gif) is needed");
  const bytes = Buffer.from(m[2], "base64");
  if (bytes.length > 1_000_000) throw refuse("the image is over 1 MB");
  const ext = IMAGES[m[1]];
  const id = randomBytes(8).toString("hex"); // never shared by two launches, so one cannot overwrite another
  const ipfs = !!process.env.PINATA_JWT?.trim();
  const image = ipfs ? await pin(bytes, `${symbol}.${ext}`, m[1]) : `${base}/m/${id}.${ext}`;
  const website = link(body.website), twitter = link(body.twitter), telegram = link(body.telegram);
  const json = {
    name, symbol, description: text(body.description, 500), image,
    ...(website && { external_url: website }), ...(twitter && { twitter }), ...(telegram && { telegram }), ...(website && { website }),
    extensions: Object.fromEntries([["twitter", twitter], ["telegram", telegram], ["website", website]].filter(([, v]) => v)),
    properties: { files: [{ uri: image, type: m[1] }], category: "image" },
    createdOn: "https://amm.leanclient.app",
  };
  if (ipfs) return { uri: await pin(Buffer.from(JSON.stringify(json)), `${symbol}.json`, "application/json"), image };
  writeFileSync(`${DATA}/m/${id}.${ext}`, bytes);
  writeFileSync(`${DATA}/m/${id}.json`, JSON.stringify(json));
  return { uri: `${base}/m/${id}.json`, image };
}

// ------------------------------------------------------------------ the server

function cors(req, res) {
  const o = req.headers.origin;
  if (o && (ORIGINS.includes(o) || /^http:\/\/(localhost|127\.0\.0\.1):\d+$/.test(o))) {
    res.setHeader("Access-Control-Allow-Origin", o);
    res.setHeader("Vary", "Origin");
    res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
    res.setHeader("Access-Control-Allow-Headers", "Content-Type, solana-client");
    res.setHeader("Access-Control-Max-Age", "86400");
  }
}
function send(res, status, body, type = "application/json", cache = "no-store") {
  res.writeHead(status, { "Content-Type": type, "Cache-Control": cache, "X-Content-Type-Options": "nosniff" });
  res.end(typeof body === "string" || Buffer.isBuffer(body) ? body : JSON.stringify(body));
}
/** JSON only: a cross-site page can send text/plain without asking, but not JSON. */
const isJson = (req) => /^application\/json\b/i.test(req.headers["content-type"] || "");
/** A request's body as text, read as bytes; null if it is over `max` bytes (said or sent). */
async function readBody(req, max) {
  if (Number(req.headers["content-length"]) > max) return null;
  const parts = [];
  let size = 0;
  for await (const chunk of req) { size += chunk.length; if (size > max) return null; parts.push(chunk); }
  return Buffer.concat(parts).toString();
}
/** Counts a request among those in progress, in all and from its address, until its answer is done or
 * dropped; false (and nothing counted) when `most` are in progress in all, or `each` from the address. */
const uploads = { all: 0, by: new Map() }, relays = { all: 0, by: new Map() };
function slot(table, ip, res, most, each) {
  if (table.all >= most || (table.by.get(ip) || 0) >= each) return false;
  table.all++;
  table.by.set(ip, (table.by.get(ip) || 0) + 1);
  const socket = res.req.socket, free = () => {
    if (free.done) return;
    free.done = true;
    socket.off("close", free);
    table.all--; const n = table.by.get(ip) - 1; if (n) table.by.set(ip, n); else table.by.delete(ip);
  };
  res.on("close", free);
  // a pipelined answer still waiting for its connection never closes if the connection closes first: it is freed
  // with the connection (as many can wait on one connection as the caps allow, hence no listener limit)
  if (!res.socket) socket.setMaxListeners(0).on("close", free);
  return true;
}

// a request's headers and body must arrive within 30 s (checked every 5 s), and a connection that makes no
// progress for 75 s (an answer nobody reads) is closed
const v2Index = createV2Index({ upstream, prices:mints => tokenInfo(mints, false),
  enabled:process.env.AMM_HISTORY_DISABLED === "1" ? false : undefined });
if (v2Index) {
  void v2Index.refresh();
  setInterval(() => { void v2Index.refresh(); }, 60000).unref();
}

const server = http.createServer({ requestTimeout: 30000, connectionsCheckingInterval: 5000 }, async (req, res) => {
  cors(req, res);
  if (req.method === "OPTIONS") return send(res, 204, "");
  const ip = clientIp(req);
  try {
    // a request target the URL parser refuses (`//[`, `http://[`) is answered, not thrown: a throw here
    // ended the process
    let url;
    try { url = new URL(req.url, "http://x"); } catch { return send(res, 400, { error: "bad request" }); }
    if (url.pathname === "/health") return send(res, 200, { ok: true, program: PROGRAM, upstream: UPSTREAM.includes("helius") ? "helius" : "public", indexedThrough: Math.floor(indexedAt / 1000), transactions: seen.size });
    if (v2Index && url.pathname.startsWith("/v2/") && req.method === "GET") {
      if (tooMany(ip, false)) return send(res, 429, { error:"too many requests" });
      const { status, body } = v2Index.get(url);
      return send(res, status, body, "application/json", status === 200 ? "public, max-age=10" : "no-store");
    }
    if (url.pathname === "/pools" && req.method === "GET") return send(res, 200, await poolsBody(), "application/json", "public, max-age=5");
    if (url.pathname === "/tokens" && req.method === "GET") {
      if (tooMany(ip, false)) return send(res, 429, { error: "too many requests" });
      return send(res, 200, await search(url.searchParams.get("q")), "application/json", "public, max-age=60");
    }
    if (url.pathname === "/token-info" && req.method === "GET") {
      if (tooMany(ip, false)) return send(res, 429, { error: "too many requests" });
      const mints = String(url.searchParams.get("mints") || "").split(",").filter(isKey).slice(0, 100);
      return send(res, 200, await tokenInfo(mints), "application/json", "public, max-age=30");
    }
    if (url.pathname === "/volume" && req.method === "GET") {
      if (tooMany(ip, false)) return send(res, 429, { error: "too many requests" });
      const start = Number(url.searchParams.get("start")), end = Number(url.searchParams.get("end"));
      if (!(start > 0 && end > start)) return send(res, 400, { error: "start and end: unix seconds" });
      // (no indexing pass from here: the minute's timer keeps the index fresh, and a request must not cost a pass)
      if (indexedAt / 1000 < end) return send(res, 503, { error: "not indexed that far yet", indexedThrough: Math.floor(indexedAt / 1000) });
      return send(res, 200, volume(start, end), "application/json", "public, max-age=60");
    }
    if (url.pathname === "/metadata" && req.method === "POST") {
      if (!isJson(req)) return send(res, 415, { error: "Content-Type: application/json" });
      // every attempt counts, and before its body is read: posts sent together see each other, and failing
      // ones cannot be sent without end. At most 2 uploads at once from an address and 32 in all, so that
      // unfinished uploads cannot fill the memory
      const now = Date.now(), times = (posted.get(ip) || []).filter((t) => now - t < 600000);
      if (times.length >= 10) return send(res, 429, { error: "too many launches from here: wait a few minutes" });
      if (!slot(uploads, ip, res, 32, 2)) return send(res, 503, { error: "busy: try again in a moment" });
      posted.delete(ip);
      posted.set(ip, [...times, now]); // (last: so that the table, when full, loses the longest quiet first)
      if (posted.size > 20000) for (const k of posted.keys()) { if (posted.size <= 15000) break; posted.delete(k); }
      const raw = await readBody(req, 1_500_000);
      if (raw == null) return send(res, 413, { error: "too large" });
      let body = null;
      try { body = JSON.parse(raw); } catch {}
      if (!body || typeof body !== "object") return send(res, 400, { error: "JSON, please" });
      try {
        return send(res, 200, await storeMetadata(body, PUBLIC_URL));
      } catch (e) {
        if (e.visitor) return send(res, 400, { error: e.message });
        console.log("metadata:", e.message);
        return send(res, 502, { error: "the metadata could not be stored" });
      }
    }
    const mm = /^\/m\/([0-9a-f]{16})\.(json|png|jpg|webp|gif)$/.exec(url.pathname);
    if (mm && req.method === "GET") {
      if (tooMany(ip, false)) return send(res, 429, { error: "too many requests" });
      const file = `${DATA}/m/${mm[1]}.${mm[2]}`;
      if (!existsSync(file)) return send(res, 404, { error: "not found" });
      res.writeHead(200, { "Content-Type": mm[2] === "json" ? "application/json" : TYPES[mm[2]], "Cache-Control": "public, max-age=31536000, immutable", "Access-Control-Allow-Origin": "*", "X-Content-Type-Options": "nosniff", "Content-Security-Policy": "default-src 'none'; sandbox" });
      return res.end(readFileSync(file));
    }
    if ((url.pathname === "/chart" || url.pathname === "/trades") && req.method === "GET") {
      if (tooMany(ip, false)) return send(res, 429, { error: "too many requests" });
      const pool = String(url.searchParams.get("pool") || "");
      if (!/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(pool)) return send(res, 400, { error: "pool=<address>" });
      await poolsBody();
      const info = pools.byAddr.get(pool);
      if (!info) return send(res, 404, { error: "no such pool" });
      const virtA = BigInt(info.virtA || 0), virtB = BigInt(info.virtB || 0);
      if (url.pathname === "/trades") {
        const limit = Math.max(1, Math.min(200, Math.floor(Number(url.searchParams.get("limit"))) || 50));
        // the newest first, those of the same second in the order found (from the whole of the oldest second taken)
        const all = poolSwaps(pool);
        let from = Math.max(0, all.length - limit);
        while (from > 0 && all[from - 1].t === all[from].t) from--;
        const list = all.slice(from).sort((a, b) => b.t - a.t).slice(0, limit)
          .map((x) => ({ t: x.t, sig: x.sig, user: x.user, side: x.mint === info.mintB ? "buy" : "sell", in: x.amount.toString(), out: x.out?.toString() ?? null,
            price: x.resA != null ? Number(x.resB + virtB) / Number(x.resA + virtA) : null }));
        return send(res, 200, { pool, trades: list, indexedThrough: Math.floor(indexedAt / 1000) }, "application/json", "public, max-age=5");
      }
      const seconds = Math.max(60, Math.min(86400, Number(url.searchParams.get("interval")) || 300));
      const since = Number(url.searchParams.get("since")) || 0;
      // the first price, for a launch: its virtual reserve over the supply it began with
      const first = virtB > 0n ? { time: info.created || null, price: Number(virtB) / (Number(BigInt(info.resB) + virtB) * Number(info.resA) / Number(virtB)) } : null;
      return send(res, 200, { pool, interval: seconds, first, candles: candles(pool, virtA, virtB, seconds, since), indexedThrough: Math.floor(indexedAt / 1000) }, "application/json", "public, max-age=10");
    }
    if (url.pathname === "/rpc" && req.method === "POST") {
      if (!isJson(req)) return send(res, 415, { error: "Content-Type: application/json" });
      res.setTimeout(20000, () => res.destroy());
      const raw = await readBody(req, 20000);
      if (raw == null) return send(res, 413, { error: "too large" });
      // an answer (up to MiBs) is held until it is read: at most 8 at once from an address and 64 in all, each
      // dropped if its reader stalls for 20 s (429: the page's client tries again). Counted once the body is in:
      // a body sent a byte at a time costs nothing to send, and must not hold a place everyone shares
      if (req.socket.destroyed) return;
      if (!slot(relays, ip, res, 64, 8)) return send(res, 429, { jsonrpc: "2.0", id: null, error: { code: -32005, message: "too many requests at once: try again" } });
      let body = null;
      try { body = JSON.parse(raw); } catch {}
      const r = await rpc(req, body, ip);
      return send(res, r.status, r.raw || r.json);
    }
    if (url.pathname === "/") return send(res, 200, "Lean AMM backend: /pools, /volume?start=&end=, /tokens?q=, /token-info?mints=, POST /rpc\n", "text/plain");
    send(res, 404, { error: "not found" });
  } catch (e) {
    // (logged, not shown: the message can be an internal one, or quote an upstream answer; a client that
    // went away is not news, nor a failed pools refresh again, once for each visitor, nor a busy answer)
    if (e?.code !== "ECONNRESET" && e !== pools.error && !e?.visitor) console.log(`${req.method} ${String(req.url).slice(0, 200)}:`, e?.message || e);
    if (res.headersSent) res.destroy();
    else send(res, e?.visitor ? 503 : 502, { error: e?.visitor ? e.message : "upstream error" });
  }
});
server.timeout = 75000;
// One request must never end the process: what still escapes is logged, and the server keeps serving.
// The socket is closed once the 400 is written, not half-closed: a client that does not read it (a request
// that timed out, say) would otherwise keep its /metadata or /rpc slot.
server.on("clientError", (_e, socket) => { if (socket.writable) socket.end("HTTP/1.1 400 Bad Request\r\n\r\n", () => socket.destroy()); else socket.destroy(); });
process.on("unhandledRejection", (e) => console.log("unhandled:", e?.stack || e));
// (the RPC node by its host alone: its URL can hold a key)
server.listen(PORT, () => console.log("Lean AMM backend listening"));
