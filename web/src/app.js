// The market page: pools from Lean AMM's backend (or the chain), quotes with the program's own formulas
// (amm.js and v2.js). Every transaction goes to the connected wallet for approval.
import * as next from "./v2bridge.js";
import { setupV2 } from "./v2page.js";
import { supportsV1,launchpad } from "./v2launchpad.js";
import { verifyV1 } from "./v2wire.js";


import { Buffer } from "buffer";
import { Connection, PublicKey } from "@solana/web3.js";
import { getWallets } from "@wallet-standard/app";
import * as amm from "./amm.js";
import * as tokens from "./tokens.js";
import * as sp from "./stakepool.js";
import { parseUnits, plain, viaPools, routeRate, refreshTrade, freshPool } from "./trade.js";
import { createChart, CrosshairMode } from "lightweight-charts";
import { pickToken, setUpPicker, icon, guardIcons } from "./picker.js";

globalThis.Buffer = globalThis.Buffer || Buffer;
const cfg = window.LEAN_AMM || {};
const $ = (id) => document.getElementById(id);
const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const store = { get: (k, d) => { try { return localStorage.getItem(k) ?? d; } catch { return d; } }, set: (k, v) => { try { localStorage.setItem(k, v); } catch {} } };

// ------------------------------------------------------------------ settings and connection

const API = (cfg.api || "").replace(/\/$/, "");
tokens.setBackend(API);
const absolute = (u) => (u.startsWith("/") ? location.origin + u : u);
const settings = {
  rpc: store.get("amm.rpc2", ""),
  slip: Number(store.get("amm.slip", 50)), // hundredths of a percent
  prio: Number(store.get("amm.prio", 20000)),
};
const rpcUrl = () => settings.rpc || (next.live ? absolute(cfg.rpc || "/api/rpc") :
  API ? API + "/rpc" : absolute(cfg.rpc || "/api/rpc"));
if (!Number.isSafeInteger(settings.slip) || settings.slip < 1 || settings.slip > 5000) settings.slip = 50;
if (!Number.isSafeInteger(settings.prio) || settings.prio < 0) settings.prio = 20000;
const validReader = s => {
  try {
    const u = new URL(s);
    return !u.username && !u.password && (u.protocol === "https:" || (u.protocol === "http:" && ["127.0.0.1","localhost"].includes(u.hostname)));
  } catch { return false; }
};
if (settings.rpc && !validReader(settings.rpc)) settings.rpc = "";
let connection = new Connection(rpcUrl(), "confirmed");
const program = new PublicKey(cfg.program);
const chain = "solana:mainnet";
const solscan = (kind, id) => `https://solscan.io/${kind}/${id}`;
const SOL = amm.WSOL.toBase58();
const key = (m) => (typeof m === "string" ? m : m.toBase58());
const sym = (m) => tokens.label(m);

// ------------------------------------------------------------------ amounts

function fmt(units, decimals, digits = 6) {
  if (units == null || decimals == null) return "–";
  const u = units < 0n ? -units : units;
  const base = 10n ** BigInt(decimals);
  const whole = u / base;
  const d = whole >= 1000n ? Math.min(digits, 2) : digits;
  const frac = (u % base).toString().padStart(decimals, "0").slice(0, Math.min(decimals, d)).replace(/0+$/, "");
  return (units < 0n ? "-" : "") + whole.toLocaleString("en-US") + (frac ? "." + frac : "");
}
const ratio = (a, decA, b, decB) => Number(a) / 10 ** decA / (Number(b) / 10 ** decB);
const num = (x) => (!isFinite(x) || x === 0 ? "–" : x.toLocaleString("en-US", x >= 1000 ? { maximumFractionDigits:2 }
  : { maximumSignificantDigits:x >= 1 ? 6 : 4, useGrouping:false }));
const dollars = (v) => v >= 1e6 ? "$" + (v / 1e6).toFixed(2) + "M" : v >= 1e3 ? "$" + (v / 1e3).toFixed(1) + "K" : "$" + v.toLocaleString("en-US", { maximumFractionDigits: v < 1 ? 4 : 2 });
const usdOf = (units, decimals, mint) => { const p = tokens.info(mint).usd; return p && units != null && decimals != null ? (Number(units) / 10 ** decimals) * p : null; };
const usdText = (units, decimals, mint) => { const v = usdOf(units, decimals, mint); return v == null ? "" : "≈ " + dollars(v); };

function tokenButton(el, mint, prompt = "Select token") {
  if (el.id === "swapInBtn" || el.id === "swapOutBtn") {
    const action = el.id === "swapInBtn" ? "Choose token to pay" : "Choose token to receive";
    el.setAttribute("aria-label", mint ? action + ", " + sym(mint) : action);
  }
  const caret = `<svg class="caret" viewBox="0 0 5 3" aria-hidden="true"><path fill="currentColor" d="M0 0h5v1H4v1H3v1H2V2H1V1H0z"/></svg>`;
  if (!mint) { el.classList.add("empty"); el.innerHTML = `${esc(prompt)} ${caret}`; return; }
  el.classList.remove("empty");
  el.innerHTML = icon(tokens.info(mint)) + `<span>${esc(sym(mint))}</span>${caret}`;
  guardIcons(el);
}

// ------------------------------------------------------------------ the wallet

let wallet = null, account = null, user = null, activeTx = false;
let detachWallet, balanceRequest = 0, openRequest = 0, poolRequest = 0, readError = false, stakeError = false;
const wallets = getWallets();
const usable = () => wallets.get().filter((w) => w.chains?.some((c) => c.startsWith("solana:")) && w.features["standard:connect"] && w.features["solana:signTransaction"]);

function showWallets() {
  const list = $("walletList"); list.innerHTML = "";
  const ws = usable();
  $("noWallet").hidden = ws.length > 0;
  for (const w of ws) {
    const b = document.createElement("button");
    b.className = "w"; b.type = "button";
    b.innerHTML = `<img alt="" src="${esc(w.icon)}"><span></span>`;
    b.querySelector("span").textContent = w.name;
    b.onclick = async () => {
      try {
        const r = await w.features["standard:connect"].connect();
        const acc = (r.accounts || w.accounts)[0];
        if (!acc) throw new Error("the wallet gave no account");
        wallet = w; account = acc; user = new PublicKey(acc.address);
        store.set("amm.wallet", w.name);
        $("walletDialog").close();
        onWallet();
      } catch (e) { toast("Couldn't connect", e.message || String(e), "bad"); }
    };
    list.append(b);
  }
}
wallets.on("register", showWallets);
const askWallet = () => { showWallets(); $("walletDialog").showModal(); };

function onWallet() {
  detachWallet?.();
  next.forgetWallet();
  detachWallet = wallet?.features["standard:events"]?.on("change", (event) => {
    if (!event.accounts || event.accounts.some(a => a.address === account?.address)) return;
    wallet = account = user = null;
    store.set("amm.wallet", "");
    onWallet();
    toast("Wallet account changed", "Reconnect to load the new account.", "bad");
  });
  const c = $("connect");
  c.classList.toggle("on", !!user);
  c.innerHTML = user ? `<span class="dot"></span>${tokens.short(user)}` : "Connect wallet";
  c.title = user ? "Disconnect" : "";
  held = null;
  balances = { sol:0n, tokens:new Map() };
  unstakes = [];
  reviewed = null;
  $("reviewDialog").close();
  render();
  Promise.allSettled([refreshBalances(),loadUnstakes(),next.sync(connection,user).then(refreshBalances)]).then(render);
}

async function walletSign(tx, check, onRejected) {
  const versionOne=tx instanceof Uint8Array;
  if (versionOne && !supportsV1(wallet)) throw Error("Use a wallet with Solana v1 transaction support.");
  const bytes = versionOne ? tx.slice() : tx.serialize({ requireAllSignatures: false, verifySignatures: false });
  let out;
  try {
    [out] = await wallet.features["solana:signTransaction"].signTransaction({ transaction: bytes, account, chain });
  } catch(e) {
    if (/reject|denied|cancel/i.test(String(e?.message || e))) onRejected?.();
    throw e;
  }
  check();
  const signed=versionOne ? await verifyV1(tx,out.signedTransaction) : out.signedTransaction;
  check();
  return connection.sendRawTransaction(signed, { maxRetries: 5, skipPreflight: false, preflightCommitment:"confirmed" });
}
let held = null;
const heldTokens = async () => {
  const payer = user, reader = connection;
  if (!payer) return null;
  const list = held ?? await tokens.walletTokens(reader, payer);
  if (payer !== user || reader !== connection) return null;
  return held = list;
};

// ------------------------------------------------------------------ state

let pools = [];
let balances = { sol: 0n, tokens: new Map() };
const sel = { from: SOL, to: null, inverted: false, manage: null, tab: "dep", mine: false };
const open = { a: SOL, b: null, fee: 0, infoA: null, infoB: null, opened: null };
let loadedOnce = false;

const asPool = (p) => ({
  ...p, address: new PublicKey(p.address), mintA: new PublicKey(p.mintA), mintB: new PublicKey(p.mintB),
  vaultA: new PublicKey(p.vaultA), vaultB: new PublicKey(p.vaultB), lpMint: new PublicKey(p.lpMint), auth: new PublicKey(p.auth),
  progA: new PublicKey(p.progA), progB: new PublicKey(p.progB), resA: BigInt(p.resA), resB: BigInt(p.resB), shares: BigInt(p.shares),
  virtA: BigInt(p.virtA ?? 0), virtB: BigInt(p.virtB ?? 0),
});
const tvlOf = (p) => [[p.mintA, p.resA, p.decA], [p.mintB, p.resB, p.decB]]
  .reduce((v, [m, r, d]) => { const t = tokens.info(m); return v + (t.verified && t.usd ? (Number(r) / 10 ** d) * t.usd : 0); }, 0);
const verified = (p) => tokens.info(p.mintA).verified && tokens.info(p.mintB).verified;

/** Is the pool's recorded authority the address derived from "auth", the pool and its bump? Only then does
 * the program alone control its vaults (a pool opened otherwise, before the check on chain, is not shown). */
function ownAuthority(p) {
  try { return PublicKey.createProgramAddressSync([Buffer.from("auth"), p.address.toBuffer(), Buffer.from([p.bump])], program).equals(p.auth); } catch { return false; }
}

async function loadPools() {
  const request = ++poolRequest;
  const reading=next.sync(connection,user);
  let result;
  try {
    if (API && !settings.rpc) {
      const r = await fetch(API + "/pools", { signal: AbortSignal.timeout(15000) });
      if (!r.ok) throw new Error(`backend ${r.status}`);
      const d = await r.json();
      for (const t of Object.values(d.tokens || {})) tokens.remember(t);
      result = d.pools.map(asPool);
    } else {
      const found = await amm.fetchPools(connection, program);
      const mints = found.flatMap((p) => [p.mintA, p.mintB]);
      const infos = [];
      for (let i = 0; i < mints.length; i += 100) infos.push(...(await connection.getMultipleAccountsInfo(mints.slice(i, i + 100))));
      await tokens.lookup(mints);
      result = found.map((p, k) => ({ ...p, progA: infos[2 * k]?.owner || amm.TOKEN, progB: infos[2 * k + 1]?.owner || amm.TOKEN }));
    }
    if (request !== poolRequest) return;
    pools = result.filter(p => ownAuthority(p) && p.fee >= 0 && p.fee <= 1000);
    readError = false;
    pools.sort((x, y) => tvlOf(y) - tvlOf(x));
    if (!loadedOnce) {
      loadedOnce = true;
      const first = pools.find(verified);
      if (!sel.to && first) { sel.from = key(first.mintA) === SOL ? SOL : key(first.mintB) === SOL ? SOL : key(first.mintA); sel.to = key(sel.from === key(first.mintA) ? first.mintB : first.mintA); }
    }
  } catch (e) {
    if (request !== poolRequest) return;
    readError = true;
  }
  await reading;
  if (request !== poolRequest) return;
  render();
  await loadStakePool().catch(() => {
    if (request === poolRequest) { stakePool = null; reserveFree = 0n; stakeError = true; }
  });
  if (request !== poolRequest) return;
  await refreshBalances().catch(() => {});
  if (request !== poolRequest) return;
  render();
  if (!$("view-token").hidden && tk.mint) { renderTokenHead(); refreshToken(); }
}

/** lSOL's stake pool, and what its reserve can pay out now (less the reserve's own rent). */
async function loadStakePool() {
  if (!cfg.lsol?.pool) return;
  const address = new PublicKey(cfg.lsol.pool);
  const reader = connection;
  const acc = await reader.getAccountInfo(address);
  if (!acc?.owner.equals(sp.STAKE_POOL_PROGRAM)) throw Error("Staking is unavailable.");
  const current = sp.parseStakePool(address, acc.data);
  if (!current?.mint.equals(new PublicKey(LSOL)) || !current.tokenProgram.equals(amm.TOKEN)) throw Error("Unexpected stake pool.");
  const reserve = await reader.getAccountInfo(current.reserve);
  if (reader !== connection) return;
  stakePool = current;
  stakeError = false;
  reserveFree = reserve?.owner.equals(sp.STAKE_PROGRAM) ? BigInt(reserve.lamports) - 2_282_880n : 0n;
  if (reserveFree < 0n) reserveFree = 0n;
  epoch = await connection.getEpochInfo().catch(() => epoch);
  if (!stakeRent) stakeRent = await connection.getMinimumBalanceForRentExemption(sp.STAKE_ACCOUNT_SIZE).catch(() => 0);
  await loadUnstakes().catch(() => {});
  // lSOL's dollar price, until Jupiter lists one: SOL's, at the pool's rate
  const solUsd = tokens.info(SOL).usd, l = tokens.info(LSOL);
  if (solUsd && LSOL && !(l.usd > 0)) tokens.remember({ ...l, mint: LSOL, symbol: "lSOL", name: "Lean Staked SOL", icon: l.icon || "https://amm.leanclient.app/lsol.png", decimals: 9, verified: true, trusted: true, tokenProgram: amm.TOKEN.toBase58(), usd: solUsd * sp.rate(stakePool) });
}

async function refreshBalances() {
  const payer = user, reader = connection, request = ++balanceRequest;
  if (!payer) return;
  const accs = new Set();
  for (const p of pools) { const u = amm.userAccounts(p, user); accs.add(u.a.toBase58()); accs.add(u.b.toBase58()); accs.add(u.lp.toBase58()); }
  for (const [m, info] of [[open.a, open.infoA], [open.b, open.infoB]]) if (m && info) accs.add(amm.ataOf(user, new PublicKey(m), info.owner).toBase58());
  for(const p of [...next.state.pools,modern?.info].filter(Boolean)) {
    for(const s of ["A","B"]) accs.add(amm.ataOf(payer,p["mint"+s],p["prog"+s]).toBase58());
  }
  if (LSOL) accs.add(amm.ataOf(user, new PublicKey(LSOL), amm.TOKEN).toBase58());
  const keys = [...accs].map((a) => new PublicKey(a));
  const map = new Map();
  for (let i = 0; i < keys.length; i += 100) {
    const infos = await connection.getMultipleAccountsInfo(keys.slice(i, i + 100));
    infos.forEach((x, k) => map.set(keys[i + k].toBase58(), x && x.data.length >= 72 ? x.data.readBigUInt64LE(64) : 0n));
  }
  const sol = BigInt(await reader.getBalance(payer));
  if (payer === user && reader === connection && request === balanceRequest) balances = { sol, tokens: map };
}

function spendableOf(mint, tokenProgram) {
  if (!user) return 0n;
  if (key(mint) === SOL) { const s = balances.sol - 20_000_000n; return s > 0n ? s : 0n; }
  return balances.tokens.get(amm.ataOf(user, new PublicKey(key(mint)), tokenProgram).toBase58()) || 0n;
}
const spendable = (p, side) => spendableOf(side === "A" ? p.mintA : p.mintB, side === "A" ? p.progA : p.progB);
const lpHeld = (p) => (user ? balances.tokens.get(amm.userAccounts(p, user).lp.toBase58()) || 0n : 0n);

// ------------------------------------------------------------------ routing

function route(from, to, amount) {
  const cands = pools.filter((p) => (key(p.mintA) === from && key(p.mintB) === to) || (key(p.mintA) === to && key(p.mintB) === from));
  let best = null;
  for (const p of cands) {
    const aToB = key(p.mintA) === from;
    const [ri, ro] = aToB ? [p.resA + (p.virtA ?? 0n), p.resB + (p.virtB ?? 0n)] : [p.resB + (p.virtB ?? 0n), p.resA + (p.virtA ?? 0n)];
    if (ri === 0n || ro === 0n) continue;
    const out = amount ? amm.poolSwapOut(p, aToB, amount) : 0n;
    if (!best || (amount ? out > best.out : ro > best.depth)) best = { p, aToB, out, depth: ro, ri, ro };
  }
  return { best, count: cands.length };
}

// lSOL, Lean's staked SOL (an SPL stake pool, web/src/stakepool.js): SOL becomes lSOL at the pool's rate
// and lSOL becomes SOL from the pool's reserve, with no pool and no slippage in between.
const LSOL = cfg.lsol?.mint || "";
let stakePool = null, reserveFree = 0n, epoch = null, stakeRent = 0, unstakes = [];

/** The wallet's stake accounts (it is their withdrawer): unstakes on their way, or ready to claim. */
async function loadUnstakes() {
  if (!user) { unstakes = []; return; }
  const payer = user, reader = connection;
  const list = await reader.getProgramAccounts(sp.STAKE_PROGRAM, { filters: [{ dataSize: sp.STAKE_ACCOUNT_SIZE }, { memcmp: { offset: 44, bytes: user.toBase58() } }] });
  if (payer !== user || reader !== connection) return;
  unstakes = list.map((a) => sp.parseStakeAccount(a.pubkey, a.account.lamports, a.account.data)).filter((x) => x && x.withdrawer.equals(user));
}
const reserveSol = () => (reserveFree > 0n ? num(Number(reserveFree) / 1e9) : "0");
/** Hours until the current epoch ends (slots are about 0.4 s). */
const epochHoursLeft = () => (epoch ? ((epoch.slotsInEpoch - epoch.slotIndex) * 0.4) / 3600 : null);
const inHours = (h) => (h == null ? "at the end of the epoch" : h < 1 ? "in under an hour" : `in about ${Math.ceil(h)} h`);

/** Every way to trade `from` for `to`: the AMM's own pool, staking or withdrawing lSOL, and swaps that go
 * through lSOL (SOL → lSOL → token, token → lSOL → SOL). With `amount` null, the shapes alone. */
function routes(from, to, amount) {
  const out = [], T = amm.TOKEN;
  const direct = route(from, to, amount);
  if (direct.best) {
    const { p, aToB } = direct.best;
    out.push({ kind: "amm", p, aToB, out: direct.best.out, fee: p.fee, count: direct.count,
      decIn: aToB ? p.decA : p.decB, decOut: aToB ? p.decB : p.decA, progIn: aToB ? p.progA : p.progB, progOut: aToB ? p.progB : p.progA });
  }
  // two pools, through any token both trade against (a launch token's lSOL, then the SOL / lSOL pool, …)
  const mids = new Set(pools.flatMap((p) => [key(p.mintA), key(p.mintB)]));
  for (const m of mids) {
    if (m === from || m === to) continue;
    const first = route(from, m, amount).best;
    if (!first) continue;
    const second = route(m, to, amount ? amm.atLeast(first.out, settings.slip) : null).best;
    if (!second) continue;
    const both = viaPools(first, second, settings.slip);
    if (both) out.push(both);
  }
  out.push(...next.direct(from,to,amount));
  if (!stakePool || !LSOL) return out;
  if (from === SOL && to === LSOL) out.push({ kind: "stake", out: amount ? sp.depositQuote(stakePool, amount) : 0n, fee: 0, decIn: 9, decOut: 9, progIn: T, progOut: T });
  if (from === LSOL && to === SOL) {
    const o = amount ? sp.withdrawQuote(stakePool, amount) : 0n;
    if (o <= reserveFree) out.push({ kind: "unstake", out: o, fee: 10, decIn: 9, decOut: 9, progIn: T, progOut: T });
  }
  if (from === SOL && to !== LSOL) {
    const minted = amount ? sp.depositQuote(stakePool, amount) : null;
    const r = route(LSOL, to, minted).best;
    if (r) {
      const p = r.p, aIsL = key(p.mintA) === LSOL, q = amount ? sp.buyQuote(stakePool, p, amount) : null;
      out.push({ kind: "buy", p, q, out: q ? q.out : 0n, fee: p.fee, decIn: 9, decOut: aIsL ? p.decB : p.decA, progIn: T, progOut: aIsL ? p.progB : p.progA });
    }
  }
  if (to === SOL && from !== LSOL) {
    const r = route(from, LSOL, amount).best;
    if (r) {
      const p = r.p, aIsL = key(p.mintA) === LSOL, q = amount ? sp.sellQuote(stakePool, p, amount) : null;
      const minL = q ? amm.atLeast(q.lsol, settings.slip) : 0n;
      if (q && sp.withdrawQuote(stakePool, minL) > reserveFree) out.short = { lsol: q.lsol, p };
      else out.push({ kind: "sell", p, q, minL, out: q ? sp.withdrawQuote(stakePool, minL) : 0n, fee: p.fee, decIn: aIsL ? p.decB : p.decA, decOut: 9, progIn: aIsL ? p.progB : p.progA, progOut: T });
    }
  }
  return out;
}

/** Everything the swap card shows, for the current inputs. */
function quote() {
  // Honor an explicit v2 pool on market pages. The general Swap tab
  // still compares all available routes for a pair.
  const pin=next.live && !$("view-token").hidden && new URLSearchParams(location.search).get("pool");
  const find=amount=>pin?next.direct(sel.from,sel.to,amount).filter(r=>key(r.p.address)===pin):
    routes(sel.from,sel.to,amount);
  const shapes = sel.to ? find(null) : [];
  const shape = shapes[0];
  const decIn = shape ? shape.decIn : (sel.from === SOL ? 9 : tokens.info(sel.from).decimals);
  const decOut = shape ? shape.decOut : (sel.to ? tokens.info(sel.to).decimals : null);
  const amount = parseUnits($("swapIn").value, decIn);
  const all = amount && sel.to ? find(amount) : shapes;
  const best = amount ? all.reduce((b, r) => (!b || r.out > b.out ? r : b), null) : shape;
  const short = amount && !best ? all.short : null; // a sale for SOL that lSOL's instant reserve can't pay
  const out = best && amount ? best.out : 0n;
  let impact = 0, spot = null;
  if (best?.kind==="v2") {
    spot=next.spot(best); impact=next.impact(best,amount);
  } else if (best) {
    spot = routeRate(best,settings.slip,stakePool);
    if (spot && amount && out) impact = Math.max(0, 1 - ratio(out, decOut, amount, decIn) / spot);
  }
  const min = !best || !out ? 0n : best.kind === "sell" ? sp.withdrawQuote(stakePool, best.minL)
    : best.kind === "stake" || best.kind === "unstake" ? out : amm.atLeast(out, settings.slip);
  const progIn = best ? best.progIn : amm.TOKEN, progOut = best ? best.progOut : amm.TOKEN;
  return { best, short, decIn, decOut, progIn, progOut, amount, out, min, impact, spot, bal: spendableOf(sel.from, progIn), count: shapes.length };
}

/** The transaction for a quote's route. */
async function buildSwap(q, previousStake) {
  const b = q.best, payer = user, priority = settings.prio;
  if (b.kind==="v2") return next.swap(connection,payer,q,priority);
  const current = await refreshTrade(connection, program, q, previousStake);
  if (b.kind === "amm") return amm.swapTx(program, b.p, payer, b.aToB, q.amount, q.min, priority);
  if (b.kind === "hop") return amm.swap2Tx(program, b.p, b.aToB, b.p2, b.aToB2, payer, q.amount, b.mid, q.min, priority);
  if (b.kind === "stake") return sp.stakeTx(current, payer, q.amount, priority);
  if (b.kind === "unstake") return sp.unstakeTx(current, payer, q.amount, priority);
  if (b.kind === "buy") return sp.buyTx(program, current, b.p, payer, q.amount, q.min, priority);
  return sp.sellTx(program, current, b.p, payer, q.amount, b.minL, priority);
}
/** How far below lSOL's own value an lSOL → SOL trade on the market pays (0 when it isn't one). */
function lsolDiscount(q) {
  if (!stakePool || !q.best || sel.to !== SOL || !q.amount || !q.out) return 0;
  const lsol = ["amm","v2"].includes(q.best.kind) && sel.from === LSOL ? q.amount : q.best.kind === "hop" && q.best.via === LSOL ? q.best.mid : 0n;
  if (!lsol) return 0;
  const worth = sp.withdrawQuote({ ...stakePool, solWithdrawalFee: { numerator: 0n, denominator: 0n } }, lsol);
  return worth ? 1 - Number(q.out) / Number(worth) : 0;
}
const impactClass = (x) => (x > 0.05 ? "bad" : x > 0.01 ? "warn" : "good");

// ------------------------------------------------------------------ rendering: swap

function fact(label, value, cls = "") { return `<div><span>${label}</span><b class="${cls}">${value}</b></div>`; }

function renderSwap() {
  tokenButton($("swapInBtn"), sel.from);
  tokenButton($("swapOutBtn"), sel.to);
  $("slipLabel").textContent = `${settings.slip / 100}% slippage`;
  const q = quote();
  $("swapBalWrap").textContent = user && q.decIn != null ? `Balance ${fmt(q.bal, q.decIn)}` : "";
  const outBal = user && sel.to && q.decOut != null ? spendableOf(sel.to, q.progOut) : null;
  $("swapOutBal").textContent = outBal != null ? `Balance ${fmt(outBal, q.decOut)}` : "";
  $("swapOut").value = q.out ? plain(q.out, q.decOut) : "";
  $("swapOut").title = $("swapOut").value;
  for (const el of [$("swapIn"),$("swapOut")]) el.dataset.size = el.value.length > 14 ? "long" : el.value.length > 8 ? "medium" : "";
  $("swapFlip").disabled = !sel.to;
  $("swapHalf").parentElement.hidden = !user;
  const invalidAmount = !!$("swapIn").value.trim() && q.decIn != null && q.amount == null;
  $("swapIn").setAttribute("aria-invalid", invalidAmount);
  const inUsd = q.amount ? usdOf(q.amount, q.decIn, sel.from) : null, outUsd = q.out ? usdOf(q.out, q.decOut, sel.to) : null;
  $("swapInUsd").innerHTML = inUsd != null ? "≈ " + dollars(inUsd) : "&nbsp;";
  $("swapOutUsd").innerHTML = outUsd != null ? "≈ " + dollars(outUsd) : "&nbsp;";
  const diff = inUsd && outUsd ? outUsd / inUsd - 1 : null;
  $("swapOutDiff").textContent = diff != null && Math.abs(diff) > 0.001 ? `${diff > 0 ? "+" : ""}${(diff * 100).toFixed(2)}%` : "";
  $("swapOutDiff").className = "num " + (diff != null && diff < -0.03 ? "bad" : diff != null && diff < -0.01 ? "warn" : "");

  // the price line
  if (q.best && q.spot) {
    const [a, b, x] = sel.inverted ? [sel.to, sel.from, 1 / q.spot] : [sel.from, sel.to, q.spot];
    const unitUsd = usdOf(10n ** BigInt(sel.inverted ? q.decOut : q.decIn), sel.inverted ? q.decOut : q.decIn, a);
    $("rateBtn").innerHTML = `1 ${esc(sym(a))} = ${num(x)} ${esc(sym(b))}${unitUsd ? ` <span style="color:var(--ink-3)">(${dollars(unitUsd)})</span>` : ""} <span aria-hidden="true">⇄</span>`;
    $("impactLine").textContent = q.amount && q.out && q.best.p ? `${(q.impact * 100).toFixed(2)}% impact` : "";
    $("impactLine").className = "impact num " + (q.amount && q.out ? impactClass(q.impact) : "");
  } else { $("rateBtn").innerHTML = ""; $("impactLine").textContent = ""; }

  let facts = "";
  const isV2=q.best?.kind==="v2";
  if(modern) {
    $("vSwapInfo").hidden=!isV2;
    const info=isV2?next.warnings(q.best.p):"";
    if($("vSwapInfo").dataset.pool!==key(q.best?.p?.address||"") || $("vSwapInfo").dataset.last!==info) {
      $("vSwapInfo").dataset.pool=key(q.best?.p?.address||""); $("vSwapInfo").dataset.last=info;
      $("vSwapInfo").innerHTML=info;
    }
  }
  if(isV2) {
    facts=next.swapFacts(q,fact)+fact("Slippage tolerance",settings.slip/100+"%");
  } else if (q.best) {
    const b = q.best, cp = b.p;
    const poolLink = (x) => `<a href="${solscan("account", x.address.toBase58())}" target="_blank" rel="noopener">${tokens.short(x.address)}</a>`;
    if (q.amount && q.out) {
      if (b.kind === "sell") facts += fact("Minimum lSOL to redeem", plain(b.minL, 9) + " lSOL");
      if (!["sell","stake","unstake"].includes(b.kind)) facts += fact("Minimum received", `${plain(q.min, q.decOut)} ${esc(sym(sel.to))}`);
      else facts += fact("Stake pool conversion", "Estimate only. No minimum on the conversion.", "warn");
      if (q.spot && cp) facts += fact("Price impact", `${(q.impact * 100).toFixed(2)}%`, impactClass(q.impact));
      if (b.kind === "hop") {
        facts += fact("Second pool spends", plain(b.mid, b.decMid) + " " + esc(sym(b.via)));
        if (b.midOut > b.mid) facts += fact("Estimated remainder", plain(b.midOut - b.mid, b.decMid) + " " + esc(sym(b.via)));
      }
      if (b.kind === "sell" && b.q.lsol > b.minL) facts += fact("Estimated remainder", plain(b.q.lsol - b.minL, 9) + " lSOL");
      if (b.kind === "buy") {
        facts += fact("Swap spends", plain(b.q.spend, 9) + " lSOL");
        facts += fact("Estimated remainder", plain(b.q.minted - b.q.spend, 9) + " lSOL");
      }
    }
    if (cp) facts += fact(b.p2 ? "First pool fee" : "Pool fee", `${cp.fee / 100}%`, cp.fee === 0 ? "good" : "");
    if (b.p2) facts += fact("Second pool fee", `${b.p2.fee / 100}%`, b.p2.fee === 0 ? "good" : "");
    if (stakePool && !["amm","hop"].includes(b.kind)) {
      const withdraw = b.kind === "unstake" || b.kind === "sell";
      const f = withdraw ? stakePool.solWithdrawalFee : stakePool.solDepositFee;
      facts += fact(withdraw ? "lSOL withdrawal fee" : "SOL deposit fee", f.denominator && f.numerator ? num(100 * Number(f.numerator) / Number(f.denominator)) + "%" : "0%");
    }
    facts += fact("Platform fee", "0%", "good");
    if (b.kind !== "stake" && b.kind !== "unstake") facts += fact(b.kind === "hop" ? "Slippage per pool" : "Slippage tolerance", `${settings.slip / 100}%`);
    const route_ = b.kind === "amm" ? `${esc(sym(cp.mintA))} / ${esc(sym(cp.mintB))} pool · ${poolLink(cp)}`
      : b.kind === "stake" ? "Staked with the Lean validator, at lSOL's rate"
      : b.kind === "unstake" ? "Withdrawn from lSOL's reserve, at lSOL's rate"
      : b.kind === "hop" ? `${esc(sym(sel.from))} → ${esc(sym(b.via))} → ${esc(sym(sel.to))} · ${poolLink(cp)}, ${poolLink(b.p2)}`
      : b.kind === "buy" ? `SOL staked into lSOL, then the lSOL / ${esc(sym(sel.to))} pool · ${poolLink(cp)}`
      : `The ${esc(sym(sel.from))} / lSOL pool · ${poolLink(cp)}, then the lSOL withdrawn as SOL`;
    facts += fact("Route", (next.live && cp ? "V1 · " : "") + route_);
    if (stakePool && !["amm","hop"].includes(b.kind)) facts += fact("lSOL rate", `1 lSOL = ${sp.rate(stakePool).toFixed(6)} SOL`);
  }
  $("swapFacts").innerHTML = facts;
  $("more").hidden = !q.best;

  const go = $("swapGo");
  let label, ok = false, danger = false;
  if (!user) { label = "Connect wallet"; ok = true; }
  else if (invalidAmount) label = "Check the amount";
  else if (!sel.to) label = "Select a token";
  else if (q.short) label = "Not enough instant SOL right now";
  else if (!q.best) label = q.count ? "Pool is empty" : "No pool for this pair";
  else if (!q.amount) label = "Enter an amount";
  else if (q.amount > q.bal) label = `Insufficient ${sym(sel.from)}`;
  else if (!q.out || !q.min) label = "Amount too small";
  else if (["amm","v2"].includes(q.best.kind) && lsolDiscount(q) > 0.03) { ok = true; danger = true; label = `Sell ${(lsolDiscount(q) * 100).toFixed(1)}% below lSOL's value`; }
  else { ok = true; danger = q.impact > 0.15; label = danger ? "Swap anyway (high price impact)" : q.impact > 0.05 ? "Swap (high price impact)" : "Review swap"; }
  go.textContent = label; go.disabled = !ok; go.classList.toggle("danger", danger);

  const note = $("swapNote");
  const disc = lsolDiscount(q);
  if (invalidAmount) note.textContent = `Enter a positive decimal number with up to ${q.decIn} decimal places. Use a period for the decimal point.`;
  else if (readError && !pools.length && !q.best) note.textContent = "Pool data is unavailable. Retrying shortly.";
  else if (sel.to && !loadedOnce && !q.best) note.textContent = "Checking routes…";
  else if (q.amount && q.best && (!q.out || !q.min)) note.textContent = "This amount produces no usable minimum. Adjust it or pick a different pair.";
  else if (q.short) note.innerHTML = `Selling for SOL pays out of lSOL's instant reserve, which has ${reserveSol()} SOL until it refills ${inHours(epochHoursLeft())}. <a href="#" id="sellForLsol">Sell for lSOL instead</a> (worth ${fmt(sp.withdrawQuote(stakePool, q.short.lsol), 9, 4)} SOL), then unstake after cooldown.`;
  else if (disc > 0.01 && q.best.kind === "hop") note.innerHTML = `<span class="warn">Routed through the SOL / lSOL market, which pays ${(disc * 100).toFixed(1)}% less than lSOL is worth.</span> <a href="#" id="sellForLsol">Sell for lSOL instead</a> (worth ${fmt(sp.withdrawQuote(stakePool, q.best.midOut), 9, 4)} SOL), then unstake after cooldown.`;
  else if (disc > 0.01) note.innerHTML = `<span class="warn">This market pays ${(disc * 100).toFixed(1)}% less than your lSOL is worth.</span> <a href="#stake" id="toUnstake">Unstake after cooldown</a>: ${fmt(sp.stakeWithdrawQuote(stakePool, q.amount), 9, 4)} SOL, ready ${inHours(epochHoursLeft())}.`;
  else if (sel.to && !q.best && !$("view-token").hidden && new URLSearchParams(location.search).has("pool")) note.innerHTML = 'This launch pool has no active route for the selected pair. <a href="#swap">Compare all routes →</a>';
  else if (sel.to && !q.best) note.innerHTML = `No pool trades ${esc(sym(sel.from))} for ${esc(sym(sel.to))} yet. <a href="#create" id="openThis">Open a pool</a>.`;
  else if (sel.to && !tokens.info(sel.to).verified) note.innerHTML = `<span class="warn">${esc(sym(sel.to))} isn't verified by Jupiter.</span> Check the mint <a href="${solscan("token", sel.to)}" target="_blank" rel="noopener">${tokens.short(sel.to)}</a> is the token you mean.`;
  else note.textContent = "";
  if ($("sellForLsol")) $("sellForLsol").onclick = (e) => { e.preventDefault(); sel.to = LSOL; renderSwap(); };
  if ($("toUnstake")) $("toUnstake").onclick = () => { stake.dir = "out"; $("stIn").value = $("swapIn").value; };
  const link = $("openThis");
  if (link) link.onclick = () => { if(modern) return modern.openPair(sel.from,sel.to); open.a = sel.from; open.b = sel.to; refreshOpenMints().then(renderOpen); };
}

// ------------------------------------------------------------------ rendering: pools

function renderV2Row(p) {
  const id=key(p.address), a=esc(sym(p.mintA)), b=esc(sym(p.mintB));
  const tvl=tvlOf(p), positions=next.owned(p);
  const qty=positions.reduce((sum,x)=>sum+x.unlocked+x.vesting+x.permanent,0n);
  const price=p.resA+p.virtA && p.resB+p.virtB?
    "1 "+a+" ≈ "+num(ratio(p.resB+p.virtB,p.decB,p.resA+p.virtA,p.decA))+" "+b:"Empty";
  const share=positions.length && p.liquidity ? (100*Number(qty)/Number(p.liquidity)).toLocaleString("en-US",{maximumFractionDigits:5})+"%":"–";
  const enabled=p.active && p.liquidity && !p.blocked && !p.impaired;
  const status=p.impaired?"Impaired vault":p.blocked?"Unavailable":!p.liquidity?"Empty":!p.active?"Scheduled":p.adjustable?"Adjustable · effectively unlocked":p.hooks?"Transfer hook":p.dynamic?"Dynamic fee":p.schedule?"Scheduled fee":"";
  const blocked=p.impaired||p.adjustable||p.blocked;
  return `<div class="prow v-row">
    <div class="pair"><span class="pairicons">${icon(tokens.info(p.mintA))}${icon(tokens.info(p.mintB))}</span>
      <div><b>${a} / ${b} <span class="chip v-tag">V2 · ${next.pct(p.rate)}</span></b>
        <small><a target="_blank" rel="noopener" href="${solscan("account",id)}">${tokens.short(id)}</a></small>
        ${status?`<small class="${blocked?"bad":"warn"}">${esc(status)}</small>`:""}
        ${p.adjustable && !status.startsWith("Adjustable")?'<small class="bad">Adjustable · effectively unlocked</small>':""}</div></div>
    <div class="num"><span class="k">Liquidity</span>${tvl && !p.impaired?dollars(tvl):"–"}</div>
    <div class="num"><span class="k">Price</span>${price}</div>
    <div class="num v-pair-reserves"><span class="k">Reserves</span>${fmt(p.resA,p.decA,4)} ${a}<br>${fmt(p.resB,p.decB,4)} ${b}</div>
    <div><span class="k">Your share</span>${positions.length?`<span class="chip mine">${share}</span>`:"–"}</div>
    <div class="acts">${enabled?`<button class="act" type="button" data-vswap="${id}">Swap</button>`:""}
      <button class="act primary" type="button" data-vpool="${id}">${positions.length?"Manage":blocked||p.positionBlocked?"Details":"Liquidity"}</button></div>
  </div>`;
}

function renderPools() {
  const q = $("poolSearch").value.trim().toLowerCase();
  $("fAll").setAttribute("aria-pressed", !sel.mine); $("fMine").setAttribute("aria-pressed", sel.mine);
  const combined=modern?[...next.state.pools,...pools].sort((a,b)=>tvlOf(b)-tvlOf(a)):pools;
  const total = combined.reduce((s, p) => s + (p.impaired?0:tvlOf(p)), 0);
  if(modern) $("statNew").textContent=next.state.status==="ready"?next.state.pools.length.toLocaleString("en-US"):"–";
  $("poolsStatus").hidden = !readError;
  if (readError) $("poolsStatus").innerHTML = (pools.length ? "Showing the last available pools. " : "Pool reader unavailable. ") + '<button type="button" id="retryPools">Try again</button>';
  if ($("retryPools")) $("retryPools").onclick = loadPools;
  $("statPools").textContent = !loadedOnce && !combined.length ? "–" : combined.length.toLocaleString("en-US");
  $("statTvl").textContent = total ? dollars(total) : "–";
  const rows = combined.filter((p) => (!sel.mine || (p.version===2 ? next.owned(p).length : lpHeld(p)>0n)) && (!q ||
    [sym(p.mintA), sym(p.mintB), tokens.info(p.mintA).name, tokens.info(p.mintB).name, p.mintA.toBase58(), p.mintB.toBase58(), p.address.toBase58()]
      .some((s) => (s || "").toLowerCase().includes(q))));
  if (!rows.length) {
    $("poolList").innerHTML = `<div class="empty-state">${readError && !pools.length ? "Retrying the connection…" : !loadedOnce ? "Loading pools…" : sel.mine && !user ? '<button type="button" data-wallet>Connect wallet to view positions</button>' : q ? 'No matching pools. <button type="button" data-clear>Clear search</button>' : sel.mine ? 'No positions found. <button type="button" data-all>Browse all pools</button>' : "No pools yet. Open the first one."}</div>`;
    return;
  }
  const head = `<div class="prow headrow"><span>Pool</span><span>Liquidity</span><span>Price</span><span>Reserves</span><span>Your share</span><span></span></div>`;
  $("poolList").innerHTML = head + rows.map((p) => {
    if(p.version===2) return renderV2Row(p);
    const k = p.address.toBase58();
    const ia = tokens.info(p.mintA), ib = tokens.info(p.mintB);
    const tvl = tvlOf(p);
    const ea = p.resA + (p.virtA ?? 0n), eb = p.resB + (p.virtB ?? 0n);
    const price = ea > 0n && eb > 0n ? `1 ${esc(sym(p.mintA))} = ${num(ratio(eb, p.decB, ea, p.decA))} ${esc(sym(p.mintB))}` : "empty";
    const c = curveState(p);
    const launch = c ? `<span class="badge-l${c.progress >= 1 ? " done" : ""}">${c.progress >= 1 ? "bonded" : "launch"}</span>${c.mcap ? ` <span style="color:var(--ink-3);font-size:13px">${dollars(c.mcap)} mcap</span>` : ""}<div class="prog"><span style="width:${Math.min(100, c.progress * 100).toFixed(1)}%"></span></div>` : "";
    const h = lpHeld(p);
    const share = h > 0n && p.shares > 0n ? `<span class="chip mine">${((Number(h) / Number(p.shares)) * 100).toPrecision(3)}%</span>` : `<span style="color:var(--ink-3)">–</span>`;
    return `<div class="prow">
      <div class="pair"><span class="pairicons">${icon(ia)}${icon(ib)}</span><div><b>${esc(sym(p.mintA))} / ${esc(sym(p.mintB))} <span class="chip">${modern?"V1 · ":""}${p.fee / 100}%</span>${launch}</b><small><a href="${solscan("account", p.address.toBase58())}" target="_blank" rel="noopener">${tokens.short(p.address)}</a></small></div></div>
      <div class="num"><span class="k">Liquidity</span>${tvl ? dollars(tvl) : "–"}</div>
      <div class="num"><span class="k">Price</span>${price}</div>
      <div class="num" style="font-size:14px"><span class="k">Reserves</span>${fmt(p.resA, p.decA, 2)} ${esc(sym(p.mintA))}<br>${fmt(p.resB, p.decB, 2)} ${esc(sym(p.mintB))}</div>
      <div><span class="k">Your share</span>${share}</div>
      <div class="acts">${c ? `<button class="act primary" type="button" data-swap="${k}">Trade</button>` : `<button class="act" type="button" data-swap="${k}">Swap</button><button class="act primary" type="button" data-manage="${k}">${h > 0n ? "Manage" : "Add liquidity"}</button>`}</div>
    </div>`;
  }).join("");
  guardIcons($("poolList"));
}

// ------------------------------------------------------------------ rendering: manage (deposit / withdraw)

function renderManage() {
  const p = poolAt(sel.manage);
  if (!p) return;
  $("mgTitle").innerHTML = `<span class="pairicons">${icon(tokens.info(p.mintA))}${icon(tokens.info(p.mintB))}</span><span>${esc(sym(p.mintA))} / ${esc(sym(p.mintB))} · ${p.fee / 100}%</span>`;
  guardIcons($("mgTitle"));
  const h = lpHeld(p);
  const mine = h > 0n ? amm.withdrawQuote(p, h) : null;
  $("mgFacts").innerHTML = fact("Reserves", `${fmt(p.resA, p.decA, 2)} ${esc(sym(p.mintA))} + ${fmt(p.resB, p.decB, 2)} ${esc(sym(p.mintB))}`)
    + (mine ? fact("Your position", `${fmt(mine.outA, p.decA)} ${esc(sym(p.mintA))} + ${fmt(mine.outB, p.decB)} ${esc(sym(p.mintB))}`) : "");
  $("tabDep").setAttribute("aria-selected", sel.tab === "dep"); $("tabWd").setAttribute("aria-selected", sel.tab === "wd");
  $("depPane").hidden = sel.tab !== "dep"; $("wdPane").hidden = sel.tab !== "wd";
  $("depALab").textContent = sym(p.mintA); $("depBLab").textContent = sym(p.mintB);
  const balA = spendable(p, "A"), balB = spendable(p, "B");
  $("depABal").textContent = user ? fmt(balA, p.decA) : "–"; $("depBBal").textContent = user ? fmt(balB, p.decB) : "–";
  const a = parseUnits($("depA").value, p.decA), b = parseUnits($("depB").value, p.decB);
  const dep = $("depGo"); let facts = "";
  if (a && b) {
    const q = amm.depositQuote(p, a, b);
    facts += fact("You deposit", `${fmt(q.payA, p.decA)} ${esc(sym(p.mintA))} + ${fmt(q.payB, p.decB)} ${esc(sym(p.mintB))}`);
    facts += p.shares > 0n ? fact("Your share after", `${((Number(q.shares + h) / Number(p.shares + q.shares)) * 100).toPrecision(3)}%`) : fact("First deposit", "sets the price", "warn");
    dep.disabled = !(user && q.shares > 0n && q.payA <= balA && q.payB <= balB);
    dep.textContent = !user ? "Connect wallet" : q.payA > balA ? `Insufficient ${sym(p.mintA)}` : q.payB > balB ? `Insufficient ${sym(p.mintB)}` : q.shares === 0n ? "Amount too small" : "Deposit";
  } else { dep.disabled = !!user; dep.textContent = user ? "Enter an amount" : "Connect wallet"; }
  if (a && b) {
    const minimum = amm.atLeast(amm.depositQuote(p,a,b).shares,settings.slip);
    facts += fact("Minimum LP tokens", plain(minimum,9));
    if (!minimum && user) { dep.disabled = true; dep.textContent = "Deposit too small"; }
  }
  $("depAMax").hidden = $("depBMax").hidden = !user;
  if (!user) dep.disabled = false;
  $("depFacts").innerHTML = facts;
  $("wdBal").textContent = user ? fmt(h, 9) : "–";
  const s = parseUnits($("wdAmt").value, 9), wd = $("wdGo");
  if (s) {
    const q = amm.withdrawQuote(p, s);
    $("wdFacts").innerHTML = fact("You receive", `${fmt(q.outA, p.decA)} ${esc(sym(p.mintA))} + ${fmt(q.outB, p.decB)} ${esc(sym(p.mintB))}`)
      + fact("At least", `${fmt(amm.atLeast(q.outA, settings.slip), p.decA)} + ${fmt(amm.atLeast(q.outB, settings.slip), p.decB)}`);
    wd.disabled = !(user && s <= h && (amm.atLeast(q.outA,settings.slip) || amm.atLeast(q.outB,settings.slip))); wd.textContent = !user ? "Connect wallet" : s > h ? "More than you hold" : "Withdraw";
  } else { $("wdFacts").innerHTML = ""; wd.disabled = !!user; wd.textContent = user ? "Enter an amount" : "Connect wallet"; }
  if (!user) dep.disabled = wd.disabled = false;
}

// ------------------------------------------------------------------ rendering: create

async function refreshOpenMints() {
  const request = ++openRequest, a = open.a, b = open.b, reader = connection;
  open.infoA = open.infoB = null;
  renderOpen();
  const ms = [open.a, open.b].filter(Boolean);
  const infos = ms.length ? await connection.getMultipleAccountsInfo(ms.map((m) => new PublicKey(m))).catch(() => ms.map(() => null)) : [];
  if (a !== open.a || b !== open.b || request !== openRequest || reader !== connection) return;
  open.infoA = open.a ? infos[0] : null;
  open.infoB = open.b ? infos[open.a ? 1 : 0] : null;
  await tokens.lookup(ms); await tokens.prices(ms);
  await refreshBalances().catch(() => {});
}

function renderOpen() {
  const go = $("openGo");
  $("openAMax").hidden = $("openBMax").hidden = !user;
  tokenButton($("openABtn"), open.a, "First token");
  tokenButton($("openBBtn"), open.b, "Second token");
  for (const b of $("openTiers").querySelectorAll("button")) b.setAttribute("aria-pressed", Number(b.dataset.fee) === open.fee);
  const ca = open.a ? tokens.poolable(open.infoA) : null, cb = open.b ? tokens.poolable(open.infoB) : null;
  const checks = [];
  for (const [m, c] of [[open.a, ca], [open.b, cb]]) {
    if (!m || !c) continue;
    if (!c.ok) checks.push(`<div class="bad">${esc(sym(m))} can't be pooled: ${esc(c.why)}.</div>`);
    else if (!tokens.info(m).verified) checks.push(`<div class="warn">${esc(sym(m))} isn't verified by Jupiter. Check <a href="${solscan("token", m)}" target="_blank" rel="noopener">${tokens.short(m)}</a> is the token you mean.</div>`);
  }
  const existing = open.a && open.b ? pools.filter((p) => [key(p.mintA), key(p.mintB)].sort().join() === [open.a, open.b].sort().join()) : [];
  if (existing.length) {
    const same = existing.find((p) => p.fee === open.fee);
    checks.push(`<div>${existing.length === 1 ? "A pool" : `${existing.length} pools`} of this pair already exist${existing.length === 1 ? "s" : ""}${same ? ", one with this fee" : ""}. <button type="button" id="provideInstead">Add liquidity to ${same ? "it" : "one"} instead</button></div>`);
  }
  $("openChecks").innerHTML = checks.join("");
  const pi = $("provideInstead");
  if (pi) pi.onclick = () => openManage((existing.find((x) => x.fee === open.fee) || existing[0]).address.toBase58());

  const decA = ca?.ok ? ca.decimals : null, decB = cb?.ok ? cb.decimals : null;
  $("openALab").textContent = open.a ? sym(open.a) : "A";
  $("openBLab").textContent = open.b ? sym(open.b) : "B";
  const balA = open.a && open.infoA ? spendableOf(open.a, open.infoA.owner) : 0n;
  const balB = open.b && open.infoB ? spendableOf(open.b, open.infoB.owner) : 0n;
  $("openABal").textContent = user && decA != null ? fmt(balA, decA) : "–";
  $("openBBal").textContent = user && decB != null ? fmt(balB, decB) : "–";
  const x = parseUnits($("openAmtA").value, decA), y = parseUnits($("openAmtB").value, decB);
  $("openAUsd").innerHTML = x ? usdText(x, decA, open.a) || "&nbsp;" : "&nbsp;";
  $("openBUsd").innerHTML = y ? usdText(y, decB, open.b) || "&nbsp;" : "&nbsp;";
  const pa = open.a ? tokens.info(open.a).usd : null, pb = open.b ? tokens.info(open.b).usd : null;
  const market = pa && pb ? pa / pb : null;
  let box = "";
  if (decA != null && decB != null) {
    if (x && y) {
      const pr = ratio(y, decB, x, decA);
      box += `<div class="line"><span>Opening price</span><b>1 ${esc(sym(open.a))} = ${num(pr)} ${esc(sym(open.b))}</b></div>`;
      if (market) {
        const off = pr / market - 1;
        box += `<div class="line"><span>Market (Jupiter)</span><b>1 ${esc(sym(open.a))} = ${num(market)} ${esc(sym(open.b))}</b></div>`;
        box += `<div class="line ${Math.abs(off) > 0.02 ? "off" : "close"}">${Math.abs(off) > 0.02 ? `${(Math.abs(off) * 100).toFixed(1)}% ${off > 0 ? "above" : "below"} the market: arbitrage would trade it back at your expense.` : "Within 2% of the market price."}</div>`;
      } else box += `<div class="line">No market price is known for ${pa ? esc(sym(open.b)) : esc(sym(open.a))}: make sure this is the price you mean.</div>`;
    } else if (market) box += `<div class="line"><span>Market (Jupiter)</span><b>1 ${esc(sym(open.a))} = ${num(market)} ${esc(sym(open.b))}</b></div>`;
    if (market && x) box += `<button type="button" id="matchMarket">Set ${esc(sym(open.b))} to the market price</button>`;
  }
  $("openPrice").innerHTML = box; $("openPrice").hidden = !box;
  const mm = $("matchMarket");
  if (mm) mm.onclick = () => { $("openAmtB").value = plain(BigInt(Math.round((Number(x) / 10 ** decA) * market * 10 ** decB)), decB); renderOpen(); };
  let facts = "";
  if (x && y) {
    const s = amm.firstShares(x, y);
    facts += fact("LP tokens for you", fmt(s > amm.LOCKED ? s - amm.LOCKED : 0n, 9));
    if (pa && pb) facts += fact("Deposit value", dollars((Number(x) / 10 ** decA) * pa + (Number(y) / 10 ** decB) * pb));
  }
  facts += fact("Rent kept in the pool's accounts", "≈ 0.009 SOL");
  $("openFacts").innerHTML = facts;
  for (const li of $("openSteps").children) li.className = open.opened ? (li.dataset.s === "1" ? "done" : "now") : (li.dataset.s === "1" ? "now" : "");
  const ready = open.a && open.b && ca?.ok && cb?.ok && x && y && amm.firstShares(x, y) > amm.LOCKED;
  const enough = x <= balA && y <= balB;
  go.disabled = !(user && ready && enough);
  go.textContent = !user ? "Connect wallet" : !open.a || !open.b ? "Select two tokens" : !(ca?.ok && cb?.ok) ? "Can't pool this token"
    : !(x && y) ? "Enter both deposits" : !enough ? `Insufficient ${x > balA ? sym(open.a) : sym(open.b)}`
    : amm.firstShares(x, y) <= amm.LOCKED ? "First deposit too small" : open.opened ? "Make the first deposit" : "Open the pool";
  if (user && ready && !amm.atLeast(amm.firstShares(x,y)-amm.LOCKED,settings.slip)) { go.textContent = "First deposit too small"; go.disabled = true; }
  if (!user) go.disabled = false;
}

function render() {
  if (activeTx) return;
  modern?.renderStatus(); renderSwap(); renderPools(); renderManage();
  if (!modern) renderOpen();
  renderLaunch(); renderStake(); renderFeed();
}

// ------------------------------------------------------------------ views (#swap, #pools, #create)

function showView() {
  const views = ["swap", "token", "stake", "launch", "pools", "create"];
  const param = new URLSearchParams(location.search).get("t");
  const tParam = param && param !== SOL && tokens.isAddress(param) ? param : null;
  let v = views.includes(location.hash.slice(1)) ? location.hash.slice(1) : /\/stake\/?$/.test(location.pathname) ? "stake" : tParam ? "token" : "swap";
  if (v === "token" && !tParam) v = "launch";
  for (const id of views) $("view-" + id).hidden = id !== v;
  placeSwapCard(v === "token");
  if (v === "token") openToken(tParam);
  const current = ({ token:"launch", create:"pools" })[v] || v;
  for (const a of document.querySelectorAll(".tabs a")) {
    if (a.dataset.view === current) a.setAttribute("aria-current", "page");
    else a.removeAttribute("aria-current");
  }
  document.title = ({swap:"Swap", token:"Token", stake:"Stake", launch:"Launchpad", pools:"Pools", create:"New pool"})[v] + " · Lean AMM";
  if (v === "create" && !modern && !open.infoA) refreshOpenMints().then(renderOpen);
  scrollTo({ top: 0 });
}
addEventListener("hashchange", showView);

// ------------------------------------------------------------------ toasts and sending

function toast(title, text = "", kind = "", link = null, keep = false) {
  const t = document.createElement("div");
  t.className = `toast ${kind}`;
  t.innerHTML = `<b></b><span></span>`;
  t.querySelector("b").innerHTML = (kind === "busy" ? `<span class="spin"></span>` : "") + esc(title);
  t.querySelector(":scope > span").textContent = text;
  if (link) { const a = document.createElement("a"); a.href = link; a.target = "_blank"; a.rel = "noopener"; a.textContent = "View on Solscan ↗"; t.append(a); }
  const holder = $("toasts");
  const dialog = document.querySelector("dialog[open]");
  if (holder.parentElement !== (dialog || document.body)) (dialog || document.body).append(holder);
  if (!keep) {
    const dismiss=document.createElement("button");
    dismiss.type="button";dismiss.className="dismiss";
    dismiss.textContent="×";dismiss.setAttribute("aria-label","Dismiss message");
    dismiss.onclick=()=>t.remove();
    t.append(dismiss);
  }
  holder.append(t);
  if (!keep) setTimeout(() => t.remove(), kind === "bad" ? 12000 : 8000);
  return t;
}

async function run(button, label, build, after) {
  if (!user) { askWallet(); return false; }
  if (activeTx) return false;
  activeTx = true;
  const payer = user, reader = connection, was = button.textContent;
  const check = () => {
    if (payer !== user || reader !== connection || account?.address !== payer.toBase58()) throw Error("Reconnect and review the transaction again.");
  };
  const containers = [$("main"),$("nav"), ...document.querySelectorAll("dialog[open] .menu")];
  for (const c of containers) c.inert = true;
  button.disabled = true; button.textContent = "Checking…";
  const busy = toast(label, "Preparing the transaction", "busy", null, true);
  let ok = false, sent = null;
  try {
    const built = await build();
    check();
    const sig = await amm.send(reader, payer, built, async (tx) => {
      check();
      button.textContent = "Check your wallet…";
      busy.querySelector(":scope > span").textContent = "Waiting for your wallet to sign";
      sent = await walletSign(tx, check, built.onRejected);
      button.textContent = "Confirming…";
      busy.querySelector(":scope > span").textContent = "Waiting for network confirmation";
      return sent;
    });
    ok = true;
    toast(label + " confirmed", "", "ok", solscan("tx",sig));
    if (after && payer === user) await after(built);
  } catch (e) {
    const message = String(e?.message || e);
    if (ok) toast("Refresh the page", "The transaction confirmed, but the display could not update.", "bad");
    else if (sent && !/transaction failed:/.test(message)) toast("Check this transaction", "Confirmation is unclear. Check on Solscan before retrying.", "bad", solscan("tx",sent));
    else toast(label + " stopped", /reject|denied|cancel/i.test(message) ? "Wallet approval was cancelled." :
      /https?:|api[-_]?key|rpc error|^failed to fetch/i.test(message) ? "Unable to verify network data. Refresh and check the transaction before trying again." : amm.explain(e), "bad", sent && solscan("tx",sent));
  } finally {
    busy.remove();
    held = null;
    activeTx = false;
    for (const c of containers) c.inert = false;
    button.textContent = was;
    button.disabled = false;
    render();
    await loadPools();
  }
  return ok;
}

// ------------------------------------------------------------------ swap actions

setUpPicker();
const choose = (title, not) => pickToken({ title, wallet: user ? heldTokens : null, not });

$("swapInBtn").onclick = async () => { const m = await choose("You pay", ""); if (!m) return; if (m === sel.to) sel.to = sel.from; sel.from = m; $("swapIn").value = ""; renderSwap(); await tokens.prices([m]); renderSwap(); };
$("swapOutBtn").onclick = async () => { const m = await choose("You receive", ""); if (!m) return; if (m === sel.from) { if (!sel.to) return; sel.from = sel.to; $("swapIn").value = ""; } sel.to = m; renderSwap(); await tokens.prices([m]); renderSwap(); };
$("swapFlip").onclick = () => {
  if (!sel.to) return;
  const current = quote();
  const out = current.out ? plain(current.out, current.decOut) : "";
  [sel.from, sel.to] = [sel.to, sel.from];
  $("swapIn").value = out ? out.replace(/,/g, "") : "";
  renderSwap();
};
$("swapIn").oninput = renderSwap;
const setFraction = (num_, den) => {
  if (!user) { askWallet(); return; }
  const q = quote();
  if (q.decIn != null) { $("swapIn").value = plain((q.bal * num_) / den, q.decIn); renderSwap(); }
};
$("swapMax").onclick = () => setFraction(1n, 1n);
$("swapHalf").onclick = () => setFraction(1n, 2n);
$("rateBtn").onclick = () => { sel.inverted = !sel.inverted; renderSwap(); };

/** The swap the review shows, sent as it is: its route, amount and minimum. */
let reviewed = null;
$("swapGo").onclick = () => {
  if (!user) { askWallet(); return; }
  const q = quote();
  if (!q.best || !q.amount || !q.out || !q.min || q.amount > q.bal || activeTx) return;
  reviewed = { q, from: sel.from, to: sel.to, stake:stakePool, payer:user, reader:connection, priority:settings.prio };
  $("rvIn").textContent = plain(q.amount, q.decIn);
  $("rvOut").textContent = plain(q.out, q.decOut);
  $("rvInTok").innerHTML = icon(tokens.info(sel.from)) + esc(sym(sel.from));
  $("rvOutTok").innerHTML = icon(tokens.info(sel.to)) + esc(sym(sel.to));
  guardIcons($("reviewDialog"));
  const rate = `1 ${esc(sym(sel.from))} = ${num(ratio(q.out, q.decOut, q.amount, q.decIn))} ${esc(sym(sel.to))}`;
  const address = (label, mint) => fact(label, `<a class="address" target="_blank" rel="noopener" href="${solscan("token", mint)}">${esc(mint)}</a>`);
  const midMint = q.best.via || (["buy","sell"].includes(q.best.kind) ? LSOL : "");
  const wrapped = ["amm","hop"].includes(q.best.kind) && [sel.from,sel.to,midMint].includes(SOL);
  $("rvFacts").innerHTML = fact("Rate", rate) + $("swapFacts").innerHTML +
    address("Pay mint",sel.from) + (midMint ? address("Via mint",midMint) : "") + address("Receive mint",sel.to) +
    (wrapped ? fact("Wrapped SOL", "Closes your associated WSOL account and returns its full balance as SOL.") : "") +
    fact("Network", "Solana mainnet · real funds") + fact("Wallet",esc(tokens.short(user)));
  if(modern){
    const show=q.best.kind==="v2";
    $("vRiskReview").hidden=$("vRiskLabel").hidden=!show;
    $("vRiskReview").innerHTML=show?next.warnings(q.best.p,true):"";
    $("vRiskConsent").checked=false;
    $("rvGo").disabled=show;
    const snapshot=reviewed;
    snapshot.simulating=show && q.best.p.hooks;
    $("vRiskConsent").disabled=snapshot.simulating;
    $("vRiskConsent").onchange=()=>{
      $("rvGo").disabled=snapshot.simulating||!$("vRiskConsent").checked;
    };
    if(snapshot.simulating) {
      $("vRiskReview").insertAdjacentHTML("afterbegin",'<p id="vHookReceipt" class="v-message" role="status">Simulating both token transfers…</p>');
      next.swap(connection,user,q,settings.prio).then(built=>{
        if(reviewed!==snapshot || !$("reviewDialog").open) return;
        const results=built.hookSimulation;
        if(!results) throw Error("Transfer verification unavailable");
        snapshot.simulation=results; snapshot.simulating=false;
        $("vHookReceipt").textContent="Simulation at slot "+results.slot+" spent "+plain(results.spent,q.decIn)+" "+sym(snapshot.from)+" and received "+plain(results.received,q.decOut)+" "+sym(snapshot.to)+".";
        $("vRiskConsent").disabled=false;
      }).catch(e=>{
        if(reviewed===snapshot && $("vHookReceipt")) $("vHookReceipt").textContent=next.reason(e);
      });
    }
  }
  $("rvGo").classList.toggle("danger", q.impact > 0.15);
  $("rvGo").textContent = q.impact > 0.15 ? "Confirm anyway" : "Confirm swap";
  $("reviewDialog").showModal();
};
$("rvGo").onclick = () => {
  if (reviewed?.q.best.kind==="v2" && (reviewed.simulating || !$("vRiskConsent").checked)) return;
  $("reviewDialog").close();
  const r = reviewed; reviewed = null;
  if (!r) return;
  const q = r.q, b = q.best;
  if (user !== r.payer || r.reader !== connection || r.priority !== settings.prio || r.from !== sel.from || r.to !== sel.to) {
    toast("Review again", "The wallet, network settings or token pair changed.", "bad"); return;
  }
  const verb = b.kind === "stake" ? "Stake" : b.kind === "unstake" ? "Unstake" : "Swap";
  run($("swapGo"), `${verb} ${sym(r.from)} → ${sym(r.to)}`, async () => {
    const built=await buildSwap(q,r.stake);
    if (r.simulation && (!built.hookSimulation || built.hookSimulation.spent!==r.simulation.spent ||
        built.hookSimulation.received<r.simulation.received)) throw Error("Hook simulation changed. Review again.");
    return built;
  }, () => { $("swapIn").value = ""; });
};

// slippage
let draftSlip;
function reflectSlip() {
  for (const b of $("slipPresets").querySelectorAll("button")) b.setAttribute("aria-pressed", Number(b.dataset.v) === draftSlip);
  $("slipApply").disabled = !draftSlip;
  $("slipWarn").textContent = !draftSlip ? "Enter 0.01% to 50% using at most two decimal places."
    : draftSlip > 300 ? "High tolerance. A swap can execute at a much worse price."
    : draftSlip < 10 ? "Very low tolerance. Your swap may fail." : "";
  $("slipWarn").className = "sub " + (!draftSlip || draftSlip > 300 ? "warn" : "");
}
$("slipBtn").onclick = () => {
  draftSlip = settings.slip;
  $("slipCustom").value = [10,50,100].includes(draftSlip) ? "" : draftSlip / 100;
  reflectSlip();
  $("slipDialog").showModal();
};
$("slipPresets").onclick = e => {
  const b = e.target.closest("button");
  if (!b) return;
  draftSlip = Number(b.dataset.v); $("slipCustom").value = ""; reflectSlip();
};
$("slipCustom").oninput = e => {
  const bps = parseUnits(e.target.value, 2);
  draftSlip = bps && bps <= 5000n ? Number(bps) : null;
  reflectSlip();
};
$("slipApply").onclick = () => {
  if (!draftSlip) return;
  settings.slip = draftSlip;
  store.set("amm.slip", draftSlip);
  $("slipDialog").close(); render();
};
$("slipCustom").onkeydown = e => { if (e.key === "Enter") $("slipApply").click(); };

// ------------------------------------------------------------------ pool actions

/** A pool by its address: the list is re-read and re-sorted, so a position would name another pool after. */
const poolAt = (a) => (a ? pools.find((p) => p.address.toBase58() === a) : null);

function openManage(k, tab = "dep") {
  if (!poolAt(k)) return;
  sel.manage = k; sel.tab = tab;
  $("depA").value = $("depB").value = $("wdAmt").value = "";
  renderManage();
  $("manageDialog").showModal();
}
$("poolSearch").oninput = renderPools;
$("fAll").onclick = () => { sel.mine = false; renderPools(); };
$("fMine").onclick = () => { sel.mine = true; renderPools(); };
$("poolList").onclick = (e) => {
  const b = e.target.closest("button"); if (!b) return;
  if (b.hasAttribute("data-wallet")) return askWallet();
  if (b.hasAttribute("data-clear")) { $("poolSearch").value = ""; renderPools(); return; }
  if (b.hasAttribute("data-all")) { sel.mine = false; renderPools(); return; }
  if (modern && (b.dataset.vpool || b.dataset.vswap)) {
    const p=next.state.pools.find(x=>key(x.address)===(b.dataset.vpool||b.dataset.vswap));
    if(!p) return;
    if(b.dataset.vpool) return modern.showPosition(p);
    const reverse = (!p.resB && p.resA) || (p.virtB>0n && p.mode===1);
    sel.from=key(reverse?p.mintB:p.mintA); sel.to=key(reverse?p.mintA:p.mintB);
    $("swapIn").value="";location.hash="swap";renderSwap();
    return;
  }
  if (b.dataset.swap) {
    const p = poolAt(b.dataset.swap); if (!p) return;
    if (amm.isCurve(p)) { goToken(key(p.mintA)); return; }
    sel.from = key(p.mintA); sel.to = key(p.mintB); $("swapIn").value = "";
    location.hash = "#swap"; renderSwap();
  }
  if (b.dataset.manage) openManage(b.dataset.manage);
};
function follow(side) {
  const p = poolAt(sel.manage); if (!p || p.shares === 0n) { renderManage(); return; }
  if (side === "A") { const a = parseUnits($("depA").value, p.decA); $("depB").value = a ? plain((a * p.resB + p.resA - 1n) / p.resA, p.decB) : ""; }
  else { const b = parseUnits($("depB").value, p.decB); $("depA").value = b ? plain((b * p.resA + p.resB - 1n) / p.resB, p.decA) : ""; }
  renderManage();
}
$("depA").oninput = () => follow("A");
$("depB").oninput = () => follow("B");
$("depAMax").onclick = () => { const p = poolAt(sel.manage); if (p && user) { $("depA").value = plain(spendable(p, "A"), p.decA); follow("A"); } };
$("depBMax").onclick = () => { const p = poolAt(sel.manage); if (p && user) { $("depB").value = plain(spendable(p, "B"), p.decB); follow("B"); } };
$("wdAmt").oninput = renderManage;
document.querySelectorAll(".pcts button").forEach((b) => b.onclick = () => { const p = poolAt(sel.manage); if (p) { $("wdAmt").value = plain((lpHeld(p) * BigInt(b.dataset.p)) / 100n, 9); renderManage(); } });
$("tabDep").onclick = () => { sel.tab = "dep"; renderManage(); };
$("tabWd").onclick = () => { sel.tab = "wd"; renderManage(); };
$("depGo").onclick = () => {
  const p = poolAt(sel.manage); if (!p) return;
  if (!user) { askWallet(); return; }
  run($("depGo"), `Deposit to ${sym(p.mintA)} / ${sym(p.mintB)}`, async () => {
    const a = parseUnits($("depA").value, p.decA), b = parseUnits($("depB").value, p.decB);
    const q = amm.depositQuote(p, a, b);
    const floor = amm.atLeast(q.shares, settings.slip);
    const fresh = await freshPool(connection, program, p);
    if (!floor || amm.depositQuote(fresh,a,b).shares < floor || (p.shares === 0n && fresh.shares !== 0n)) throw Error("Pool changed. Review the deposit again.");
    return amm.depositTx(program, p, user, a, b, floor, settings.prio);
  }, () => { $("depA").value = $("depB").value = ""; });
};
$("wdGo").onclick = () => {
  const p = poolAt(sel.manage); if (!p) return;
  if (!user) { askWallet(); return; }
  run($("wdGo"), `Withdraw from ${sym(p.mintA)} / ${sym(p.mintB)}`, async () => {
    const s = parseUnits($("wdAmt").value, 9);
    const q = amm.withdrawQuote(p, s);
    const minA = amm.atLeast(q.outA, settings.slip), minB = amm.atLeast(q.outB, settings.slip);
    const fresh = amm.withdrawQuote(await freshPool(connection,program,p), s);
    if ((!minA && !minB) || fresh.outA < minA || fresh.outB < minB) throw Error("Pool changed. Review the withdrawal again.");
    return amm.withdrawTx(program, p, user, s, minA, minB, settings.prio);
  }, () => { $("wdAmt").value = ""; });
};

// ------------------------------------------------------------------ create actions

if (!next.live) {
$("openABtn").onclick = async () => { const m = await choose("First token", open.b || ""); if (!m) return; open.a = m; open.opened = null; await refreshOpenMints(); renderOpen(); };
$("openBBtn").onclick = async () => { const m = await choose("Second token", open.a || ""); if (!m) return; open.b = m; open.opened = null; await refreshOpenMints(); renderOpen(); };
$("openFlip").onclick = () => {
  [open.a, open.b] = [open.b, open.a]; [open.infoA, open.infoB] = [open.infoB, open.infoA];
  const xa = $("openAmtA").value; $("openAmtA").value = $("openAmtB").value; $("openAmtB").value = xa;
  open.opened = null; renderOpen();
};
$("openTiers").onclick = (e) => { const b = e.target.closest("button"); if (b) { open.fee = Number(b.dataset.fee); open.opened = null; renderOpen(); } };
for (const id of ["openAmtA", "openAmtB"]) $(id).oninput = () => renderOpen();
$("openAMax").onclick = () => { const c = tokens.poolable(open.infoA); if (user && c.ok) { $("openAmtA").value = plain(spendableOf(open.a, open.infoA.owner), c.decimals); renderOpen(); } };
$("openBMax").onclick = () => { const c = tokens.poolable(open.infoB); if (user && c.ok) { $("openAmtB").value = plain(spendableOf(open.b, open.infoB.owner), c.decimals); renderOpen(); } };
$("openGo").onclick = async () => {
  if (!user) { askWallet(); return; }
  const ca = tokens.poolable(open.infoA), cb = tokens.poolable(open.infoB);
  const x = parseUnits($("openAmtA").value, ca.decimals), y = parseUnits($("openAmtB").value, cb.decimals);
  const payer = user, a = open.a, b = open.b;
  if (!ca.ok || !cb.ok || !x || !y || !amm.atLeast(amm.firstShares(x, y) - amm.LOCKED, settings.slip)) return;
  if (!open.opened) {
    const ok = await run($("openGo"), "Open the pool", async () => {
      const built = await amm.openPoolTx(connection, program, user, new PublicKey(open.a), new PublicKey(open.b), open.fee, settings.prio);
      open.pending = built.pool; return built;
    }, async () => { open.opened = open.pending; });
    if (!ok) return;
    toast("Pool opened", "Now the first deposit, which sets its price.", "ok");
  }
  if (!open.opened || user !== payer || a !== open.a || b !== open.b ||
      x !== parseUnits($("openAmtA").value,ca.decimals) || y !== parseUnits($("openAmtB").value,cb.decimals)) return;
  const target = open.opened;
  const done = await run($("openGo"), "First deposit", async () => {
    const fresh = await freshPool(connection,program,target);
    if (fresh.shares !== 0n) throw Error("This pool has already been funded. Open Pools and review its current price.");
    return amm.depositTx(program,target,payer,x,y,amm.atLeast(amm.firstShares(x,y) - amm.LOCKED,settings.slip),settings.prio);
  });
  if (done) { open.opened = null; $("openAmtA").value = $("openAmtB").value = ""; renderOpen(); location.hash = "#pools"; }
};



}

// ------------------------------------------------------------------ staking (lSOL)

const stake = { dir: "in", way: null };
const VOTE = cfg.lsol?.vote || "Ht7wK9baFqZe1SPAkQZWbBzrJWuwQvMWjjSozko1Z48t";
/** The AMM's own SOL/lSOL pool (not a launch curve), the deepest. */
const lsolPool = () => pools.filter((p) => !amm.isCurve(p) && [key(p.mintA), key(p.mintB)].sort().join() === [SOL, LSOL].sort().join())
  .sort((x, y) => Number((key(y.mintA) === SOL ? y.resA : y.resB) - (key(x.mintA) === SOL ? x.resA : x.resB)))[0];

/** The ways out of `tokens` of lSOL, each with what it pays and whether it can be taken now. */
function unstakeWays(tokens) {
  if (!stakePool || !tokens) return [];
  const worth = sp.withdrawQuote({ ...stakePool, solWithdrawalFee: { numerator: 0n, denominator: 0n } }, tokens);
  const h = epochHoursLeft(), ways = [];
  const full = sp.stakeWithdrawQuote(stakePool, tokens);
  ways.push({ kind: "delayed", out: full, ok: full >= sp.MIN_DELEGATION,
    title: "Unstake after cooldown", sub: full >= sp.MIN_DELEGATION ? `0.1% fee · ready to claim ${inHours(h)}` : "at least 1.002 lSOL (the network's minimum stake)" });
  const instant = sp.withdrawQuote(stakePool, tokens);
  ways.push({ kind: "reserve", out: instant, ok: instant > 0n && instant <= reserveFree,
    title: "Unstake instantly", sub: instant <= reserveFree ? "0.1% fee · from the reserve, now" : `the reserve has ${reserveSol()} SOL now · refills ${inHours(h)}` });
  const p = lsolPool();
  if (p) {
    const aToB = key(p.mintA) === LSOL, o = amm.poolSwapOut(p, aToB, tokens);
    const disc = worth ? 1 - Number(o) / Number(worth) : 0;
    ways.push({ kind: "pool", out: o, p, aToB, ok: amm.atLeast(o, settings.slip) > 0n, disc,
      title: "Sell now on the market", sub: disc > 0.005 ? `<span class="${disc > 0.03 ? "bad" : "warn"}">${(disc * 100).toFixed(1)}% below lSOL's value</span> · SOL / lSOL pool` : `SOL / lSOL pool, ${p.fee / 100}% fee` });
  }
  return ways;
}
/** The way picked by default: instant if the reserve can pay, else full value, and the market only when it
 * pays about as much. */
function defaultWay(ways) {
  const ok = ways.filter((w) => w.ok);
  const reserve = ok.find((w) => w.kind === "reserve"), pool = ok.find((w) => w.kind === "pool"), delayed = ok.find((w) => w.kind === "delayed");
  if (pool && pool.disc < -0.001) return pool; // the market pays more than lSOL's value
  return reserve || (pool && pool.disc <= 0.005 ? pool : null) || delayed || pool || null;
}

function renderStake() {
  if (!$("view-stake")) return;
  const solUsd = tokens.info(SOL).usd;
  const rate = stakePool ? sp.rate(stakePool) : null;
  $("stRate").textContent = rate ? `${rate.toFixed(6)} SOL` : "–";
  $("stTotal").textContent = stakePool ? `${num(Number(stakePool.totalLamports) / 1e9)} SOL` : "–";
  const h = epochHoursLeft();
  $("stBacking").textContent = stakePool ? `${num(Number(stakePool.totalLamports) / 1e9)} SOL stands behind ${num(Number(stakePool.supply) / 1e9)} lSOL, so 1 lSOL = ${rate.toFixed(4)} SOL.` : "";
  $("stEpochLeft").textContent = h == null ? "about 2 days at most" : `this epoch ends ${inHours(h)}`;
  $("stReserveNow").textContent = stakePool ? `${reserveSol()} SOL now` : "–";
  const p = lsolPool();
  const link = (k) => `<a href="${solscan("account", k)}" target="_blank" rel="noopener">${tokens.short(k)}</a>`;
  const poolPrice = p ? Number(key(p.mintA) === SOL ? p.resA : p.resB) / Number(key(p.mintA) === SOL ? p.resB : p.resA) : null;
  $("stFacts").innerHTML = fact("Validator", link(VOTE)) + fact("Stake pool", cfg.lsol ? link(cfg.lsol.pool) : "–") + fact("lSOL mint", LSOL ? link(LSOL) : "–")
    + fact("Fees", "0% to stake · 1% of rewards · 0.1% to unstake") + fact("Validator commission", "5%")
    + fact("Instant unstake, from the reserve", stakePool ? `${reserveSol()} SOL` : "–")
    + (p ? fact("SOL / lSOL market", `${num(Number(key(p.mintA) === SOL ? p.resA : p.resB) / 1e9)} SOL + ${num(Number(key(p.mintA) === SOL ? p.resB : p.resA) / 1e9)} lSOL · 1 lSOL = ${poolPrice.toFixed(4)} SOL`, rate && poolPrice < rate * 0.99 ? "warn" : "") : "")
    + fact("Rewards", 'only for epochs in which the validator votes. Whether it is voting now: <a href="https://leanclient.app/#node" target="_blank" rel="noopener">leanclient.app/#node</a>');
  const inn = stake.dir === "in";
  $("stTabIn").setAttribute("aria-selected", inn); $("stTabOut").setAttribute("aria-selected", !inn);
  $("stInLab").textContent = inn ? "You stake" : "You unstake";
  $("stInTok").innerHTML = icon(tokens.info(inn ? SOL : LSOL)) + `<span>${inn ? "SOL" : "lSOL"}</span>`;
  $("stOutTok").innerHTML = icon(tokens.info(inn ? LSOL : SOL)) + `<span>${inn ? "lSOL" : "SOL"}</span>`;
  guardIcons($("view-stake"));
  const bal = inn ? spendableOf(SOL, amm.TOKEN) : spendableOf(LSOL, amm.TOKEN);
  $("stBal").textContent = user ? `Balance ${fmt(bal, 9)}` : "";
  const amount = parseUnits($("stIn").value, 9);
  let out = 0n, way = null;
  const ways = !inn && amount ? unstakeWays(amount) : [];
  if (amount && stakePool) {
    if (inn) out = sp.depositQuote(stakePool, amount);
    else {
      way = ways.find((w) => w.kind === stake.way && w.ok) || defaultWay(ways);
      stake.way = way ? way.kind : null;
      out = way ? way.out : 0n;
    }
  }
  $("stWays").hidden = inn || !ways.length;
  $("stWays").innerHTML = ways.map((w) => `<button type="button" data-way="${w.kind}" aria-pressed="${way === w}" ${w.ok ? "" : "disabled"}>
      <span><b>${w.title}</b><small>${w.sub}</small></span><span class="amt2">${w.out ? fmt(w.out, 9, 4) : "–"} SOL</span></button>`).join("");
  $("stOut").value = out ? plain(out, 9) : "";
  $("stOut").dataset.size = $("stOut").value.length > 10 ? "long" : "";
  const usd = (u, lsol) => (solUsd && u ? "≈ " + dollars((Number(u) / 1e9) * solUsd * (lsol ? rate || 1 : 1)) : " ");
  $("stInUsd").textContent = usd(amount, !inn); $("stOutUsd").textContent = usd(out, inn);
  let q = "";
  if (amount && out) {
    if (inn) q = fact("Rate", `1 SOL = ${(1 / (rate || 1)).toFixed(6)} lSOL`) + fact("Route", "Stake pool rate at execution");
    else if (way.kind === "pool") q = fact("Minimum received", `${fmt(amm.atLeast(out, settings.slip), 9)} SOL`);
    else if (way.kind === "delayed") q = fact("You get now", "a stake account of yours, already deactivating") + fact("Claimable", `${inHours(h)}, here or in your wallet`);
  }
  $("stQuote").innerHTML = q;
  const go = $("stGo"); let label, ok = true;
  go.classList.remove("danger");
  if (!user) label = "Connect wallet";
  else if (!stakePool) { label = "Loading lSOL…"; ok = false; }
  else if (!amount) { label = "Enter an amount"; ok = false; }
  else if (amount > bal) { label = `Insufficient ${inn ? "SOL" : "lSOL"}`; ok = false; }
  else if (!out) { label = "Amount too small"; ok = false; }
  else if (inn) label = "Stake";
  else if (way.kind === "delayed") label = `Unstake · claim ${inHours(h)}`;
  else if (way.kind === "reserve") label = "Unstake instantly";
  else { label = way.disc > 0.03 ? `Sell ${(way.disc * 100).toFixed(1)}% below value` : "Sell for SOL"; go.classList.toggle("danger", way.disc > 0.03); }
  go.textContent = label; go.disabled = !ok;
  $("stHalf").parentElement.hidden = !user;
  $("stNote").innerHTML = stakeError ? "The stake pool is unavailable. Retrying shortly."
    : $("stIn").value.trim() && parseUnits($("stIn").value,9) == null ? "Enter a decimal amount with up to 9 decimal places."
    : !inn && way?.kind === "pool" && way.disc > 0.01 ? `Selling on the market now pays ${(way.disc * 100).toFixed(1)}% less than your lSOL is worth. Delayed unstaking currently quotes ${fmt(ways[0].out, 9, 4)} SOL ${inHours(h)}.` : "";
  const held = user ? spendableOf(LSOL, amm.TOKEN) : 0n;
  $("stMine").innerHTML = user ? fact("Your lSOL", `${fmt(held, 9)} lSOL`) + fact("Worth", `${fmt(stakePool ? sp.withdrawQuote({ ...stakePool, solWithdrawalFee: { numerator: 0n, denominator: 0n } }, held) : held, 9)} SOL`) : fact("Your lSOL", "connect a wallet to see it");
  renderUnstakes();
}

function renderUnstakes() {
  const mine = epoch ? unstakes.map((s) => ({ s, status: sp.unstakeStatus(s, epoch.epoch) })).filter((x) => x.status !== "active") : [];
  $("stUnstakesWrap").hidden = !mine.length;
  $("stUnstakes").innerHTML = mine.map(({ s, status }) => `<div><span><b class="num">${fmt(s.lamports, 9, 4)} SOL</b> <small style="color:var(--ink-3)">${tokens.short(s.pubkey)}</small><br><small class="${status === "ready" ? "good" : ""}">${status === "ready" ? "ready to claim" : `unstaking · ready ${inHours(epochHoursLeft())}`}</small></span>
      ${status === "ready" ? `<button type="button" class="go" data-claim="${s.pubkey.toBase58()}">Claim</button>` : ""}</div>`).join("");
}
$("stUnstakes").onclick = (e) => {
  const b = e.target.closest("[data-claim]"); if (!b) return;
  const s = unstakes.find((x) => x.pubkey.toBase58() === b.dataset.claim); if (!s) return;
  run(b, `Claim ${fmt(s.lamports, 9, 4)} SOL`, () => sp.claimTx(user, s.pubkey, s.lamports, settings.prio));
};
$("stWays").onclick = (e) => { const b = e.target.closest("[data-way]"); if (!b || b.disabled) return; stake.way = b.dataset.way; renderStake(); };

$("stTabIn").onclick = () => { stake.dir = "in"; $("stIn").value = ""; renderStake(); };
$("stTabOut").onclick = () => { stake.dir = "out"; $("stIn").value = ""; renderStake(); };
$("stIn").oninput = renderStake;
const stakeFraction = (n, d) => { if (!user) { askWallet(); return; } const bal = stake.dir === "in" ? spendableOf(SOL, amm.TOKEN) : spendableOf(LSOL, amm.TOKEN); $("stIn").value = plain((bal * n) / d, 9); renderStake(); };
$("stHalf").onclick = () => stakeFraction(1n, 2n);
$("stMax").onclick = () => stakeFraction(1n, 1n);
$("stGo").onclick = () => {
  if (!user) { askWallet(); return; }
  const amount = parseUnits($("stIn").value, 9);
  if (!amount || !stakePool) return;
  if (stake.dir === "in") { run($("stGo"), `Stake ${fmt(amount, 9)} SOL`, () => sp.stakeTx(stakePool, user, amount, settings.prio), () => { $("stIn").value = ""; }); return; }
  const ways = unstakeWays(amount), w = ways.find((x) => x.kind === stake.way && x.ok) || defaultWay(ways);
  if (!w) return;
  const label = w.kind === "delayed" ? `Unstake ${fmt(amount, 9)} lSOL` : w.kind === "reserve" ? `Unstake ${fmt(amount, 9)} lSOL instantly` : `Sell ${fmt(amount, 9)} lSOL`;
  run($("stGo"), label, async () => w.kind === "delayed" ? sp.delayedUnstakeTx(stakePool, user, new PublicKey(VOTE), amount, stakeRent || await connection.getMinimumBalanceForRentExemption(sp.STAKE_ACCOUNT_SIZE), settings.prio)
    : w.kind === "reserve" ? sp.unstakeTx(stakePool, user, amount, settings.prio)
    : buildSwap({amount,min:amm.atLeast(w.out,settings.slip),best:{kind:"amm",p:w.p,aToB:w.aToB}}, null),
  () => { $("stIn").value = ""; if (w.kind === "delayed") toast("Unstaking", `Your SOL is claimable ${inHours(epochHoursLeft())}, under “Your unstakes” on this page, or from your wallet's staking view.`, "ok"); });
};


// ------------------------------------------------------------------ the launch feed

const feed = { sort: "new" };
const ago = (t) => { if (!t) return ""; const s = Math.max(0, Date.now() / 1000 - t); return s < 60 ? "just now" : s < 3600 ? `${Math.floor(s / 60)}m ago` : s < 86400 ? `${Math.floor(s / 3600)}h ago` : `${Math.floor(s / 86400)}d ago`; };
// These are on-chain markets matching the launch shape. They do not establish
// which website the creator used or whether a specific position is locked.
function v2Markets() {
  return next.state.pools.filter(p=>p.liquidity && !p.impaired && !p.blocked &&
    p.virtB>0n && p.decA===6 && p.mode===1 && p.byTime && !p.infoA.mintAuthority &&
    p.progA.equals(amm.TOKEN) && p.progB.equals(amm.TOKEN) && !p.adjustable);
}
function v2Market(mint) {
  const id=new URLSearchParams(location.search).get("pool");
  const matching=v2Markets().filter(p=>key(p.mintA)===mint);
  if (id) return matching.find(p=>key(p.address)===id);
  // A token may have several curves against unrelated quotes. Never order
  // unrelated reserve units or replace a v1 market with a new quote mint.
  return !tokenPool(mint) && matching.length===1?matching[0]:null;
}
function marketValue(p) {
  const u=key(p.mintB)===LSOL?lsolUsd():tokens.info(p.mintB).usd;
  const spot=Number(p.resB+p.virtB)/Number(p.resA+p.virtA)*10**(p.decA-p.decB);
  const price=Number.isFinite(spot*u) && u>0?spot*u:null;
  const cap=price && p.infoA.supply?price * Number(p.infoA.supply)/10**p.decA:null;
  return {price,cap,spot};
}
function v2MarketCard(p) {
  const t=tokens.info(p.mintA), {cap,spot}=marketValue(p);
  return `<button class="lcard" data-trade="${key(p.mintA)}" data-market="${key(p.address)}" type="button">
    <div class="top">${icon(t)}<span class="nm"><b>${esc(sym(p.mintA))}</b><small>${tokens.short(p.mintA)}</small></span></div>
    <div class="row3"><span>${cap?"Supply × price":"Price"}</span><b>${cap?dollars(cap):num(spot)+" "+esc(sym(p.mintB))}</b></div>
    <div class="row3"><span>V2 · ${p.active?next.pct(p.rate):"Scheduled"}</span><span>${fmt(p.resB,p.decB,3)} ${esc(sym(p.mintB))}</span></div>
  </button>`;
}
function renderV2Market(p) {
  const {price,cap,spot}=marketValue(p);
  const unit=sym(p.mintB),quote=key(p.mintB);
  if (![sel.from,sel.to].includes(quote) && !$("swapIn").value && [sel.from,sel.to].includes(tk.mint)) setTradeSide(sel.to===tk.mint);
  tk.chart?.remove(); tk.chart=tk.series=null;
  $("tkBond").hidden=true;
  $("tkPrice").textContent=price?usdFmt(price):num(spot)+" "+unit;
  $("tkChange").textContent=p.active?"V2 · current pool price":"V2 · scheduled market";
  $("tkPx").textContent=price?usdFmt(price):num(spot)+" "+unit;
  $("tkMcap").textContent=cap?dollars(cap):"–";
  $("tkLiq").textContent=plain(p.resB,p.decB);
  $("tkLiq").previousElementSibling.textContent=unit+" in pool";
  $("tkTrades").textContent="–";
  $("chart").innerHTML=`<div class="v-snapshot"><h3>Current pool</h3>
    <div class="facts">${fact("Pool",`<a class="address" target="_blank" rel="noopener" href="${solscan("account",key(p.address))}">${key(p.address)}</a>`)}
      ${fact("Tokens held",plain(p.resA,p.decA)+" "+esc(sym(p.mintA)))}
      ${fact("Quote mint",`<a class="address" target="_blank" rel="noopener" href="${solscan("account",quote)}">${quote}</a>`)}
      ${fact("Real reserve",plain(p.resB,p.decB)+" "+esc(unit))}
      ${fact("Virtual quote",plain(p.virtB,p.decB)+" "+esc(unit))}
      ${fact("Virtual tokens",plain(p.virtA,p.decA))}
      ${fact("Swap fee",next.pct(p.rate))}
      ${p.active?"":fact("Trading opens",esc(new Date(Number(p.activation)*1000).toLocaleString()))}</div>
    <p class="sub">Buy with ${esc(unit)}. ${quote===LSOL?'<a href="#stake">Stake SOL to get lSOL →</a>':"Review the full quote mint before swapping."}</p>
    <p class="sub">Only real reserves can be paid to sellers. V2 trade history is unavailable.</p>
    <p class="sub"><a href="#swap">Compare all routes →</a></p>
  </div>`;
  $("tkTradeRows").innerHTML='<tr><td colspan="6">V2 trade history is unavailable.</td></tr>';
}

function launchCard(p) {
  const t = tokens.info(p.mintA), c = curveState(p) || {};
  const mcap = p.mcap ?? c.mcap, progress = p.progress ?? c.progress ?? 0;
  const img = tokens.iconOf(t) ? `<img alt="" src="${esc(tokens.iconOf(t))}" loading="lazy" referrerpolicy="no-referrer">` : `<span class="ph">${esc((t.symbol || "?").slice(0, 1))}</span>`;
  return `<button type="button" class="lcard" data-trade="${esc(key(p.mintA))}">
    <div class="top">${img}<span class="nm"><b>${esc(t.symbol || tokens.short(p.mintA))}</b><small>${esc(t.name || "")}</small></span></div>
    <div class="row3"><span>market cap</span><b>${mcap ? dollars(mcap) : "–"}</b></div>
    <div class="prog"><span style="width:${Math.min(100, progress * 100).toFixed(1)}%"></span></div>
    <div class="row3"><span>${progress >= 1 ? '<span class="badge-l done" style="margin:0">bonded</span>' : `${(Math.min(1, progress) * 100).toFixed(1)}% to bonded`}</span><span>${p.trades != null ? `${p.trades} trades · ` : ""}${ago(p.created)}</span></div>
  </button>`;
}
function renderFeed() {
  const markets=v2Markets();
  if (modern) {
    $("vMarkets").hidden=!markets.length;
    $("vMarketFeed").innerHTML=markets.map(v2MarketCard).join("");
    guardIcons($("vMarketFeed"));
  }
  const curves = pools.filter((p) => amm.isCurve(p) && key(p.mintB) === LSOL);
  const byNew = [...curves].sort((a, b) => (b.created || 0) - (a.created || 0));
  const byTop = [...curves].sort((a, b) => (b.mcap || 0) - (a.mcap || 0));
  $("lfNew").setAttribute("aria-pressed", feed.sort === "new"); $("lfTop").setAttribute("aria-pressed", feed.sort === "top");
  const list = feed.sort === "new" ? byNew : byTop;
  $("launchFeed").innerHTML = list.length ? list.map(launchCard).join("") : `<div class="empty-state">${readError ? "Launch data unavailable. Retrying…" : loadedOnce ? "No launches yet." : "Loading launches…"}</div>`;
  $("swapStrip").hidden = !byTop.length && !markets.length;
  $("stripFeed").innerHTML = [...markets.slice(0,4).map(v2MarketCard),...byTop.slice(0,4).map(launchCard)].slice(0,4).join("");
  for (const root of [$("launchFeed"), $("stripFeed")]) for (const img of root.querySelectorAll(".top img")) img.onerror = () => { img.outerHTML = `<span class="ph">?</span>`; };
}
for (const id of ["launchFeed", "stripFeed", ...(next.live?["vMarketFeed"]:[])]) $(id).onclick = (e) => {
  const b = e.target.closest("[data-trade]"); if (!b) return;
  goToken(b.dataset.trade,b.dataset.market);
};
$("lfNew").onclick = () => { feed.sort = "new"; renderFeed(); };
$("lfTop").onclick = () => { feed.sort = "top"; renderFeed(); };
// a shared link to a token: ?t=<mint> opens the swap from SOL to it
{
  const t = new URLSearchParams(location.search).get("t");
  if (t && tokens.isAddress(t) && t !== SOL) { sel.from = SOL; sel.to = t; }
}


// ------------------------------------------------------------------ token pages (?t=<mint>#token)

const tk = { epochId:0, mint: null, kind: "mcap", interval: 300, chart: null, series: null, meta: new Map(), candles: [] };
const swapHome = { parent: null, next: null };
/** The swap card lives under the swap tab; on a token page it moves beside the chart. */
function placeSwapCard(onToken) {
  const card = $("swapCard");
  if (!swapHome.parent) { swapHome.parent = card.parentNode; swapHome.next = card.nextSibling; }
  if (onToken && card.parentNode !== $("tokenSwapSlot")) $("tokenSwapSlot").append(card);
  if (!onToken && card.parentNode !== swapHome.parent) swapHome.parent.insertBefore(card, swapHome.next);
}
function goToken(mint,pool) {
  history.pushState(null, "", `?t=${mint}${pool?"&pool="+pool:""}#token`);
  showView();
}
addEventListener("popstate", showView);
const tokenPool = (mint) => pools.filter((p) => key(p.mintA) === mint || key(p.mintB) === mint)
  .sort((a, b) => Number(amm.isCurve(b)) - Number(amm.isCurve(a)) || (b.tvl || 0) - (a.tvl || 0))[0];
const lsolUsd = () => tokens.info(LSOL).usd || (tokens.info(SOL).usd && stakePool ? tokens.info(SOL).usd * sp.rate(stakePool) : null);

/** The token's Metaplex metadata: its URI's JSON (description, links), read once. */
async function tokenMeta(mint) {
  if (tk.meta.has(mint)) return tk.meta.get(mint);
  let meta = {};
  try {
    const [md] = PublicKey.findProgramAddressSync([Buffer.from("metadata"), amm.METADATA_PROGRAM.toBuffer(), new PublicKey(mint).toBuffer()], amm.METADATA_PROGRAM);
    const acc = await connection.getAccountInfo(md);
    if (acc) {
      const b = acc.data; let o = 65;
      const str = () => { const n = b.readUInt32LE(o); const t = b.subarray(o + 4, o + 4 + n).toString("utf8").replace(/\0+$/, ""); o += 4 + n; return t; };
      const name = str(), symbol = str(), uri = str();
      meta = { name, symbol, uri };
      // (fetched only from our own hosts or for a verified token: anyone's server would see who looked)
      const t = tokens.info(mint);
      if (/^https:\/\//.test(uri) && (t.verified || t.trusted || tokens.ours(uri.replace("https://ipfs.io/ipfs/", "https://gateway.pinata.cloud/ipfs/")))) {
        const j = await (await fetch(uri.replace("https://ipfs.io/ipfs/", "https://gateway.pinata.cloud/ipfs/"), { signal: AbortSignal.timeout(8000) })).json();
        meta = { ...meta, ...j };
      }
    }
  } catch {}
  tk.meta.set(mint, meta);
  return meta;
}

function setTradeSide(buy) {
  if (!tk.mint) return;
  const market=v2Market(tk.mint),base=market?key(market.mintB):SOL;
  if (buy) { sel.from = base; sel.to = tk.mint; } else { sel.from = tk.mint; sel.to = base; }
  $("tkBuy").setAttribute("aria-pressed", buy); $("tkSell").setAttribute("aria-pressed", !buy);
  $("swapIn").value = ""; renderSwap();
}
$("tkBuy").onclick = () => setTradeSide(true);
$("tkSell").onclick = () => setTradeSide(false);

async function openToken(mint) {
  if (!mint) return;
  const market=v2Market(mint),base=market?key(market.mintB):SOL;
  const first = tk.mint !== mint || !([sel.from,sel.to].includes(mint) && [sel.from,sel.to].includes(base));
  tk.mint = mint;
  if (first) { setTradeSide(true); tk.candles = []; if (tk.series) tk.series.setData([]); $("tkTradeRows").innerHTML = `<tr><td colspan="6" style="color:var(--ink-3)">Loading…</td></tr>`; scrollTo({ top: 0 }); }
  await tokens.lookup([mint]).catch(() => {});
  renderTokenHead();
  tokenMeta(mint).then(() => renderTokenHead());
  await refreshToken();

}

function renderTokenHead() {
  const mint = tk.mint, t = tokens.info(mint), m = tk.meta.get(mint) || {}, p = v2Market(mint)?null:tokenPool(mint);
  const sym_ = t.symbol || m.symbol || tokens.short(mint), name = t.name || m.name || "";
  const img = tokens.iconOf(t) || tokens.iconOf(t, m.image);
  const c = p ? curveState(p) : null, progress = p?.progress ?? c?.progress;
  const links = [["website", m.website || m.external_url, "Website"], ["twitter", m.twitter || m.extensions?.twitter, "X"], ["telegram", m.telegram || m.extensions?.telegram, "Telegram"]]
    .filter(([, u]) => u && /^https:\/\//.test(u)).map(([, u, l]) => `<a href="${esc(u)}" target="_blank" rel="noopener">${l} ↗</a>`).join("");
  $("tkHead").innerHTML = `${img ? `<img alt="" src="${esc(img)}" referrerpolicy="no-referrer">` : `<span class="ph">${esc(sym_.slice(0, 1))}</span>`}
    <div style="min-width:0"><h1>${esc(name || sym_)} ${p && amm.isCurve(p) ? `<span class="badge-l${progress >= 1 ? " done" : ""}">${progress >= 1 ? "bonded" : "launch"}</span>` : ""}</h1>
      <div class="sub2"><b style="color:var(--on)">${esc(sym_)}</b>${links}<a href="${solscan("token", mint)}" target="_blank" rel="noopener">Solscan ↗</a>
      <button type="button" class="copyaddr" id="tkCopy" title="Copy the mint address">${tokens.short(mint)} · Copy</button></div></div>`;
  const im = $("tkHead").querySelector("img"); if (im) im.onerror = () => { im.outerHTML = `<span class="ph">${esc(sym_.slice(0, 1))}</span>`; };
  $("tkCopy").onclick = async () => { try { await navigator.clipboard.writeText(mint); $("tkCopy").textContent = "Copied"; } catch { $("tkCopy").textContent = mint; } };
  const desc = m.description;
  $("tkAbout").hidden = !desc;
  if (desc) $("tkAbout").innerHTML = `<h3>About</h3><p style="margin:0;color:var(--ink-2);white-space:pre-wrap;overflow-wrap:anywhere">${esc(desc)}</p>`;
  if (!$("view-token").hidden) document.title = `${sym_} · Lean AMM`;
}

/** USD per whole token, from a price in B (lSOL) per A's smallest unit. */
const toUsd = (p, priceRaw) => { const u = lsolUsd(); return u ? priceRaw * 10 ** (p.decA - p.decB) * u : null; };
const usdFmt = (x) => (x == null ? "–" : x >= 1 ? "$" + x.toLocaleString("en-US", { maximumFractionDigits: 2 }) : "$" + x.toPrecision(3));

async function refreshToken() {
  const mint = tk.mint, p = tokenPool(mint);
  const epochId = ++tk.epochId;
  const market=v2Market(mint);
  $("chart").classList.toggle("market-v2",!!market);
  $("ckInt").parentElement.hidden=!!market;
  if (market) return renderV2Market(market);
  $("tkLiq").previousElementSibling.textContent="lSOL in curve";
  const requested=new URLSearchParams(location.search).get("pool");
  if (!p || requested) {
    tk.chart?.remove(); tk.chart = tk.series = null;
    $("chart").innerHTML = '<div class="chart-empty">' + (!loadedOnce ? "Looking for this market…" : requested?"This v2 market is unavailable. Check the pool address.":"No pool trades this token here yet.") + '</div>';
    for (const id of ["tkPrice","tkChange","tkMcap","tkPx","tkLiq","tkTrades"]) $(id).textContent = "–";
    $("tkBond").hidden = true;
    return;
  }
  const aIsToken = key(p.mintA) === mint;
  const c = curveState(p);
  const supplyWhole = c ? c.supply / 10 ** p.decA : null;
  const [chart, trades] = await Promise.all([
    fetch(`${API}/chart?pool=${p.address.toBase58()}&interval=${tk.interval}`).then((r) => r.json()).catch(() => null),
    fetch(`${API}/trades?pool=${p.address.toBase58()}&limit=40`).then((r) => r.json()).catch(() => null),
  ]);
  if (epochId !== tk.epochId || tk.mint !== mint || $("view-token").hidden) return;
  // price now, from the pool as it stands
  const eb = Number(p.resB + (p.virtB ?? 0n)), ea = Number(p.resA + (p.virtA ?? 0n));
  const nowRaw = aIsToken ? eb / ea : ea / eb;
  const nowUsd = aIsToken ? toUsd(p, nowRaw) : null;
  // the newest price: the last trade's, if it is newer than the pool as last read
  const lastTrade = trades?.trades?.[0];
  const pxRaw = lastTrade?.price != null && aIsToken ? lastTrade.price : nowRaw;
  const pxUsd = aIsToken ? toUsd(p, pxRaw) : null;
  const mcap = pxUsd && supplyWhole ? pxUsd * supplyWhole : p.mcap;
  $("tkMcap").textContent = mcap ? dollars(mcap) : "–";
  $("tkPx").textContent = usdFmt(pxUsd ?? nowUsd);
  $("tkLiq").textContent = `${num(Number(key(p.mintB) === LSOL ? p.resB : p.resA) / 1e9)}`;
  $("tkTrades").textContent = p.trades24h ?? "–";
  // bonding progress
  if (amm.isCurve(p)) {
    const prog = p.progress ?? c?.progress ?? 0;
    const need = (Math.sqrt(7) - 1) * Number(p.virtB) / 1e9;
    $("tkBond").hidden = false;
    $("tkBond").innerHTML = `<div class="row3" style="display:flex;justify-content:space-between"><h3 style="margin:0">${prog >= 1 ? "Bonded" : "Bonding curve"}</h3><b>${(Math.min(1, prog) * 100).toFixed(1)}%</b></div>
      <div class="bar"><span class="${prog >= 1 ? "done" : ""}" style="width:${Math.min(100, prog * 100).toFixed(1)}%"></span></div>
      <div style="font-size:13px;color:var(--ink-3)">${prog >= 1 ? "Past $35,000 at the initial lSOL price. The curve continues." : `${num(Number(p.resB) / 1e9)} of ${num(need)} lSOL in · the bonding point is about 62% of supply sold, or $35,000 at the initial lSOL price.`}</div>`;
  } else $("tkBond").hidden = true;
  // chart
  if (Array.isArray(chart?.candles)) {
    const scale = (raw) => { const u = toUsd(p, aIsToken ? raw : 1 / raw); return u == null ? null : tk.kind === "mcap" && supplyWhole ? u * supplyWhole : u; };
    let data = chart.candles.map((k) => ({ time: k.time, open: scale(k.open), high: scale(Math.max(k.high, k.low)), low: scale(Math.min(k.high, k.low)), close: scale(k.close) }));
    if (!aIsToken) data = data.map((d) => ({ ...d, high: Math.max(d.high, d.low), low: Math.min(d.high, d.low) }));
    if (chart.first && chart.first.time && (!data.length || data[0].time > chart.first.time)) {
      const f = scale(chart.first.price), at = Math.floor(chart.first.time / tk.interval) * tk.interval;
      if (!data.length || data[0].time > at) data.unshift({ time: at, open: f, high: f, low: f, close: f });
    }
    data = data.filter((d) => d.close != null);
    drawChart(data);
    const firstPx = data[0]?.open, lastPx = data[data.length - 1]?.close;
    const ch = firstPx && lastPx ? lastPx / firstPx - 1 : null;
    $("tkPrice").textContent = tk.kind === "mcap" ? (mcap ? dollars(mcap) : "–") : usdFmt(pxUsd ?? nowUsd);
    $("tkChange").innerHTML = ch == null ? "&nbsp;" : `<span class="${ch >= 0 ? "good" : "bad"}">${ch >= 0 ? "+" : ""}${(ch * 100).toFixed(1)}%</span> <span style="color:var(--ink-3)">since launch</span>`;
  } else {
    tk.chart?.remove(); tk.chart = tk.series = null;
    $("chart").innerHTML = '<div class="chart-empty">Chart unavailable. Retrying shortly.</div>';
    $("tkPrice").textContent = "–"; $("tkChange").textContent = "";
  }
  // trades
  if (Array.isArray(trades?.trades)) {
    const dec = p.decA;
    $("tkTradeRows").innerHTML = trades.trades.length ? trades.trades.map((x) => {
      const buy = x.side === "buy";
      const lsol = buy ? x.in : x.out, toks = buy ? x.out : x.in;
      return `<tr><td>${ago(x.t)}</td><td class="${buy ? "buy" : "sell"}">${buy ? "Buy" : "Sell"}</td>
        <td class="r">${lsol ? num(Number(lsol) / 1e9) : "–"}</td><td class="r">${toks ? num(Number(toks) / 10 ** dec) : "–"}</td>
        <td class="r"><a href="${esc(solscan("account",x.user))}" target="_blank" rel="noopener">${esc(tokens.short(String(x.user)))}</a></td>
        <td class="r"><a href="${esc(solscan("tx",x.sig))}" target="_blank" rel="noopener">${x.sig ? esc(String(x.sig).slice(0, 6)) + "…" : ""}</a></td></tr>`;
    }).join("") : `<tr><td colspan="6" style="color:var(--ink-3)">No trades yet.</td></tr>`;
  } else $("tkTradeRows").innerHTML = '<tr><td colspan="6">Recent trades unavailable. Retrying shortly.</td></tr>';
}

function chartColors() {
  const cs = getComputedStyle(document.documentElement);
  const v = (n) => cs.getPropertyValue(n).trim();
  return { bg: v("--paper"), text: v("--ink-3"), grid: v("--paper-2"), up: v("--ok") || "#00a86b", down: v("--bad") || "#e5484d", line: v("--paper-3") };
}
function drawChart(data) {
  const el = $("chart");
  if (!data.length) { tk.chart?.remove(); tk.chart = null; tk.series = null; el.innerHTML = `<div class="chart-empty">No trades yet. The chart starts with the first one.</div>`; return; }
  if (!tk.chart) {
    el.innerHTML = "";
    const c = chartColors();
    tk.chart = createChart(el, {
      autoSize: true, height: 380,
      layout: { background: { color: c.bg }, textColor: c.text, fontFamily: "Instrument Sans, system-ui, sans-serif" },
      grid: { vertLines: { color: c.grid }, horzLines: { color: c.grid } },
      rightPriceScale: { borderColor: c.line }, timeScale: { borderColor: c.line, timeVisible: true, secondsVisible: false },
      crosshair: { mode: CrosshairMode.Normal },
    });
    tk.series = tk.chart.addCandlestickSeries({
      upColor: c.up, downColor: c.down, borderUpColor: c.up, borderDownColor: c.down, wickUpColor: c.up, wickDownColor: c.down,
      priceFormat: { type: "custom", formatter: (x) => (x >= 1000 ? "$" + (x >= 1e6 ? (x / 1e6).toFixed(2) + "M" : (x / 1e3).toFixed(1) + "K") : x >= 1 ? "$" + x.toFixed(2) : "$" + x.toPrecision(3)), minMove: 1e-12 },
    });
  }
  tk.series.setData(data);
  tk.chart.timeScale().fitContent();
}
// a new theme: the chart is drawn again in its colours
new MutationObserver(() => { if (tk.chart) { tk.chart.remove(); tk.chart = null; tk.series = null; if (tk.mint && !$("view-token").hidden) refreshToken(); } }).observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme"] });
$("ckMcap").onclick = () => { tk.kind = "mcap"; $("ckMcap").setAttribute("aria-pressed", true); $("ckPrice").setAttribute("aria-pressed", false); refreshToken(); };
$("ckPrice").onclick = () => { tk.kind = "price"; $("ckMcap").setAttribute("aria-pressed", false); $("ckPrice").setAttribute("aria-pressed", true); refreshToken(); };
$("ckInt").onclick = (e) => { const b = e.target.closest("button"); if (!b) return; tk.interval = Number(b.dataset.i); for (const x of $("ckInt").querySelectorAll("button")) x.setAttribute("aria-pressed", x === b); refreshToken(); };

// ------------------------------------------------------------------ launches

const SQRT7 = Math.sqrt(7);
/** Where a launch curve stands: its token's supply (from the curve: virtual·supply = (real + virtual)·left),
 * market cap in dollars, and progress from the first price to seven times it (bonded). */
function curveState(p) {
  if (!amm.isCurve(p) || !(p.virtB > 0n)) return null;
  const eb = p.resB + p.virtB;
  const supply = Number(eb) * Number(p.resA) / Number(p.virtB);
  const priceB = Number(eb) / Number(p.resA) * 10 ** (p.decA - p.decB); // B per whole token
  const bUsd = tokens.info(p.mintB).usd || (key(p.mintB) === LSOL && stakePool && tokens.info(SOL).usd ? tokens.info(SOL).usd * sp.rate(stakePool) : null);
  const mcap = bUsd ? priceB * (supply / 10 ** p.decA) * bUsd : null;
  return { supply, mcap, progress: Number(p.resB) / ((SQRT7 - 1) * Number(p.virtB)) };
}

const LAUNCH = { supply: 1_000_000_000_000_000n, decimals: 6, startUsd: 5000 };
let launchImage = null; // a data URL, 512 px

/** The image chosen, drawn into a 512-pixel square (cropped to fill), as a data URL. */
async function squareImage(file) {
  if (file.type === "image/gif" && file.size <= 900_000) return new Promise((r, j) => { const f = new FileReader(); f.onload = () => r(f.result); f.onerror = j; f.readAsDataURL(file); });
  const img = await createImageBitmap(file);
  const n = Math.min(img.width, img.height), c = document.createElement("canvas");
  c.width = c.height = 512;
  c.getContext("2d").drawImage(img, (img.width - n) / 2, (img.height - n) / 2, n, n, 0, 0, 512, 512);
  const webp = c.toDataURL("image/webp", 0.9);
  return webp.startsWith("data:image/webp") ? webp : c.toDataURL("image/png");
}

/** The virtual reserve for a $5,000 start: that much lSOL at today's SOL price and lSOL's rate. */
function startReserve() {
  const solUsd = tokens.info(SOL).usd;
  if (!solUsd || !stakePool) return null;
  return BigInt(Math.round((LAUNCH.startUsd / solUsd / sp.rate(stakePool)) * 1e9));
}

function launchFields() {
  const v = (id) => $(id).value.trim();
  return { name: v("lName"), symbol: v("lSymbol").replace(/\s/g, ""), description: v("lDesc"), website: v("lWeb"), twitter: v("lX"), telegram: v("lTg") };
}

function renderLaunch() {
  if (pad) return pad.render();
  const f = launchFields(), virt = startReserve();
  const buy = parseUnits($("lBuy").value, 9);
  $("lBuyBal").textContent = user ? `Balance ${fmt(spendableOf(SOL, amm.TOKEN), 9)}` : "";
  let facts = "";
  if (virt) {
    facts += fact("Virtual reserve (no one deposits it)", `${fmt(virt, 9, 2)} lSOL ≈ $5,000`);
    if (buy && stakePool) {
      const lsol = sp.depositQuote(stakePool, buy);
      const spend = lsol - lsol / 1000n;
      const out = amm.swapOut(virt, LAUNCH.supply, spend, 0);
      $("lBuyOut").textContent = `≈ ${(Number(out) / Number(LAUNCH.supply) * 100).toFixed(2)}% of the supply`;
    } else $("lBuyOut").innerHTML = "&nbsp;";
  }
  facts += fact("Rent, paid once", "≈ 0.01 SOL");
  $("lFacts").innerHTML = facts;
  const go = $("lGo");
  const ready = launchImage && f.name && f.symbol;
  const bad = [f.website, f.twitter, f.telegram].some((u) => u && !/^https:\/\/\S+$/.test(u));
  let label = "Launch", ok = true;
  if (!user) label = "Connect wallet";
  else if (!cfg.launches) { label = "Launches open soon"; ok = false; }
  else if ($("lBuy").value.trim() && buy === null) { label = "Check the optional SOL amount"; ok = false; }
  else if (!stakePool) { label = "Waiting for lSOL data"; ok = false; }
  else if (!virt) { label = "Waiting for the SOL price"; ok = false; }
  else if (!launchImage) { label = "Add an image"; ok = false; }
  else if (!f.name || !f.symbol) { label = "Name and ticker"; ok = false; }
  else if (bad) { label = "Links must start with https://"; ok = false; }
  else if (buy && buy > spendableOf(SOL, amm.TOKEN)) { label = "Insufficient SOL"; ok = false; }
  else if (buy) label = `Launch and buy ${fmt(buy, 9)} SOL`;
  go.textContent = label; go.disabled = !ok || (user && !ready);
  $("lNote").textContent = !cfg.launches ? "The program upgrade that adds launches is on its way: everything else here works." : "";
}

async function setLaunchImage(file) {
  if (!file) return;
  try {
    launchImage = await squareImage(file);
    $("lPreview").outerHTML = `<img id="lPreview" alt="" src="${launchImage}">`;
  } catch { toast("That image couldn't be read", "Try a PNG or JPEG.", "bad"); }
  renderLaunch();
}
$("lImage").onchange = (e) => setLaunchImage(e.target.files[0]);
$("lDrop").ondragover = (e) => { e.preventDefault(); $("lDrop").classList.add("over"); };
$("lDrop").ondragleave = () => $("lDrop").classList.remove("over");
$("lDrop").ondrop = (e) => { e.preventDefault(); $("lDrop").classList.remove("over"); setLaunchImage(e.dataTransfer.files[0]); };
for (const id of ["lName", "lSymbol", "lDesc", "lWeb", "lX", "lTg", ...(next.live?[]:["lBuy"])]) $(id).oninput = renderLaunch;

$("lGo").onclick = async () => {
  if(pad) return pad.start();
  if (!user) { askWallet(); return; }
  const f = launchFields(), virt = startReserve(), buy = parseUnits($("lBuy").value, 9);
  let mint = null;
  const payer = user;
  const ok = await run($("lGo"), `Launch ${f.symbol}`, async () => {
    const r = await fetch(API + "/metadata", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ ...f, image: launchImage }) });
    const m = await r.json();
    if (!r.ok) throw new Error(m.error || `metadata upload failed (${r.status})`);
    const built = await amm.launchTx(connection, program, user, { name: f.name, symbol: f.symbol, uri: m.uri, supply: LAUNCH.supply, decimals: LAUNCH.decimals, quote: stakePool.mint, virtB: virt }, settings.prio);
    mint = built.pool.mintA.toBase58();
    tokens.remember({ mint, symbol: f.symbol, name: f.name, icon: m.image, decimals: LAUNCH.decimals, verified: false, trusted: false, tokenProgram: amm.TOKEN.toBase58() });
    launched = built.pool;
    return built;
  });
  if (!ok) return;
  if (buy && launched && user && payer === user) {
    const current = launched, payer = user;
    await run($("lGo"), "Buy " + f.symbol, async () => {
      await loadStakePool();
      const q = sp.buyQuote(stakePool, current, buy);
      const min = amm.atLeast(q.out, settings.slip);
      if (!min) throw Error("This amount is too small.");
      return sp.buyTx(program, stakePool, current, payer, buy, min, settings.prio);
    });
  }
  launchImage = null;
  for (const id of ["lName", "lSymbol", "lDesc", "lWeb", "lX", "lTg", "lBuy"]) $(id).value = "";
  $("lPreview").outerHTML = `<span class="ph" id="lPreview">+</span>`;
  render(); goToken(mint);
  toast(`${f.symbol} is live`, "Share this page to open the market.", "ok");
};
let launched = null;

// ------------------------------------------------------------------ chrome: wallet, settings, theme, dialogs

$("connect").onclick = async () => {
  if (user) { try { await wallet.features["standard:disconnect"]?.disconnect(); } catch {} wallet = account = user = null; store.set("amm.wallet", ""); onWallet(); return; }
  askWallet();
};
for (const d of document.querySelectorAll("dialog")) {
  d.setAttribute("aria-label", d.querySelector("h3")?.textContent || "Dialog");
  d.addEventListener("close", () => { if (d.contains($("toasts"))) document.body.append($("toasts")); });
  d.addEventListener("click", (e) => { if (e.target === d || e.target.closest("[data-close]")) d.close(); });
}
$("settings").onclick = () => { $("setRpc").value = settings.rpc; $("setPrio").value = settings.prio; $("settingsDialog").showModal(); };
$("setSave").onclick = () => {
  const rpc = $("setRpc").value.trim(), fee = $("setPrio").value.trim();
  const error = rpc && !validReader(rpc) ? "Enter an HTTPS address without embedded login details, or leave the field empty."
    : !/^\d+$/.test(fee) || !Number.isSafeInteger(Number(fee)) ? "Use a whole, non-negative priority fee." : "";
  $("setError").hidden = !error;
  $("setError").textContent = error;
  if (error) return;
  const changed = rpc !== settings.rpc;
  settings.rpc = rpc;
  settings.prio = Number(fee);
  store.set("amm.rpc2", settings.rpc); store.set("amm.prio", settings.prio);
  if (changed) {
    next.clear();
    connection = new Connection(rpcUrl(), "confirmed");
    pools = []; stakePool = null; reserveFree = 0n; epoch = null; unstakes = [];
    held = null; loadedOnce = false; balances = {sol:0n,tokens:new Map()};
    open.infoA = open.infoB = null; open.opened = null; readError = false;
    if (!modern && !$("view-create").hidden) refreshOpenMints().then(renderOpen);
  }
  $("settingsDialog").close();
  render();
  loadPools();
};
if (next.live) $("lClose").onclick=()=>{
  $("newTokenForm").hidden=true;
  $("newToken").setAttribute("aria-expanded","false");
  $("newToken").focus();
};
$("newToken").onclick = () => {
  if (next.live) {
    $("newTokenForm").hidden=false;
    $("newToken").setAttribute("aria-expanded","true");
    renderLaunch();
  }
  $("newTokenForm").focus({ preventScroll:true });
  $("newTokenForm").scrollIntoView({block:"start"});
};
$("lDrop").onkeydown = e => {
  if (["Enter"," "].includes(e.key)) { e.preventDefault(); $("lImage").click(); }
};
$("skip").onclick = e => { e.preventDefault(); $("main").focus(); };
const root = document.documentElement;
$("theme").onclick = () => { root.dataset.theme = root.dataset.theme === "night" ? "blue" : "night"; store.set("theme", root.dataset.theme); };
addEventListener("scroll", () => $("nav").classList.toggle("scrolled", scrollY > 8), { passive: true });
const src = cfg.source || "https://github.com/Lean-Client/lean-amm";
$("trustSource").href = $("footSource").href = src;
$("trustVerify").href = solscan("account", program.toBase58()) + "#programVerification";
$("footProgram").href = solscan("account", program.toBase58());
if (!next.live) $("feeDocs").href = src + "#opening-a-pool-with-a-fee";

// ------------------------------------------------------------------ start

const io = {
  esc, fact, choose, tokenButton, toast, run, num, api:API,
  balances:refreshBalances, balance:spendableOf, account:id=>solscan("account",id),
  get user(){return user;},get priority(){return settings.prio;},get slip(){return settings.slip;},
  get connection(){return connection;},get supportsV1(){return supportsV1(wallet);},
  get image(){return launchImage;},connect:askWallet,fields:launchFields,reserve:startReserve,
  openMarket(mint,pool){
    $("newTokenForm").hidden=true;
    $("newToken").setAttribute("aria-expanded","false");
    goToken(mint,pool);
  },
  reset(){
    launchImage=null;
    for(const id of ["lName","lSymbol","lDesc","lWeb","lX","lTg","lImage","lManual"]) $(id).value="";
    $("lPreview").outerHTML='<span class="ph" id="lPreview">+</span>';
    $("lLegacy").checked=false; $("lLock").checked=true; $("lFee").value="0.3";
  }
};
const modern=setupV2(io);
const pad=modern ? launchpad(io,modern) : null;

showView();
render();
tokens.lookup(tokens.POPULAR).then(() => tokens.prices([SOL])).then(render).catch(() => {});
loadPools();
setInterval(() => { if (!activeTx && document.visibilityState === "visible") loadPools(); }, 15000);
setTimeout(async () => {
  const last = store.get("amm.wallet", "");
  const w = usable().find((x) => x.name === last);
  if (!w) return;
  try {
    const r = await w.features["standard:connect"].connect({ silent: true });
    const acc = (r.accounts || w.accounts)[0];
    if (acc && !wallet && store.get("amm.wallet","") === last) { wallet = w; account = acc; user = new PublicKey(acc.address); onWallet(); }
  } catch {}
}, 400);
