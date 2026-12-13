// Public, read-only market history. All feeds use fixed upstream queries.
// No caller-supplied address, RPC method, URL, credential or signed payload.
import { V2_PROGRAM, V2_ENABLED, V2_BUILD_SHA256 } from "../src/v2deployment.js";
import { POPULAR, dailyFeed } from "../src/dayPrices.js";

const NETWORK = "https://api.mainnet-beta.solana.com";
const V1_INDEX = "https://lean-amm-api-production.up.railway.app/pools";
const V1_PROGRAM = "AMXwyCL9aEBrbEWdMEi1ro89VCwPhNrQPdeRkGCf9n8E";
const TOKEN = "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA";
const EXTENDED = "TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb";
const DEPLOYED = 480486410;
const ALPHABET = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
const isKey = s => typeof s === "string" && /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(s);
const check = ok => { if (!ok) throw Error("Incomplete market history"); };

function decode(s) {
  check(typeof s === "string" && s.length > 0 && s.length <= 160);
  let n = 0n;
  for (const ch of s) {
    const digit = ALPHABET.indexOf(ch);
    check(digit >= 0);
    n = n * 58n + BigInt(digit);
  }
  const hex = n.toString(16);
  const bytes = n ? Buffer.from(hex.padStart(hex.length + hex.length % 2, "0"), "hex") : Buffer.alloc(0);
  return Buffer.concat([Buffer.alloc(s.match(/^1*/)[0].length), bytes]);
}

// Flatten in execution order. The transfer CPIs must occur directly beneath
// the swap. A transaction-level change alone cannot establish a swap amount.
function instructions(tx, row) {
  check(tx?.slot === row.slot && tx.blockTime === row.blockTime && tx.meta?.err === null &&
    tx.transaction.signatures[0] === row.signature && Array.isArray(tx.meta.innerInstructions));
  const msg = tx.transaction.message, lookup = tx.meta.loadedAddresses;
  const keys = [...msg.accountKeys, ...(lookup?.writable ?? []), ...(lookup?.readonly ?? [])];
  check(keys.length <= 256 && keys.every(isKey) && new Set(keys).size === keys.length);
  const children = new Map(), out = [];
  for (const g of tx.meta.innerInstructions) {
    check(msg.instructions[g.index] && !children.has(g.index));
    children.set(g.index, g.instructions);
  }
  function add(ix, depth) {
    check(keys[ix.programIdIndex] && ix.accounts.every(i => keys[i]));
    out.push({ program:keys[ix.programIdIndex], keys:ix.accounts.map(i => keys[i]),
      accounts:ix.accounts, depth, data:ix.data });
  }
  msg.instructions.forEach((ix, i) => {
    add(ix, 1);
    for (const child of children.get(i) ?? []) add(child, child.stackHeight);
  });
  return out;
}

function transfer(meta, all, root, ix, program, src, mint, dst, authority) {
  check(ix?.depth === root.depth + 1 && (program === TOKEN || program === EXTENDED) &&
    ix.program === program && ix.keys.length === 4 && ix.keys[0] === src && ix.keys[1] === mint &&
    ix.keys[2] === dst && ix.keys[3] === authority);
  const data = decode(ix.data);
  check(data.length === 10 && data[0] === 12);
  const sent = data.readBigUInt64LE(1), decimals = data[9];
  check(sent > 0n);
  if (program === TOKEN) return { sent, received:sent, decimals };
  // Token-2022 transfer fees can change across epochs. Use a net balance
  // delta only if this transfer accounts for all movement in these accounts.
  check(!all.some(x => x !== root && x !== ix && (x.keys.includes(src) || x.keys.includes(dst))));
  function delta(index) {
    const value = list => {
      const rows = list.filter(x => x.accountIndex === index), item = rows[0];
      check(rows.length === 1 && item.mint === mint && item.programId === program &&
        item.uiTokenAmount.decimals === decimals && /^\d{1,20}$/.test(item.uiTokenAmount.amount));
      return BigInt(item.uiTokenAmount.amount);
    };
    return value(meta.postTokenBalances) - value(meta.preTokenBalances);
  }
  const received = delta(ix.accounts[2]);
  check(delta(ix.accounts[0]) === -sent && received > 0n && received <= sent);
  return { sent, received, decimals };
}

export function activity(tx, row) {
  const all = instructions(tx, row), trades = [], opened = [];
  all.forEach((ix, i) => {
    if (ix.program !== V2_PROGRAM) return;
    const [user, pool, auth, mi, mo, vi, vo, ui, uo, pi, po] = ix.keys;
    const data = decode(ix.data);
    if (data[0] === 0) {
      check(data.length === 96 && ix.keys.length === 15);
      opened.push({ pool, time:row.blockTime });
    }
    if (data[0] !== 3) return;
    const next = all[i+3];
    check(data.length === 20 && data[1] <= 1 && !data[18] && !data[19] && ix.keys.length === 11 &&
      new Set(ix.keys.slice(0,9)).size === 9 && ix.depth > 0 &&
      (!next || (next.depth > 0 && next.depth <= ix.depth)));
    const paid = transfer(tx.meta, all, ix, all[i+1], pi, ui, mi, vi, user);
    const got = transfer(tx.meta, all, ix, all[i+2], po, vo, mo, uo, auth);
    check(paid.sent === data.readBigUInt64LE(2) && got.received >= data.readBigUInt64LE(10));
    trades.push({ pool, user, sig:row.signature, t:row.blockTime, side:data[1] ? "buy" : "sell",
      in:String(paid.sent), out:String(got.received), mi, mo, vi, vo, auth,
      decIn:paid.decimals, decOut:got.decimals });
  });
  return { trades, opened };
}

const retryAfter = new Map();
async function json(url, signal, body) {
  check(!(retryAfter.get(body?.method) > Date.now()));
  const r = await fetch(url, {
    signal, redirect:"error", method:body ? "POST" : "GET",
    headers:{ "Accept":"application/json", "Content-Type":"application/json" },
    body:body ? JSON.stringify(body) : undefined,
  });
  if (r.status === 429 && body) {
    const seconds = Math.min(120, Math.max(10, Number(r.headers.get("retry-after")) || 10));
    retryAfter.set(body.method, Date.now() + seconds * 1000);
  }
  check(r.ok);
  const chunks = [];
  let size = 0;
  for await (const chunk of r.body) {
    size += chunk.length;
    check(size <= 2 * 1024 * 1024);
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks).toString("utf8"));
}

async function rpc(method, params, signal) {
  const j = await json(NETWORK, signal, { jsonrpc:"2.0", id:1, method, params });
  check(j?.id === 1 && j.result != null && !j.error);
  return j.result;
}

async function signatures(address, limit, signal) {
  const rows = await rpc("getSignaturesForAddress", [address, { commitment:"finalized", limit }], signal);
  check(Array.isArray(rows) && rows.length <= limit);
  const seen = new Set();
  let previous = Infinity;
  for (const { slot, blockTime, err, signature } of rows) {
    check(Number.isSafeInteger(slot) && slot > 0 && slot <= previous &&
      Number.isSafeInteger(blockTime) && blockTime > 0 && err !== undefined &&
      decode(signature).length === 64 && !seen.has(signature));
    seen.add(signature);
    previous = slot;
  }
  return rows;
}

const transaction = (row, signal) => rpc("getTransaction", [row.signature,
  { encoding:"json", maxSupportedTransactionVersion:1, commitment:"finalized" }], signal);

async function eachLimit(rows, count, run) {
  const queue = rows.values();
  await Promise.all(Array.from({ length:count }, async () => {
    for (const row of queue) await run(row);
  }));
}

// The v1 index supplies launch dates. For other v1 pools only use an
// observed OpenPool, never the first trade or a truncated signature list.
const dates = new Map();
async function ages(signal) {
  const j = await json(V1_INDEX, signal);
  check(j.program === V1_PROGRAM && Array.isArray(j.pools));
  const missing = j.pools.filter(p => !p.created && isKey(p.address)).slice(0, 8);
  let budget = 2;
  await eachLimit(missing.filter(p => !dates.has(p.address)), 2, async p => {
    try {
      if (!budget) return;
      const list = await signatures(p.address, 1000, signal);
      const oldest = list.reverse().find(x => x.err === null);
      if (!oldest || list.length === 1000 || !budget) return;
      budget--;
      const ix = instructions(await transaction(oldest, signal), oldest);
      if (ix.some(x => x.program === V1_PROGRAM && x.keys[0] === p.address &&
          x.keys[2] === p.mintA && x.keys[3] === p.mintB && decode(x.data)[0] === 0)) {
        dates.set(p.address, oldest.blockTime);
      }
    } catch { /* Unknown date. */ }
  });
  return { opened:missing.filter(p => dates.has(p.address)).map(p => ({ pool:p.address, time:dates.get(p.address) })) };
}

// A single bounded window for the whole program. Keep decoded rows between
// warm invocations. New calls cannot select arbitrary transaction signatures.
let transactions = new Map();
// This endpoint is fixed. Never forward visitor-supplied parameters to the index.
async function indexed(signal) {
  check(V2_ENABLED);
  const url = new URL("/v2/activity", V1_INDEX).href;
  const x = await json(url, AbortSignal.any([signal, AbortSignal.timeout(1800)]));
  const age = Date.now()-x?.updated;
  check(x?.version===2 && x.program===V2_PROGRAM && x.sha256===V2_BUILD_SHA256 &&
    x.deployedSlot===DEPLOYED && Number.isSafeInteger(x.verifiedSlot) && x.verifiedSlot>DEPLOYED &&
    age>=-30000 && age<=180000 && Number.isSafeInteger(x.through) &&
    x.through*1000>=Date.now()-300000 && x.through*1000<=Date.now()+30000 &&
    Number.isSafeInteger(x.from) && x.from>=0 && x.from<=x.through &&
    Number.isSafeInteger(x.gaps) && x.gaps>=0 && (!x.gaps || x.from>0) &&
    Array.isArray(x.opened) && x.opened.length<=1024 && Array.isArray(x.trades) && x.trades.length<=1024);
  const time = n=>Number.isSafeInteger(n) && n>0 && n<=x.through;
  const value = n=>typeof n==="string" && /^[1-9][0-9]{0,19}$/.test(n) && BigInt(n)<(1n<<64n);
  const decimals = n=>Number.isInteger(n) && n>=0 && n<=255;
  const opened = x.opened.map(({pool,time:t})=>{
    check(isKey(pool) && time(t));
    return {pool,time:t};
  });
  let prev=x.through;
  const trades = x.trades.map(({pool,user,mi,mo,vi,vo,auth,t,decIn,decOut,sig,side,in:a,out:b})=>{
    check([pool,user,mi,mo,vi,vo,auth].every(isKey) && mi!==mo && vi!==vo &&
      time(t) && t<=prev && value(a) && value(b) && decimals(decIn) && decimals(decOut) &&
      (side==="sell" || side==="buy") && typeof sig==="string" && /^[1-9A-HJ-NP-Za-km-z]{64,88}$/.test(sig));
    prev=t;
    return {pool,user,mi,mo,vi,vo,auth,t,decIn,decOut,sig,side,in:a,out:b};
  });
  return {through:x.through,from:x.from,gaps:x.gaps,opened,trades,source:"index",verifiedSlot:x.verifiedSlot};
}

async function recent(signal) {
  try { return await indexed(signal); }
  catch { /* Keep the bounded finalized RPC fallback during index maintenance. */ }
  check(V2_ENABLED);
  const through = Math.floor(Date.now() / 1000);
  const rows = await signatures(V2_PROGRAM, 128, signal);
  check(rows.length > 0);
  const finalized = rows.filter(row => row.slot > DEPLOYED && row.err === null);
  const cold = finalized.filter(x => !transactions.has(x.signature));
  // Include the oldest records for new pools when deployment is in view.
  const missing = cold.length > 8 && rows.at(-1).slot <= DEPLOYED ?
    [...cold.slice(0, 6), ...cold.slice(-2)] : cold.slice(0, 8);
  await eachLimit(missing, 2, async row => {
    try {
      const item = activity(await transaction(row, signal), row);
      transactions.set(row.signature, item);
    } catch { /* Explicit gap in coverage below. */ }
  });
  const kept = new Map(), opened = [], trades = [];
  // RPC returns newest first, while swaps within a transaction are oldest first.
  let from = rows.at(-1).slot <= DEPLOYED ? 0 : rows.at(-1).blockTime + 1;
  let gaps = 0;
  for (const row of finalized.reverse()) {
    const item = transactions.get(row.signature);
    if (!item) {
      gaps++;
      from = Math.max(from, row.blockTime + 1);
      continue;
    }
    kept.set(row.signature, item);
    opened.push(...item.opened);
    trades.push(...item.trades);
  }
  transactions = kept;
  check(!gaps || kept.size);
  return { through, from, gaps, opened, trades:trades.reverse() };
}

async function prices(signal) {
  const url="https://lite-api.jup.ag/price/v3?ids="+POPULAR.join(",");
  return dailyFeed(await json(url,signal));
}

// Coalesce misses in a warm region, including during an upstream outage.
// At most 8 new v2 and 2 v1 transaction reads in any cold refresh.
const feeds = new Map([
  ["v2", { read:recent, seconds:20 }],
  ["ages", { read:ages, seconds:600 }],
  ["prices", { read:prices, seconds:60 }],
]);

export default async function handler(req, res) {
  res.setHeader("Cache-Control", "no-store");
  res.setHeader("X-Content-Type-Options", "nosniff");
  if (req.method !== "GET") {
    res.setHeader("Allow", "GET");
    return res.status(405).json({ error:"GET required" });
  }
  const feed = feeds.get(req.query?.feed);
  if (!feed || Object.keys(req.query).length !== 1) return res.status(400).json({ error:"Unknown feed" });
  // Public, fixed mint prices only. The launch pages use this read across hosts.
  if (req.query.feed === "prices") res.setHeader("Access-Control-Allow-Origin", "*");
  try {
    if (!feed.pending || feed.until <= Date.now()) {
      feed.until = Date.now() + feed.seconds * 1000;
      feed.pending = feed.read(AbortSignal.timeout(7000)).catch(() => {
        feed.until = Date.now() + 20000;
        throw Error("Unavailable");
      });
    }
    const body = await feed.pending;
    res.setHeader("Cache-Control", "public, max-age=5, s-maxage=" + feed.seconds + ", stale-while-revalidate=30");
    return res.status(200).json(body);
  } catch {
    return res.status(503).json({ error:"History temporarily unavailable" });
  }
}
