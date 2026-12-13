// The page's way to the chain: the page asks here, and this asks the RPC node named by HELIUS_RPC_URL
// (`vercel env add HELIUS_RPC_URL production`; any mainnet RPC URL will do), whose key so never reaches
// the browser; without one, mainnet's public RPC, which refuses browsers but not servers. Only what the
// page needs is passed on: listing this program's pools, reading accounts (and a wallet's token
// accounts, for its token list), sending a transaction that calls this program and following it, at a
// rate one person at the page needs. It is not an open RPC proxy.
const UPSTREAM = process.env.HELIUS_RPC_URL || process.env.MAINNET_RPC_URL || process.env.RPC_URL || "https://api.mainnet-beta.solana.com";
import { createHash, verify as verifySignature } from "node:crypto";
import {PublicKey} from "@solana/web3.js";
import {receiptPacket,receiptScan,receiptSimulation} from "../src/presaleWire.js";
import { jupiterPacket } from "../src/routeRelay.js";
import { V2_ENABLED, V2_PROGRAM, v2AccountScan, v2PageCall, v2Frame, v2LaunchPacket, v2AtomicLaunch, v2LaunchV1, v2HookPacket, v2Simulation } from "../src/v2deployment.js";
export { readV2ForTools };
// The v1 index and launch curves must never interpret a v2 account as v1.
const V1_PROGRAM = "AMXwyCL9aEBrbEWdMEi1ro89VCwPhNrQPdeRkGCf9n8E";
const PROGRAM = process.env.LEAN_AMM_PROGRAM && process.env.LEAN_AMM_PROGRAM !== V2_PROGRAM
  ? process.env.LEAN_AMM_PROGRAM : V1_PROGRAM;
const ALLOWED = new Set([
  ...(V2_ENABLED ? ["getGenesisHash","simulateTransaction"] : []),
  "getProgramAccounts", "getMultipleAccounts", "getAccountInfo", "getBalance", "getLatestBlockhash",
  "getMinimumBalanceForRentExemption", "getBlockHeight", "getSignatureStatuses", "sendTransaction",
  "getTokenLargestAccounts", "getTokenAccountBalance", "getSlot", "getTokenAccountsByOwner", "getEpochInfo",
]);
const B58 = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
// lSOL's stake pool: a stake-pool program call is passed on when the transaction names this pool
const STAKE_POOL_PROGRAM = "SPoo1Ku8WFXoNDMHPsrGSTSG1Y47rzgn41SLUNakuHy";
const LSOL_POOL = process.env.LSOL_POOL || "FCYwiSDonugcEKUpMvAAuMiGhDErxG2kkLPMCkSFAYAM";
const key58 = (k) => Buffer.from([...k].reduce((n, c) => n * 58n + BigInt(B58.indexOf(c)), 0n).toString(16).padStart(64, "0"), "hex");
const STAKE_POOL_KEY = key58(STAKE_POOL_PROGRAM), LSOL_POOL_KEY = key58(LSOL_POOL);
const PROGRAM_KEY = key58(PROGRAM), V2_KEY = key58(V2_PROGRAM);

// the stake program: lSOL's full-value unstake leaves the user a stake account, deactivated, which they claim
const STAKE_KEY = key58("Stake11111111111111111111111111111111111111");

/** A getProgramAccounts of the stake program for one withdrawer's accounts (the page's unstakes list). */
const walletStakes = (params) => params[0] === "Stake11111111111111111111111111111111111111"
  && Array.isArray(params[1]?.filters) && params[1].filters.some((f) => f?.memcmp?.offset === 44 && typeof f.memcmp.bytes === "string" && f.memcmp.bytes.length >= 32);

/** Is this transaction (base64, legacy or v0) one the page builds? Every instruction's program must be one
 * the page calls (or a wallet's memo or Lighthouse check), and one of them this program, lSOL's stake
 * pool with the pool named, or the stake program (claiming an unstake). A program called is always among a message's own keys, never a lookup table's. */
const PAGE_PROGRAMS = [
  "11111111111111111111111111111111", "ComputeBudget111111111111111111111111111111", "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA", "TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb",
  "ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL", "metaqbxxUerdq28cj1RbAWkYQm3ybzjb6a8bt518x1s",
  "MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr", "Memo1UhkJRfHyvLMcVucJwxXeuD728EqVDDwQDxFMNo",
  "L2TExMFKdjpN9kozasaurPirfHy9P8sbXoAN1qA3S95",
].map(key58);
const SPL_LAUNCH_TOKEN = key58("TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA");
function pageTransaction(base64) {
  if (typeof base64 !== "string" || base64.length > (V2_ENABLED ? 5464 : 1700)) return false;
  const b = Buffer.from(base64, "base64");
  if (V2_ENABLED && b[0]===129) return b.toString("base64")===base64 && v2LaunchV1(b,createHash,verifySignature);
  if (base64.length>1700) return false;
  if (V2_ENABLED && b[0]===2 && b.toString("base64")===base64 && v2LaunchPacket(b,createHash)) return true;
  let o = 0;
  const len = () => { let n = 0, s = 0, x; do { x = b[o++]; n |= (x & 0x7f) << s; s += 7; } while (x & 0x80 && s < 21); return n; };
  const skip = (size) => { const n = len(); o += size * n; return n; }; // (not o += …: that reads o before len moves it)
  const signatures = skip(64);
  if (b[o] & 0x80) o++; // a versioned message's prefix
  o += 3;
  const keys = len(), at = o;
  o += 32 * keys + 32; // the keys, the blockhash
  if (o > b.length) return false;
  const key = (j) => b.subarray(at + 32 * j, at + 32 * j + 32);
  const named = (target) => { for (let j = 0; j < keys; j++) if (key(j).equals(target)) return true; return false; };
  let ours = false;
  let hasV2 = false, mints = false;
  const n = len();
  for (let i = 0; i < n; i++) {
    if (o >= b.length) return false;
    const k = b[o++];
    if (k >= keys) return false;
    const p = key(k), na = skip(1), from = o - na, size = len(), end = o + size;
    if (V2_ENABLED && p.equals(SPL_LAUNCH_TOKEN) && [6,7,14].includes(b[o])) mints=true;
    if (p.equals(V2_KEY)) {
      if (size===20 && b[o]===3 && (b[o+18] || b[o+19])) {
        return V2_ENABLED && b.toString("base64")===base64 && v2HookPacket(b,createHash);
      }
      if (end > b.length || !v2PageCall(b.subarray(o,end),b.subarray(from,from+na),keys,signatures)) return false;
      hasV2 = ours = true;
    }
    else if (p.equals(PROGRAM_KEY) || (p.equals(STAKE_POOL_KEY) && named(LSOL_POOL_KEY)) || p.equals(STAKE_KEY)) ours = true;
    else if (!PAGE_PROGRAMS.some((q) => q.equals(p))) return false;
    o = end;
  }
  if (hasV2 && mints) return b.toString("base64")===base64 && v2AtomicLaunch(b,createHash);
  return ours && o <= b.length && (!hasV2 || v2Frame(b,signatures,keys,o));
}

/** Requests in the last minute, by address: at most 240, of which 10 transactions. (Each instance of
 * this function counts its own; a rate rule in Vercel's firewall counts them all.) */
const recent = new Map();
function tooMany(ip, sending) {
  const now = Date.now();
  let r = recent.get(ip);
  if (!r || now - r.since > 60000) {
    if (r) recent.delete(ip);
    if (recent.size >= 10000) for (const [k, v] of recent) { if (recent.size < 7500 && now - v.since <= 60000) break; recent.delete(k); }
    r = { since: now, all: 0, sent: 0 };
    recent.set(ip, r);
  }
  r.all++;
  if (sending) r.sent++;
  return r.all > 240 || r.sent > 10;
}

function refuse(res, id, message) {
  res.status(200).json({ jsonrpc: "2.0", id: id ?? null, error: { code: -32601, message } });
}


function clientIp(req) {
  // Vercel's edge sets x-real-ip to the client's address; an IPv6 address counts by its /64
  let ip = String(req.headers["x-real-ip"] || req.socket?.remoteAddress || "");
  if (ip.includes(":")) ip = ip.split(":").slice(0, 4).join(":") + "::/64";
  return ip;
}

// Both the page and v2 tools use the same server-side node and response limits.
// Keep upstream failures local, including errors that embed the request URL.
async function readUpstream(id, method, params) {
  const upstream = await fetch(UPSTREAM, {
    method: "POST", redirect: "error",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id, method, params }),
    signal: AbortSignal.timeout(15000),
  });
  if (upstream.status < 200 || upstream.status >= 300) throw Error("RPC unavailable");
  const parts = [];
  let size = 0;
  for await (const chunk of upstream.body) {
    size += chunk.length;
    if (size > 4 << 20) throw Error("RPC response too large");
    parts.push(chunk);
  }
  const payload = Buffer.concat(parts);
  const envelope = JSON.parse(payload.toString("utf8"));
  if (!envelope || typeof envelope !== "object" || Array.isArray(envelope) ||
      envelope.error || !Object.hasOwn(envelope, "result")) return null;
  return { envelope, payload };
}

// MCP gets only finalized wallet reads for a canonical public address. The
// page relay's separate method policy stays unchanged.
function portfolioRead(method, params) {
  if (method !== "getBalance" && method !== "getTokenAccountsByOwner") return false;
  const [owner, filter, config] = params;
  if (typeof owner !== "string" || !/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(owner)) return false;
  try { if (new PublicKey(owner).toBase58() !== owner) return false; }
  catch { return false; }
  const exact = (o, keys) => o && typeof o === "object" && !Array.isArray(o) &&
    Object.keys(o).length === keys.length && keys.every(k => Object.hasOwn(o, k));
  if (method === "getBalance") return params.length === 2 &&
    exact(filter, ["commitment"]) && filter.commitment === "finalized";
  return params.length === 3 && exact(filter, ["programId"]) &&
    ["TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA", "TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb"].includes(filter.programId) &&
    exact(config, ["encoding", "commitment"]) && config.encoding === "jsonParsed" && config.commitment === "finalized";
}

// The legacy index relay lacks the network and program reads needed for v2.
// This server-only entry point accepts constrained reads and no writes.
async function readV2ForTools(req, method, params) {
  if (!V2_ENABLED || !Array.isArray(params)) throw Error("Read unavailable");
  const [keys, config] = params;
  const allowed = (method === "getGenesisHash" && !params.length) ||
    portfolioRead(method, params) ||
    (method === "getProgramAccounts" && v2AccountScan(params)) ||
    (method === "getMultipleAccounts" && params.length === 2 &&
      Array.isArray(keys) && keys.length > 0 && keys.length <= 96 &&
      keys.every(k => typeof k === "string" && /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(k)) &&
      config?.encoding === "base64" && ["confirmed", "finalized"].includes(config.commitment) &&
      Object.keys(config).every(k => ["encoding", "commitment", "minContextSlot"].includes(k)) &&
      (config.minContextSlot === undefined || (Number.isSafeInteger(config.minContextSlot) && config.minContextSlot >= 0))) ||
    (method === "getMinimumBalanceForRentExemption" && params.length === 2 && keys === 165 &&
      config?.commitment === "confirmed" && Object.keys(config).length === 1);
  if (!allowed || tooMany(clientIp(req), false)) throw Error("Read unavailable");
  try {
    const { envelope } = await readUpstream(1, method, params);
    if (envelope.jsonrpc === "2.0" && envelope.id === 1) return envelope.result;
  } catch { /* Drop upstream errors and request details. */ }
  throw Error("Read unavailable");
}

// This branch is separate from PAGE_PROGRAMS. A Jupiter instruction
// cannot be mixed into an otherwise allowed AMM or staking transaction.
async function routedSwap(params, simulation) {
  if (!V2_ENABLED || typeof params?.[0] !== "string" || params[0].length > 1644) return false;
  const bytes = Buffer.from(params[0],"base64");
  if (bytes[0] !== 1 || bytes[65] !== 128 ||
      !bytes.includes(key58("JUP6LkbZbjS1jKKwapdHNy74zcZ3tLUZoi5QNyVTaV4"))) return false;
  return jupiterPacket(params, simulation, async keys => {
    const result = await readUpstream(1, "getMultipleAccounts", [keys,{encoding:"base64",commitment:"confirmed"}]);
    return result.envelope.result.value;
  });
}

export default async function handler(req, res) {
  res.setHeader("Cache-Control", "no-store");
  if (req.method !== "POST") return res.status(405).send("POST JSON-RPC here\n");
  // JSON only: a cross-site page can send text/plain without asking, but not JSON
  if (!/^application\/json\b/i.test(req.headers["content-type"] || "")) return res.status(415).send("Content-Type: application/json\n");
  const body = req.body;
  if (!body || Array.isArray(body) || typeof body.method !== "string") return refuse(res, null, "one JSON-RPC request at a time");
  const { method, params = [], id } = body;
  if (!Array.isArray(params)) return refuse(res, id, "expected an array of parameters");
  if (method === "getTokenLargestAccounts") {
    const [mint,opts] = params;
    let ok = false;
    try {
      ok = params.length===2 && typeof mint==="string" && mint.length<=44 &&
        new PublicKey(mint).toBase58()===mint && opts?.commitment==="finalized" && Object.keys(opts).length===1;
    } catch {}
    if (!ok) return refuse(res, id, "Expected one mint and finalized commitment");
  }
  if (method === "getGenesisHash" && params.length !== 0) return refuse(res, id, "Genesis check takes no parameters");
  if (!ALLOWED.has(method)) return refuse(res, id, `${method} is not passed on here`);
  const ip = clientIp(req);
  if (tooMany(ip, method === "sendTransaction" || method === "simulateTransaction")) return res.status(429).json({ jsonrpc: "2.0", id, error: { code: -32005, message: "too many requests: wait a minute" } });
  if (method === "simulateTransaction" && !v2Simulation(params,createHash) && !receiptSimulation(params) && !await routedSwap(params,true)) {
    return refuse(res, id, "only approved launch, receipt and swap packets can be simulated");
  }
  if (method === "sendTransaction") {
    if (!(params[1]?.encoding === "base64" && (pageTransaction(params[0]) || receiptPacket(params[0]) || await routedSwap(params,false))))
      return refuse(res, id, "only the page's own transactions are sent from here");
    params[1] = { encoding: "base64", skipPreflight: false, preflightCommitment: "confirmed", maxRetries: Math.min(5, Number(params[1].maxRetries) || 0) };
  }
  if (method === "getProgramAccounts" &&
      (params[0] === V2_PROGRAM ? !v2AccountScan(params) : params[0] !== PROGRAM && !walletStakes(params) && !receiptScan(params))) return refuse(res, id, "only pool accounts or wallet-filtered stake and presale accounts can be listed");
  if (method === "getMultipleAccounts" && !(Array.isArray(params[0]) && params[0].length <= 100)) return refuse(res, id, "at most 100 accounts at a time");
  if (method === "getSignatureStatuses" && !(Array.isArray(params[0]) && params[0].length <= 50)) return refuse(res, id, "at most 50 signatures at a time");
  try {
    const reply = await readUpstream(id, method, params);
    if (!reply) {
      return res.status(200).json({jsonrpc:"2.0",id,error:{code:-32000,message:"The RPC request failed. Refresh and try again."}});
    }
    res.status(200).setHeader("Content-Type", "application/json");
    res.send(reply.payload);
  } catch {
    res.status(502).json({ jsonrpc: "2.0", id, error: { code: -32000, message: "the RPC node did not answer" } });
  }
}
