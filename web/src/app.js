// The market page: pools from Lean AMM's backend (or the chain), quotes with the program's own formulas
// (amm.js), every transaction handed to the user's wallet to sign. No key, no platform fee.

import { Buffer } from "buffer";
import { Connection, PublicKey } from "@solana/web3.js";
import { getWallets } from "@wallet-standard/app";
import * as amm from "./amm.js";
import * as tokens from "./tokens.js";
import * as sp from "./stakepool.js";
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
const rpcUrl = () => settings.rpc || (API ? API + "/rpc" : absolute(cfg.rpc || "/api/rpc"));
let connection = new Connection(rpcUrl(), "confirmed");
const program = new PublicKey(cfg.program);
const chain = "solana:mainnet";
const solscan = (kind, id) => `https://solscan.io/${kind}/${id}`;
const SOL = amm.WSOL.toBase58();
const key = (m) => (typeof m === "string" ? m : m.toBase58());
const sym = (m) => tokens.label(m);

// ------------------------------------------------------------------ amounts

function parseUnits(text, decimals) {
  const t = String(text).trim().replace(/,/g, "");
  if (decimals == null || !/^\d*\.?\d*$/.test(t) || t === "" || t === ".") return null;
  const [w, f = ""] = t.split(".");
  if (f.length > decimals) return null;
  return BigInt(w || "0") * 10n ** BigInt(decimals) + BigInt((f + "0".repeat(decimals)).slice(0, decimals) || "0");
}
function fmt(units, decimals, digits = 6) {
  if (units == null || decimals == null) return "–";
  const u = units < 0n ? -units : units;
  const base = 10n ** BigInt(decimals);
  const whole = u / base;
  const d = whole >= 1000n ? Math.min(digits, 2) : digits;
  const frac = (u % base).toString().padStart(decimals, "0").slice(0, Math.min(decimals, d)).replace(/0+$/, "");
  return (units < 0n ? "-" : "") + whole.toLocaleString("en-US") + (frac ? "." + frac : "");
}
const plain = (units, decimals) => fmt(units, decimals, decimals).replace(/,/g, "");
const ratio = (a, decA, b, decB) => Number(a) / 10 ** decA / (Number(b) / 10 ** decB);
const num = (x) => (!isFinite(x) || x === 0 ? "–" : x >= 1000 ? x.toLocaleString("en-US", { maximumFractionDigits: 2 }) : x >= 1 ? x.toPrecision(6).replace(/\.?0+$/, "") : x.toPrecision(4));
const dollars = (v) => v >= 1e6 ? "$" + (v / 1e6).toFixed(2) + "M" : v >= 1e3 ? "$" + (v / 1e3).toFixed(1) + "K" : "$" + v.toLocaleString("en-US", { maximumFractionDigits: v < 1 ? 4 : 2 });
const usdOf = (units, decimals, mint) => { const p = tokens.info(mint).usd; return p && units != null && decimals != null ? (Number(units) / 10 ** decimals) * p : null; };
const usdText = (units, decimals, mint) => { const v = usdOf(units, decimals, mint); return v == null ? "" : "≈ " + dollars(v); };

function tokenButton(el, mint, prompt = "Select token") {
  const caret = `<svg class="caret" viewBox="0 0 5 3" aria-hidden="true"><path fill="currentColor" d="M0 0h5v1H4v1H3v1H2V2H1V1H0z"/></svg>`;
  if (!mint) { el.classList.add("empty"); el.innerHTML = `${esc(prompt)} ${caret}`; return; }
  el.classList.remove("empty");
  el.innerHTML = icon(tokens.info(mint)) + `<span>${esc(sym(mint))}</span>${caret}`;
  guardIcons(el);
}

// ------------------------------------------------------------------ the wallet

let wallet = null, account = null, user = null;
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
  const c = $("connect");
  c.classList.toggle("on", !!user);
  c.innerHTML = user ? `<span class="dot"></span>${tokens.short(user)}` : "Connect";
  c.title = user ? "Disconnect" : "";
  held = null;
  refreshBalances().then(render);
}

async function walletSign(tx) {
  const bytes = tx.serialize({ requireAllSignatures: false, verifySignatures: false });
  const [out] = await wallet.features["solana:signTransaction"].signTransaction({ transaction: bytes, account, chain });
  return connection.sendRawTransaction(out.signedTransaction, { maxRetries: 5, skipPreflight: false });
}

let held = null;
const heldTokens = async () => { if (!user) return null; if (!held) held = await tokens.walletTokens(connection, user); return held; };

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
  try {
    if (API && !settings.rpc) {
      const r = await fetch(API + "/pools", { signal: AbortSignal.timeout(15000) });
      if (!r.ok) throw new Error(`backend ${r.status}`);
      const d = await r.json();
      for (const t of Object.values(d.tokens || {})) tokens.remember(t);
      pools = d.pools.map(asPool);
    } else {
      const found = await amm.fetchPools(connection, program);
      const mints = found.flatMap((p) => [p.mintA, p.mintB]);
      const infos = [];
      for (let i = 0; i < mints.length; i += 100) infos.push(...(await connection.getMultipleAccountsInfo(mints.slice(i, i + 100))));
      await tokens.lookup(mints);
      pools = found.map((p, k) => ({ ...p, progA: infos[2 * k]?.owner || amm.TOKEN, progB: infos[2 * k + 1]?.owner || amm.TOKEN }));
    }
    pools = pools.filter(ownAuthority);
    pools.sort((x, y) => tvlOf(y) - tvlOf(x));
    if (!loadedOnce) {
      loadedOnce = true;
      const first = pools.find(verified);
      if (!sel.to && first) { sel.from = key(first.mintA) === SOL ? SOL : key(first.mintB) === SOL ? SOL : key(first.mintA); sel.to = key(sel.from === key(first.mintA) ? first.mintB : first.mintA); }
    }
  } catch (e) {
    if (!pools.length) $("poolList").innerHTML = `<div class="empty-state">Couldn't read the pools: ${esc(e.message || e)}. Retrying…</div>`;
  }
  await loadStakePool().catch(() => {});
  await refreshBalances().catch(() => {});
  render();
}

/** lSOL's stake pool, and what its reserve can pay out now (less the reserve's own rent). */
async function loadStakePool() {
  if (!cfg.lsol?.pool) return;
  const address = new PublicKey(cfg.lsol.pool);
  const acc = await connection.getAccountInfo(address);
  if (!acc) return;
  stakePool = sp.parseStakePool(address, acc.data);
  const reserve = await connection.getAccountInfo(stakePool.reserve);
  reserveFree = reserve ? BigInt(reserve.lamports) - 2_282_880n : 0n;
  if (reserveFree < 0n) reserveFree = 0n;
  epoch = await connection.getEpochInfo().catch(() => epoch);
  if (!stakeRent) stakeRent = await connection.getMinimumBalanceForRentExemption(sp.STAKE_ACCOUNT_SIZE).catch(() => 0);
  await loadUnstakes().catch(() => {});
  // lSOL's dollar price, until Jupiter lists one: SOL's, at the pool's rate
  const solUsd = tokens.info(SOL).usd, l = tokens.info(LSOL);
  if (solUsd && LSOL && !(l.usd > 0)) tokens.remember({ ...l, mint: LSOL, symbol: "lSOL", name: "Lean Staked SOL", icon: l.icon || "https://amm.leanclient.app/lsol.png", decimals: 9, verified: true, trusted: true, tokenProgram: amm.TOKEN.toBase58(), usd: solUsd * sp.rate(stakePool) });
}

async function refreshBalances() {
  if (!user) return;
  const accs = new Set();
  for (const p of pools) { const u = amm.userAccounts(p, user); accs.add(u.a.toBase58()); accs.add(u.b.toBase58()); accs.add(u.lp.toBase58()); }
  for (const [m, info] of [[open.a, open.infoA], [open.b, open.infoB]]) if (m && info) accs.add(amm.ataOf(user, new PublicKey(m), info.owner).toBase58());
  if (LSOL) accs.add(amm.ataOf(user, new PublicKey(LSOL), amm.TOKEN).toBase58());
  const keys = [...accs].map((a) => new PublicKey(a));
  const map = new Map();
  for (let i = 0; i < keys.length; i += 100) {
    const infos = await connection.getMultipleAccountsInfo(keys.slice(i, i + 100));
    infos.forEach((x, k) => map.set(keys[i + k].toBase58(), x && x.data.length >= 72 ? x.data.readBigUInt64LE(64) : 0n));
  }
  balances = { sol: BigInt(await connection.getBalance(user)), tokens: map };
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
  const list = await connection.getProgramAccounts(sp.STAKE_PROGRAM, { filters: [{ dataSize: sp.STAKE_ACCOUNT_SIZE }, { memcmp: { offset: 44, bytes: user.toBase58() } }] });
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
    const r1 = route(from, m, amount), r2 = route(m, to, null);
    if (!r1.best || !r2.best) continue;
    const p1 = r1.best.p, p2 = r2.best.p, a1 = r1.best.aToB, a2 = r2.best.aToB;
    const mid = amount ? amm.atLeast(r1.best.out, settings.slip) : 0n;
    const o = amount ? amm.poolSwapOut(p2, a2, mid) : 0n;
    out.push({ kind: "hop", via: m, p: p1, p2, aToB: a1, aToB2: a2, mid, midOut: r1.best.out, out: o, fee: p1.fee + p2.fee,
      decIn: a1 ? p1.decA : p1.decB, decOut: a2 ? p2.decB : p2.decA, progIn: a1 ? p1.progA : p1.progB, progOut: a2 ? p2.progB : p2.progA });
  }
  if (!stakePool || !LSOL) return out;
  if (from === SOL && to === LSOL) out.push({ kind: "stake", out: amount ? sp.depositQuote(stakePool, amount) : 0n, fee: 0, decIn: 9, decOut: 9, progIn: T, progOut: T });
  if (from === LSOL && to === SOL) {
    const o = amount ? sp.withdrawQuote(stakePool, amount) : 0n;
    if (o <= reserveFree) out.push({ kind: "unstake", out: o, fee: 10, decIn: 9, decOut: 9, progIn: T, progOut: T });
  }
  if (from === SOL && to !== LSOL) {
    const r = route(LSOL, to, null).best;
    if (r) {
      const p = r.p, aIsL = key(p.mintA) === LSOL, q = amount ? sp.buyQuote(stakePool, p, amount) : null;
      out.push({ kind: "buy", p, q, out: q ? q.out : 0n, fee: p.fee, decIn: 9, decOut: aIsL ? p.decB : p.decA, progIn: T, progOut: aIsL ? p.progB : p.progA });
    }
  }
  if (to === SOL && from !== LSOL) {
    const r = route(from, LSOL, null).best;
    if (r) {
      const p = r.p, aIsL = key(p.mintA) === LSOL, q = amount ? sp.sellQuote(stakePool, p, amount) : null;
      const minL = q ? amm.atLeast(q.lsol, settings.slip) : 0n;
      if (q && sp.withdrawQuote(stakePool, minL) > reserveFree) out.short = { lsol: q.lsol, p };
      else out.push({ kind: "sell", p, q, minL, out: q ? q.out : 0n, fee: p.fee, decIn: aIsL ? p.decB : p.decA, decOut: 9, progIn: aIsL ? p.progB : p.progA, progOut: T });
    }
  }
  return out;
}

/** Everything the swap card shows, for the current inputs. */
function quote() {
  const shapes = sel.to ? routes(sel.from, sel.to, null) : [];
  const shape = shapes[0];
  const decIn = shape ? shape.decIn : (sel.from === SOL ? 9 : tokens.info(sel.from).decimals);
  const decOut = shape ? shape.decOut : (sel.to ? tokens.info(sel.to).decimals : null);
  const amount = parseUnits($("swapIn").value, decIn);
  const all = amount && sel.to ? routes(sel.from, sel.to, amount) : shapes;
  const best = amount ? all.reduce((b, r) => (!b || r.out > b.out ? r : b), null) : shape;
  const short = amount && !best ? all.short : null; // a sale for SOL that lSOL's instant reserve can't pay
  const out = best && amount ? best.out : 0n;
  let impact = 0, spot = null;
  if (best) {
    // the price for a sliver, through the same route: the impact is how far this amount falls short of it
    const probe = BigInt(10) ** BigInt(Math.max(0, decIn - 3)) || 1n;
    const pr = routes(sel.from, sel.to, probe).find((r) => r.kind === best.kind && r.via === best.via);
    if (pr && pr.out) spot = ratio(pr.out, decOut, probe, decIn);
    if (spot && amount && out) impact = Math.max(0, 1 - ratio(out, decOut, amount, decIn) / spot);
  }
  const min = !best || !out ? 0n : best.kind === "sell" ? sp.withdrawQuote(stakePool, best.minL)
    : best.kind === "stake" || best.kind === "unstake" ? out : amm.atLeast(out, settings.slip);
  const progIn = best ? best.progIn : amm.TOKEN, progOut = best ? best.progOut : amm.TOKEN;
  return { best, short, decIn, decOut, progIn, progOut, amount, out, min, impact, spot, bal: spendableOf(sel.from, progIn), count: shapes.length };
}

/** The transaction for a quote's route. */
function buildSwap(q) {
  const b = q.best;
  if (b.kind === "amm") return amm.swapTx(program, b.p, user, b.aToB, q.amount, q.min, settings.prio);
  if (b.kind === "hop") return amm.swap2Tx(program, b.p, b.aToB, b.p2, b.aToB2, user, q.amount, b.mid, q.min, settings.prio);
  if (b.kind === "stake") return sp.stakeTx(stakePool, user, q.amount, settings.prio);
  if (b.kind === "unstake") return sp.unstakeTx(stakePool, user, q.amount, settings.prio);
  if (b.kind === "buy") return sp.buyTx(program, stakePool, b.p, user, q.amount, q.min, settings.prio);
  return sp.sellTx(program, stakePool, b.p, user, q.amount, b.minL, settings.prio);
}
/** How far below lSOL's own value an lSOL → SOL trade on the market pays (0 when it isn't one). */
function lsolDiscount(q) {
  if (!stakePool || !q.best || sel.to !== SOL || !q.amount || !q.out) return 0;
  const lsol = q.best.kind === "amm" && sel.from === LSOL ? q.amount : q.best.kind === "hop" && q.best.via === LSOL ? q.best.mid : 0n;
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
  $("swapOut").value = q.out ? fmt(q.out, q.decOut, q.decOut > 6 ? 6 : q.decOut) : "";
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
    $("impactLine").textContent = q.amount && q.out ? `${(q.impact * 100).toFixed(2)}% impact` : "";
    $("impactLine").className = "impact num " + (q.amount && q.out ? impactClass(q.impact) : "");
  } else { $("rateBtn").innerHTML = ""; $("impactLine").textContent = ""; }

  let facts = "";
  if (q.best) {
    const b = q.best, cp = b.p;
    const poolLink = (x) => `<a href="${solscan("account", x.address.toBase58())}" target="_blank" rel="noopener">${tokens.short(x.address)}</a>`;
    if (q.amount && q.out) {
      facts += fact(b.kind === "sell" ? "Minimum received (SOL)" : "Minimum received", `${fmt(q.min, q.decOut)} ${esc(sym(sel.to))}`);
      facts += fact("Price impact", `${(q.impact * 100).toFixed(2)}%`, impactClass(q.impact));
    }
    if (cp) facts += fact("Pool fee (to liquidity providers)", `${b.fee / 100}%`, b.fee === 0 ? "good" : "");
    if (b.kind === "hop" && q.amount && b.midOut > b.mid) facts += fact(`Left in your wallet, at most`, `${fmt(b.midOut - b.mid, tokens.info(b.via).decimals ?? 9, 6)} ${esc(sym(b.via))}`);
    if (b.kind === "unstake" || b.kind === "sell") facts += fact("lSOL withdrawal fee", "0.1%");
    facts += fact("Platform fee", "0", "good");
    if (b.kind !== "stake" && b.kind !== "unstake") facts += fact("Slippage tolerance", `${settings.slip / 100}%`);
    const route_ = b.kind === "amm" ? `${esc(sym(cp.mintA))} / ${esc(sym(cp.mintB))} pool · ${poolLink(cp)}`
      : b.kind === "stake" ? "Staked with the Lean validator, at lSOL's rate"
      : b.kind === "unstake" ? "Withdrawn from lSOL's reserve, at lSOL's rate"
      : b.kind === "hop" ? `${esc(sym(sel.from))} → ${esc(sym(b.via))} → ${esc(sym(sel.to))} · ${poolLink(cp)}, ${poolLink(b.p2)}`
      : b.kind === "buy" ? `SOL staked into lSOL, then the lSOL / ${esc(sym(sel.to))} pool · ${poolLink(cp)}`
      : `The ${esc(sym(sel.from))} / lSOL pool · ${poolLink(cp)}, then the lSOL withdrawn as SOL`;
    facts += fact("Route", route_);
    if (stakePool && (b.kind !== "amm")) facts += fact("lSOL rate", `1 lSOL = ${sp.rate(stakePool).toFixed(6)} SOL`);
  }
  $("swapFacts").innerHTML = facts;
  $("more").hidden = !q.best;

  const go = $("swapGo");
  let label, ok = false, danger = false;
  if (!user) { label = "Connect a wallet"; ok = true; }
  else if (!sel.to) label = "Select a token";
  else if (q.short) label = "Not enough instant SOL right now";
  else if (!q.best) label = q.count ? "Pool is empty" : "No pool for this pair";
  else if (!q.amount) label = "Enter an amount";
  else if (q.amount > q.bal) label = `Insufficient ${sym(sel.from)}`;
  else if (!q.out) label = "Amount too small";
  else if (q.best.kind === "amm" && lsolDiscount(q) > 0.03) { ok = true; danger = true; label = `Sell ${(lsolDiscount(q) * 100).toFixed(1)}% below lSOL's value`; }
  else { ok = true; danger = q.impact > 0.15; label = danger ? "Swap anyway (high price impact)" : q.impact > 0.05 ? "Swap (high price impact)" : "Review swap"; }
  go.textContent = label; go.disabled = !ok; go.classList.toggle("danger", danger);

  const note = $("swapNote");
  const disc = lsolDiscount(q);
  if (q.short) note.innerHTML = `Selling for SOL pays out of lSOL's instant reserve, which has ${reserveSol()} SOL until it refills ${inHours(epochHoursLeft())}. <a href="#" id="sellForLsol">Sell for lSOL instead</a> (worth ${fmt(sp.withdrawQuote(stakePool, q.short.lsol), 9, 4)} SOL), then unstake it at full value.`;
  else if (disc > 0.01 && q.best.kind === "hop") note.innerHTML = `<span class="warn">Routed through the SOL / lSOL market, which pays ${(disc * 100).toFixed(1)}% less than lSOL is worth.</span> <a href="#" id="sellForLsol">Sell for lSOL instead</a> (worth ${fmt(sp.withdrawQuote(stakePool, q.best.midOut), 9, 4)} SOL), then unstake it at full value.`;
  else if (disc > 0.01) note.innerHTML = `<span class="warn">This market pays ${(disc * 100).toFixed(1)}% less than your lSOL is worth.</span> <a href="#stake" id="toUnstake">Unstake at full value instead</a>: ${fmt(sp.stakeWithdrawQuote(stakePool, q.amount), 9, 4)} SOL, ready ${inHours(epochHoursLeft())}.`;
  else if (sel.to && !q.best) note.innerHTML = `No pool trades ${esc(sym(sel.from))} for ${esc(sym(sel.to))} yet. <a href="#create" id="openThis">Open one</a> and earn its fees.`;
  else if (sel.to && !tokens.info(sel.to).verified) note.innerHTML = `<span class="warn">${esc(sym(sel.to))} isn't verified by Jupiter.</span> Check the mint <a href="${solscan("token", sel.to)}" target="_blank" rel="noopener">${tokens.short(sel.to)}</a> is the token you mean.`;
  else note.textContent = "";
  if ($("sellForLsol")) $("sellForLsol").onclick = (e) => { e.preventDefault(); sel.to = LSOL; renderSwap(); };
  if ($("toUnstake")) $("toUnstake").onclick = () => { stake.dir = "out"; $("stIn").value = $("swapIn").value; };
  const link = $("openThis");
  if (link) link.onclick = () => { open.a = sel.from; open.b = sel.to; refreshOpenMints().then(renderOpen); };
}

// ------------------------------------------------------------------ rendering: pools

function renderPools() {
  const q = $("poolSearch").value.trim().toLowerCase();
  $("fAll").setAttribute("aria-pressed", !sel.mine); $("fMine").setAttribute("aria-pressed", sel.mine);
  const total = pools.reduce((s, p) => s + tvlOf(p), 0);
  $("statPools").textContent = pools.length.toLocaleString("en-US");
  $("statTvl").textContent = total ? dollars(total) : "–";
  const rows = pools.filter((p) => (!sel.mine || lpHeld(p) > 0n) && (!q ||
    [sym(p.mintA), sym(p.mintB), tokens.info(p.mintA).name, tokens.info(p.mintB).name, p.mintA.toBase58(), p.mintB.toBase58(), p.address.toBase58()]
      .some((s) => (s || "").toLowerCase().includes(q))));
  if (!rows.length) {
    $("poolList").innerHTML = `<div class="empty-state">${!loadedOnce ? "Loading pools…" : sel.mine ? (user ? "You have no liquidity in any pool yet." : "Connect a wallet to see your positions.") : pools.length ? "No pool matches your search." : "No pools yet. Open the first one."}</div>`;
    return;
  }
  const head = `<div class="prow headrow"><span>Pool</span><span>Liquidity</span><span>Price</span><span>Reserves</span><span>Your share</span><span></span></div>`;
  $("poolList").innerHTML = head + rows.map((p) => {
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
      <div class="pair"><span class="pairicons">${icon(ia)}${icon(ib)}</span><div><b>${esc(sym(p.mintA))} / ${esc(sym(p.mintB))} <span class="chip">${p.fee / 100}%</span>${launch}</b><small><a href="${solscan("account", p.address.toBase58())}" target="_blank" rel="noopener">${tokens.short(p.address)}</a></small></div></div>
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
  $("mgTitle").innerHTML = `<span class="pairicons" style="vertical-align:-6px;margin-right:8px">${icon(tokens.info(p.mintA))}${icon(tokens.info(p.mintB))}</span>${esc(sym(p.mintA))} / ${esc(sym(p.mintB))} · ${p.fee / 100}%`;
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
    dep.textContent = !user ? "Connect a wallet" : q.payA > balA ? `Insufficient ${sym(p.mintA)}` : q.payB > balB ? `Insufficient ${sym(p.mintB)}` : q.shares === 0n ? "Amount too small" : "Deposit";
  } else { dep.disabled = !!user; dep.textContent = user ? "Enter an amount" : "Connect a wallet"; }
  $("depFacts").innerHTML = facts;
  $("wdBal").textContent = user ? fmt(h, 9) : "–";
  const s = parseUnits($("wdAmt").value, 9), wd = $("wdGo");
  if (s) {
    const q = amm.withdrawQuote(p, s);
    $("wdFacts").innerHTML = fact("You receive", `${fmt(q.outA, p.decA)} ${esc(sym(p.mintA))} + ${fmt(q.outB, p.decB)} ${esc(sym(p.mintB))}`)
      + fact("At least", `${fmt(amm.atLeast(q.outA, settings.slip), p.decA)} + ${fmt(amm.atLeast(q.outB, settings.slip), p.decB)}`);
    wd.disabled = !(user && s <= h); wd.textContent = !user ? "Connect a wallet" : s > h ? "More than you hold" : "Withdraw";
  } else { $("wdFacts").innerHTML = ""; wd.disabled = !!user; wd.textContent = user ? "Enter an amount" : "Connect a wallet"; }
  if (!user) dep.disabled = wd.disabled = false;
}

// ------------------------------------------------------------------ rendering: create

async function refreshOpenMints() {
  const ms = [open.a, open.b].filter(Boolean);
  const infos = ms.length ? await connection.getMultipleAccountsInfo(ms.map((m) => new PublicKey(m))).catch(() => ms.map(() => null)) : [];
  open.infoA = open.a ? infos[0] : null;
  open.infoB = open.b ? infos[open.a ? 1 : 0] : null;
  await tokens.lookup(ms); await tokens.prices(ms);
  await refreshBalances().catch(() => {});
}

function renderOpen() {
  const go = $("openGo");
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
  go.textContent = !user ? "Connect a wallet" : !open.a || !open.b ? "Select two tokens" : !(ca?.ok && cb?.ok) ? "Can't pool this token"
    : !(x && y) ? "Enter both deposits" : !enough ? `Insufficient ${x > balA ? sym(open.a) : sym(open.b)}`
    : amm.firstShares(x, y) <= amm.LOCKED ? "First deposit too small" : open.opened ? "Make the first deposit" : "Open the pool";
  if (!user) go.disabled = false;
}

function render() { renderSwap(); renderPools(); renderManage(); renderOpen(); renderLaunch(); renderStake(); renderFeed(); }

// ------------------------------------------------------------------ views (#swap, #pools, #create)

function showView() {
  const views = ["swap", "token", "stake", "launch", "pools", "create"];
  const tParam = new URLSearchParams(location.search).get("t");
  let v = views.includes(location.hash.slice(1)) ? location.hash.slice(1) : /\/stake\/?$/.test(location.pathname) ? "stake" : tParam ? "token" : "swap";
  if (v === "token" && !tParam) v = "launch";
  for (const id of views) $("view-" + id).hidden = id !== v;
  placeSwapCard(v === "token");
  if (v === "token") openToken(tParam);
  for (const a of document.querySelectorAll(".tabs a")) a.toggleAttribute("aria-current", a.dataset.view === v), a.dataset.view === v && a.setAttribute("aria-current", "page");
  if (v === "create" && !open.infoA) refreshOpenMints().then(renderOpen);
  scrollTo({ top: 0 });
}
addEventListener("hashchange", showView);

// ------------------------------------------------------------------ toasts and sending

function toast(title, text = "", kind = "", link = null, keep = false) {
  const t = document.createElement("div");
  t.className = `toast ${kind}`;
  t.innerHTML = `<b></b><span></span>`;
  t.querySelector("b").innerHTML = (kind === "busy" ? `<span class="spin"></span>` : "") + esc(title);
  t.querySelector("span").textContent = text;
  if (link) { const a = document.createElement("a"); a.href = link; a.target = "_blank"; a.rel = "noopener"; a.textContent = "View on Solscan ↗"; t.append(a); }
  $("toasts").append(t);
  if (!keep) setTimeout(() => t.remove(), kind === "bad" ? 12000 : 8000);
  return t;
}

async function run(button, label, build, after) {
  if (!user) { askWallet(); return false; }
  const was = button.textContent;
  button.disabled = true; button.textContent = "Confirm in your wallet…";
  const busy = toast(label, "Waiting for your wallet to sign", "busy", null, true);
  let ok = false;
  try {
    const built = await build();
    const sending = amm.send(connection, user, built, async (tx) => {
      const sig = await walletSign(tx);
      button.textContent = "Confirming…";
      busy.querySelector("span").textContent = "Sent. Waiting for the network to confirm";
      return sig;
    });
    const sig = await sending;
    busy.remove();
    toast(`${label}: done`, "", "ok", solscan("tx", sig));
    ok = true;
    if (after) await after(built);
  } catch (e) {
    busy.remove();
    const m = String(e?.message || e);
    toast(`${label} didn't go through`, /reject|denied|cancel/i.test(m) ? "You cancelled it in your wallet." : amm.explain(e), "bad");
  } finally {
    button.textContent = was;
    held = null;
    await loadPools();
  }
  return ok;
}

// ------------------------------------------------------------------ swap actions

setUpPicker();
const choose = (title, not) => pickToken({ title, wallet: user ? heldTokens : null, not });

$("swapInBtn").onclick = async () => { const m = await choose("You pay", ""); if (!m) return; if (m === sel.to) sel.to = sel.from; sel.from = m; await tokens.prices([m]); renderSwap(); };
$("swapOutBtn").onclick = async () => { const m = await choose("You receive", ""); if (!m) return; if (m === sel.from) sel.from = sel.to || SOL; sel.to = m; await tokens.prices([m]); renderSwap(); };
$("swapFlip").onclick = () => {
  if (!sel.to) return;
  const out = $("swapOut").value;
  [sel.from, sel.to] = [sel.to, sel.from];
  $("swapIn").value = out ? out.replace(/,/g, "") : "";
  renderSwap();
};
$("swapIn").oninput = (e) => { e.target.value = e.target.value.replace(/[^0-9.,]/g, ""); renderSwap(); };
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
  if (!q.best || !q.amount || !q.out) return;
  reviewed = { q, from: sel.from, to: sel.to };
  $("rvIn").textContent = fmt(q.amount, q.decIn);
  $("rvOut").textContent = fmt(q.out, q.decOut);
  $("rvInTok").innerHTML = icon(tokens.info(sel.from)) + esc(sym(sel.from));
  $("rvOutTok").innerHTML = icon(tokens.info(sel.to)) + esc(sym(sel.to));
  guardIcons($("reviewDialog"));
  const rate = `1 ${esc(sym(sel.from))} = ${num(ratio(q.out, q.decOut, q.amount, q.decIn))} ${esc(sym(sel.to))}`;
  $("rvFacts").innerHTML = fact("Rate", rate) + fact("Minimum received", `${fmt(q.min, q.decOut)} ${esc(sym(sel.to))}`)
    + fact("Price impact", `${(q.impact * 100).toFixed(2)}%`, impactClass(q.impact))
    + (q.best.p ? fact("Pool fee", `${q.best.p.fee / 100}%`) : "") + (q.best.kind === "unstake" || q.best.kind === "sell" ? fact("lSOL withdrawal fee", "0.1%") : "") + fact("Platform fee", "0", "good")
    + (usdOf(q.out, q.decOut, sel.to) ? fact("Value", "≈ " + dollars(usdOf(q.out, q.decOut, sel.to))) : "");
  $("rvGo").classList.toggle("danger", q.impact > 0.15);
  $("rvGo").textContent = q.impact > 0.15 ? "Confirm anyway" : "Confirm swap";
  $("reviewDialog").showModal();
};
$("rvGo").onclick = () => {
  $("reviewDialog").close();
  const r = reviewed; reviewed = null;
  if (!r) return;
  const q = r.q, b = q.best;
  // through a pool: when the reviewed route would now pay less than its minimum, the price has moved
  if (b.p) {
    const p = poolAt(b.p.address.toBase58());
    const now = !p ? 0n : b.kind === "amm" ? amm.poolSwapOut(p, b.aToB, q.amount)
      : b.kind === "buy" ? sp.buyQuote(stakePool, p, q.amount).out : sp.sellQuote(stakePool, p, q.amount).lsol;
    if (now < (b.kind === "sell" ? b.minL : q.min)) { toast("The price moved", "The swap you reviewed would now pay less than its minimum. Review it again.", "bad"); renderSwap(); return; }
  }
  const verb = b.kind === "stake" ? "Stake" : b.kind === "unstake" ? "Unstake" : "Swap";
  run($("swapGo"), `${verb} ${sym(r.from)} → ${sym(r.to)}`, () => buildSwap(q), () => { $("swapIn").value = ""; });
};

// slippage
function renderSlip() {
  for (const b of $("slipPresets").querySelectorAll("button")) b.setAttribute("aria-pressed", Number(b.dataset.v) === settings.slip);
  const custom = ![10, 50, 100].includes(settings.slip);
  $("slipCustom").value = custom ? settings.slip / 100 : "";
  $("slipWarn").textContent = settings.slip > 300 ? "High tolerance: a swap can land at a much worse price." : settings.slip < 10 ? "Very low tolerance: swaps may fail." : "";
  $("slipWarn").className = "sub " + (settings.slip > 300 ? "warn" : "");
}
const setSlip = (v) => { settings.slip = Math.max(1, Math.min(5000, v)); store.set("amm.slip", settings.slip); renderSlip(); render(); };
$("slipBtn").onclick = () => { renderSlip(); $("slipDialog").showModal(); };
$("slipPresets").onclick = (e) => { const b = e.target.closest("button"); if (b) setSlip(Number(b.dataset.v)); };
$("slipCustom").oninput = (e) => { const v = Math.round(Number(e.target.value) * 100); if (v > 0) { settings.slip = Math.max(1, Math.min(5000, v)); store.set("amm.slip", settings.slip); render(); for (const b of $("slipPresets").querySelectorAll("button")) b.setAttribute("aria-pressed", "false"); } };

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
  if (b.dataset.swap) {
    const p = poolAt(b.dataset.swap); if (!p) return;
    if (amm.isCurve(p)) { goToken(key(p.mintA)); return; }
    sel.from = key(p.mintA); sel.to = key(p.mintB);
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
  run($("depGo"), `Deposit to ${sym(p.mintA)} / ${sym(p.mintB)}`, () => {
    const a = parseUnits($("depA").value, p.decA), b = parseUnits($("depB").value, p.decB);
    const q = amm.depositQuote(p, a, b);
    return amm.depositTx(program, p, user, a, b, amm.atLeast(q.shares, settings.slip), settings.prio);
  }, () => { $("depA").value = $("depB").value = ""; });
};
$("wdGo").onclick = () => {
  const p = poolAt(sel.manage); if (!p) return;
  if (!user) { askWallet(); return; }
  run($("wdGo"), `Withdraw from ${sym(p.mintA)} / ${sym(p.mintB)}`, () => {
    const s = parseUnits($("wdAmt").value, 9);
    const q = amm.withdrawQuote(p, s);
    return amm.withdrawTx(program, p, user, s, amm.atLeast(q.outA, settings.slip), amm.atLeast(q.outB, settings.slip), settings.prio);
  }, () => { $("wdAmt").value = ""; });
};

// ------------------------------------------------------------------ create actions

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
  if (!open.opened) {
    const ok = await run($("openGo"), "Open the pool", async () => {
      const built = await amm.openPoolTx(connection, program, user, new PublicKey(open.a), new PublicKey(open.b), open.fee, settings.prio);
      open.pending = built.pool; return built;
    }, async () => { open.opened = open.pending; });
    if (!ok) return;
    toast("Pool opened", "Now the first deposit, which sets its price.", "ok");
  }
  // at least the shares a first deposit gets: if someone else deposited first, at another price, this is refused
  const done = await run($("openGo"), "First deposit", () => amm.depositTx(program, open.opened, user, x, y, amm.atLeast(amm.firstShares(x, y) - amm.LOCKED, settings.slip), settings.prio));
  if (done) { open.opened = null; $("openAmtA").value = $("openAmtB").value = ""; renderOpen(); location.hash = "#pools"; }
};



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
    title: "Unstake at full value", sub: full >= sp.MIN_DELEGATION ? `0.1% fee · ready to claim ${inHours(h)}` : "at least 1.002 lSOL (the network's minimum stake)" });
  const instant = sp.withdrawQuote(stakePool, tokens);
  ways.push({ kind: "reserve", out: instant, ok: instant > 0n && instant <= reserveFree,
    title: "Unstake instantly", sub: instant <= reserveFree ? "0.1% fee · from the reserve, now" : `the reserve has ${reserveSol()} SOL now · refills ${inHours(h)}` });
  const p = lsolPool();
  if (p) {
    const aToB = key(p.mintA) === LSOL, o = amm.poolSwapOut(p, aToB, tokens);
    const disc = worth ? 1 - Number(o) / Number(worth) : 0;
    ways.push({ kind: "pool", out: o, p, aToB, ok: o > 0n, disc,
      title: "Sell now on the market", sub: disc > 0.005 ? `<span class="${disc > 0.03 ? "bad" : "warn"}">${(disc * 100).toFixed(1)}% below lSOL's value</span> · SOL / lSOL pool` : "SOL / lSOL pool, 0% fee" });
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
  $("stBacking").textContent = stakePool ? `${num(Number(stakePool.totalLamports) / 1e9)} SOL stands behind ${num(Number(stakePool.supply) / 1e9)} lSOL, so 1 lSOL = ${rate.toFixed(4)} SOL. Three ways back to SOL:` : "";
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
  $("stOut").value = out ? fmt(out, 9, 6) : "";
  const usd = (u, lsol) => (solUsd && u ? "≈ " + dollars((Number(u) / 1e9) * solUsd * (lsol ? rate || 1 : 1)) : " ");
  $("stInUsd").textContent = usd(amount, !inn); $("stOutUsd").textContent = usd(out, inn);
  let q = "";
  if (amount && out) {
    if (inn) q = fact("Rate", `1 SOL = ${(1 / (rate || 1)).toFixed(6)} lSOL`) + fact("Route", "Staked with the Lean validator, no slippage");
    else if (way.kind === "pool") q = fact("Minimum received", `${fmt(amm.atLeast(out, settings.slip), 9)} SOL`);
    else if (way.kind === "delayed") q = fact("You get now", "a stake account of yours, already deactivating") + fact("Claimable", `${inHours(h)}, here or in your wallet`);
  }
  $("stQuote").innerHTML = q;
  const go = $("stGo"); let label, ok = true;
  go.classList.remove("danger");
  if (!user) label = "Connect a wallet";
  else if (!stakePool) { label = "Loading lSOL…"; ok = false; }
  else if (!amount) { label = "Enter an amount"; ok = false; }
  else if (amount > bal) { label = `Insufficient ${inn ? "SOL" : "lSOL"}`; ok = false; }
  else if (!out) { label = "Amount too small"; ok = false; }
  else if (inn) label = "Stake";
  else if (way.kind === "delayed") label = `Unstake · claim ${inHours(h)}`;
  else if (way.kind === "reserve") label = "Unstake instantly";
  else { label = way.disc > 0.03 ? `Sell ${(way.disc * 100).toFixed(1)}% below value` : "Sell for SOL"; go.classList.toggle("danger", way.disc > 0.03); }
  go.textContent = label; go.disabled = !ok;
  $("stNote").innerHTML = !inn && way?.kind === "pool" && way.disc > 0.01 ? `Selling on the market now pays ${(way.disc * 100).toFixed(1)}% less than your lSOL is worth. Unstaking at full value pays ${fmt(ways[0].out, 9, 4)} SOL ${inHours(h)}.` : "";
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
$("stIn").oninput = (e) => { e.target.value = e.target.value.replace(/[^0-9.,]/g, ""); renderStake(); };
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
    : amm.swapTx(program, w.p, user, w.aToB, amount, amm.atLeast(w.out, settings.slip), settings.prio),
  () => { $("stIn").value = ""; if (w.kind === "delayed") toast("Unstaking", `Your SOL is claimable ${inHours(epochHoursLeft())}, under “Your unstakes” on this page, or from your wallet's staking view.`, "ok"); });
};


// ------------------------------------------------------------------ the launch feed

const feed = { sort: "new" };
const ago = (t) => { if (!t) return ""; const s = Math.max(0, Date.now() / 1000 - t); return s < 60 ? "just now" : s < 3600 ? `${Math.floor(s / 60)}m ago` : s < 86400 ? `${Math.floor(s / 3600)}h ago` : `${Math.floor(s / 86400)}d ago`; };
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
  const curves = pools.filter((p) => amm.isCurve(p) && key(p.mintB) === LSOL);
  const byNew = [...curves].sort((a, b) => (b.created || 0) - (a.created || 0));
  const byTop = [...curves].sort((a, b) => (b.mcap || 0) - (a.mcap || 0));
  $("lfNew").setAttribute("aria-pressed", feed.sort === "new"); $("lfTop").setAttribute("aria-pressed", feed.sort === "top");
  const list = feed.sort === "new" ? byNew : byTop;
  $("launchFeed").innerHTML = list.length ? list.map(launchCard).join("") : `<div class="empty-state">${loadedOnce ? "No launches yet: be the first, below." : "Loading launches…"}</div>`;
  $("swapStrip").hidden = !byTop.length;
  $("stripFeed").innerHTML = byTop.slice(0, 4).map(launchCard).join("");
  for (const root of [$("launchFeed"), $("stripFeed")]) for (const img of root.querySelectorAll(".top img")) img.onerror = () => { img.outerHTML = `<span class="ph">?</span>`; };
}
for (const id of ["launchFeed", "stripFeed"]) $(id).onclick = (e) => {
  const b = e.target.closest("[data-trade]"); if (!b) return;
  goToken(b.dataset.trade);
};
$("lfNew").onclick = () => { feed.sort = "new"; renderFeed(); };
$("lfTop").onclick = () => { feed.sort = "top"; renderFeed(); };
// a shared link to a token: ?t=<mint> opens the swap from SOL to it
{
  const t = new URLSearchParams(location.search).get("t");
  if (t && /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(t)) { sel.from = SOL; sel.to = t; loadedOnce = true; }
}


// ------------------------------------------------------------------ token pages (?t=<mint>#token)

const tk = { mint: null, kind: "mcap", interval: 300, chart: null, series: null, meta: new Map(), candles: [], timer: null };
const swapHome = { parent: null, next: null };
/** The swap card lives under the swap tab; on a token page it moves beside the chart. */
function placeSwapCard(onToken) {
  const card = document.querySelector(".card.swap");
  if (!swapHome.parent) { swapHome.parent = card.parentNode; swapHome.next = card.nextSibling; }
  if (onToken && card.parentNode !== $("tokenSwapSlot")) $("tokenSwapSlot").append(card);
  if (!onToken && card.parentNode !== swapHome.parent) swapHome.parent.insertBefore(card, swapHome.next);
}
function goToken(mint) {
  history.pushState(null, "", `?t=${mint}#token`);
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
  if (buy) { sel.from = SOL; sel.to = tk.mint; } else { sel.from = tk.mint; sel.to = SOL; }
  $("tkBuy").setAttribute("aria-pressed", buy); $("tkSell").setAttribute("aria-pressed", !buy);
  $("swapIn").value = ""; renderSwap();
}
$("tkBuy").onclick = () => setTradeSide(true);
$("tkSell").onclick = () => setTradeSide(false);

async function openToken(mint) {
  if (!mint) return;
  const first = tk.mint !== mint;
  tk.mint = mint;
  if (first) { setTradeSide(true); tk.candles = []; if (tk.series) tk.series.setData([]); $("tkTradeRows").innerHTML = `<tr><td colspan="6" style="color:var(--ink-3)">Loading…</td></tr>`; scrollTo({ top: 0 }); }
  await tokens.lookup([mint]).catch(() => {});
  renderTokenHead();
  tokenMeta(mint).then(() => renderTokenHead());
  await refreshToken();
  clearInterval(tk.timer);
  tk.timer = setInterval(() => { if (!$("view-token").hidden && document.visibilityState === "visible") refreshToken(); }, 15000);
}

function renderTokenHead() {
  const mint = tk.mint, t = tokens.info(mint), m = tk.meta.get(mint) || {}, p = tokenPool(mint);
  const sym_ = t.symbol || m.symbol || tokens.short(mint), name = t.name || m.name || "";
  const img = tokens.iconOf(t) || tokens.iconOf(t, m.image);
  const c = p ? curveState(p) : null, progress = p?.progress ?? c?.progress;
  const links = [["website", m.website || m.external_url, "Website"], ["twitter", m.twitter || m.extensions?.twitter, "X"], ["telegram", m.telegram || m.extensions?.telegram, "Telegram"]]
    .filter(([, u]) => u && /^https:\/\//.test(u)).map(([, u, l]) => `<a href="${esc(u)}" target="_blank" rel="noopener">${l} ↗</a>`).join("");
  $("tkHead").innerHTML = `${img ? `<img alt="" src="${esc(img)}" referrerpolicy="no-referrer">` : `<span class="ph">${esc(sym_.slice(0, 1))}</span>`}
    <div style="min-width:0"><h1>${esc(name || sym_)} ${p && amm.isCurve(p) ? `<span class="badge-l${progress >= 1 ? " done" : ""}">${progress >= 1 ? "bonded" : "launch"}</span>` : ""}</h1>
      <div class="sub2"><b style="color:var(--on)">${esc(sym_)}</b>${links}<a href="${solscan("token", mint)}" target="_blank" rel="noopener">Solscan ↗</a>
      <button type="button" class="copyaddr" id="tkCopy" title="Copy the mint address">${tokens.short(mint)} ⧉</button></div></div>`;
  const im = $("tkHead").querySelector("img"); if (im) im.onerror = () => { im.outerHTML = `<span class="ph">${esc(sym_.slice(0, 1))}</span>`; };
  $("tkCopy").onclick = async () => { try { await navigator.clipboard.writeText(mint); $("tkCopy").textContent = "Copied"; } catch { $("tkCopy").textContent = mint; } };
  const desc = m.description;
  $("tkAbout").hidden = !desc;
  if (desc) $("tkAbout").innerHTML = `<h3>About</h3><p style="margin:0;color:var(--ink-2);white-space:pre-wrap;overflow-wrap:anywhere">${esc(desc)}</p>`;
  document.title = `${sym_} · Lean AMM`;
}

/** USD per whole token, from a price in B (lSOL) per A's smallest unit. */
const toUsd = (p, priceRaw) => { const u = lsolUsd(); return u ? priceRaw * 10 ** (p.decA - p.decB) * u : null; };
const usdFmt = (x) => (x == null ? "–" : x >= 1 ? "$" + x.toLocaleString("en-US", { maximumFractionDigits: 2 }) : "$" + x.toPrecision(3));

async function refreshToken() {
  const mint = tk.mint, p = tokenPool(mint);
  if (!p) { $("chart").innerHTML = `<div class="chart-empty">No pool trades this token here yet.</div>`; return; }
  const aIsToken = key(p.mintA) === mint;
  const c = curveState(p);
  const supplyWhole = c ? c.supply / 10 ** p.decA : null;
  const [chart, trades] = await Promise.all([
    fetch(`${API}/chart?pool=${p.address.toBase58()}&interval=${tk.interval}`).then((r) => r.json()).catch(() => null),
    fetch(`${API}/trades?pool=${p.address.toBase58()}&limit=40`).then((r) => r.json()).catch(() => null),
  ]);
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
      <div style="font-size:13px;color:var(--ink-3)">${prog >= 1 ? "Past $35,000: the curve carries on, its liquidity locked for good." : `${num(Number(p.resB) / 1e9)} of ${num(need)} lSOL in · bonded at a $35,000 market cap, with 62% of the supply sold. Liquidity is locked for good.`}</div>`;
  } else $("tkBond").hidden = true;
  // chart
  if (chart && chart.candles) {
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
  }
  // trades
  if (trades && trades.trades) {
    const dec = p.decA;
    $("tkTradeRows").innerHTML = trades.trades.length ? trades.trades.map((x) => {
      const buy = x.side === "buy";
      const lsol = buy ? x.in : x.out, toks = buy ? x.out : x.in;
      return `<tr><td>${ago(x.t)}</td><td class="${buy ? "buy" : "sell"}">${buy ? "Buy" : "Sell"}</td>
        <td class="r">${lsol ? num(Number(lsol) / 1e9) : "–"}</td><td class="r">${toks ? num(Number(toks) / 10 ** dec) : "–"}</td>
        <td class="r"><a href="${solscan("account", x.user)}" target="_blank" rel="noopener">${tokens.short(x.user)}</a></td>
        <td class="r"><a href="${solscan("tx", x.sig)}" target="_blank" rel="noopener">${x.sig ? x.sig.slice(0, 6) + "…" : ""}</a></td></tr>`;
    }).join("") : `<tr><td colspan="6" style="color:var(--ink-3)">No trades yet: be the first.</td></tr>`;
  }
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
  if (!user) label = "Connect a wallet";
  else if (!cfg.launches) { label = "Launches open soon"; ok = false; }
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
for (const id of ["lName", "lSymbol", "lDesc", "lWeb", "lX", "lTg", "lBuy"]) $(id).oninput = renderLaunch;

$("lGo").onclick = async () => {
  if (!user) { askWallet(); return; }
  const f = launchFields(), virt = startReserve(), buy = parseUnits($("lBuy").value, 9);
  let mint = null;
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
  if (buy && launched) {
    await loadStakePool();
    const q = sp.buyQuote(stakePool, launched, buy);
    await run($("lGo"), `Buy ${f.symbol}`, () => sp.buyTx(program, stakePool, launched, user, buy, amm.atLeast(q.out, settings.slip), settings.prio));
  }
  launchImage = null;
  for (const id of ["lName", "lSymbol", "lDesc", "lWeb", "lX", "lTg", "lBuy"]) $(id).value = "";
  $("lPreview").outerHTML = `<span class="ph" id="lPreview">+</span>`;
  render(); goToken(mint);
  toast(`${f.symbol} is live`, "Its market is open: share this page.", "ok");
};
let launched = null;

// ------------------------------------------------------------------ chrome: wallet, settings, theme, dialogs

$("connect").onclick = async () => {
  if (user) { try { await wallet.features["standard:disconnect"]?.disconnect(); } catch {} wallet = account = user = null; store.set("amm.wallet", ""); onWallet(); return; }
  askWallet();
};
for (const d of document.querySelectorAll("dialog")) {
  d.addEventListener("click", (e) => { if (e.target === d || e.target.closest("[data-close]")) d.close(); });
}
$("settings").onclick = () => { $("setRpc").value = settings.rpc; $("setPrio").value = settings.prio; $("settingsDialog").showModal(); };
$("setSave").onclick = () => {
  settings.rpc = $("setRpc").value.trim();
  settings.prio = Math.max(0, Math.round(Number($("setPrio").value) || 0));
  store.set("amm.rpc2", settings.rpc); store.set("amm.prio", settings.prio);
  connection = new Connection(rpcUrl(), "confirmed");
  $("settingsDialog").close();
  loadPools();
};
const root = document.documentElement;
$("theme").onclick = () => { root.dataset.theme = root.dataset.theme === "night" ? "blue" : "night"; store.set("theme", root.dataset.theme); };
addEventListener("scroll", () => $("nav").classList.toggle("scrolled", scrollY > 8), { passive: true });
const src = cfg.source || "https://github.com/Lean-Client/lean-amm";
$("trustSource").href = $("footSource").href = src;
$("trustVerify").href = solscan("account", program.toBase58()) + "#programVerification";
$("footProgram").href = solscan("account", program.toBase58());
$("feeDocs").href = src + "#opening-a-pool-with-a-fee";

// ------------------------------------------------------------------ start

showView();
render();
tokens.lookup(tokens.POPULAR).then(() => tokens.prices([SOL])).then(render).catch(() => {});
loadPools();
setInterval(() => { if (document.visibilityState === "visible") loadPools(); }, 15000);
setTimeout(async () => {
  const last = store.get("amm.wallet", "");
  const w = usable().find((x) => x.name === last);
  if (!w) return;
  try {
    const r = await w.features["standard:connect"].connect({ silent: true });
    const acc = (r.accounts || w.accounts)[0];
    if (acc) { wallet = w; account = acc; user = new PublicKey(acc.address); onWallet(); }
  } catch {}
}, 400);
