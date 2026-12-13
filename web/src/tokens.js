// What the page knows of tokens: names, icons and prices from Jupiter's public token API (which also says
// whether a token is verified), the user's balances from the chain, and whether the program can pool a
// mint at all: the same checks it makes on chain (Token-2022 extensions that would let the vault drift
// from the pool's count are refused).

import { PublicKey } from "@solana/web3.js";
import * as amm from "./amm.js";
import { SOL, TRUSTED } from "./dayPrices.js";
export { LEAN, TRUSTED, POPULAR } from "./dayPrices.js";

const API = "https://lite-api.jup.ag";
// the backend's cached copies of Jupiter's answers, when there is one (else Jupiter itself)
let backend = "";
export const setBackend = (url) => { backend = url || ""; };

/** Is this URL one of ours (the backend's launch files, the IPFS gateway it pins to, the page)? Others are
 * loaded only for verified tokens: an icon from anyone's server tells them who saw it, and when. */
export const ours = (u) => typeof u === "string" && [backend && backend + "/m/", "https://gateway.pinata.cloud/ipfs/", "https://amm.leanclient.app/"]
  .some((h) => h && u.startsWith(h));
/** A token's icon, if it is safe to load: a verified or vouched-for token's, or one of ours. */
export const iconOf = (t, u = t?.icon) => (u && (t?.verified || t?.trusted || ours(u)) ? u : "");
/** Icons for trusted mints Jupiter may not list yet. */
const ICONS = { LSoLDHpfdqaM4DSe76EX5Yj72ZT14UgLQFb7964QCib: "https://amm.leanclient.app/lsol.png" };
const NAMES_ = { LSoLDHpfdqaM4DSe76EX5Yj72ZT14UgLQFb7964QCib: "Lean Staked SOL" };

const cache = new Map(); // mint → info
const unknown = new Set(); // mints Jupiter does not list: not asked about again
const pricedAt = new Map(); // mint → when its price was last fetched (ms)

/** A backend token (already shaped) into the cache. */
export function remember(t) {
  if (!t) return;
  cache.set(t.mint, { ...t, token2022: t.tokenProgram === amm.TOKEN_2022.toBase58() });
  if (t.usd != null) pricedAt.set(t.mint, Date.now());
}

function fromJupiter(t) {
  return {
    mint: t.id, symbol: TRUSTED[t.id] || t.symbol || "", name: t.name || "", icon: t.icon || "",
    decimals: t.decimals, verified: !!t.isVerified || !!TRUSTED[t.id], trusted: !!TRUSTED[t.id],
    token2022: t.tokenProgram === amm.TOKEN_2022.toBase58(), freezable: !!t.freezeAuthority,
    usd: typeof t.usdPrice === "number" ? t.usdPrice : null, organic: t.organicScoreLabel || "",
    liquidity: t.liquidity || 0,
  };
}

/** What is known of a mint (a stub if nothing yet). */
export function info(mint) {
  const k = typeof mint === "string" ? mint : mint.toBase58();
  const c = cache.get(k);
  if (c) return c.icon || !ICONS[k] ? c : { ...c, icon: ICONS[k], name: c.name || NAMES_[k] || "" };
  return { mint: k, symbol: TRUSTED[k] || "", name: NAMES_[k] || "", icon: ICONS[k] || "", decimals: k === "LSoLDHpfdqaM4DSe76EX5Yj72ZT14UgLQFb7964QCib" ? 9 : null, verified: !!TRUSTED[k], trusted: !!TRUSTED[k], usd: null };
}

export const short = (k) => { const s = typeof k === "string" ? k : k.toBase58(); return s.slice(0, 4) + "…" + s.slice(-4); };

/** A token's label: the trusted by name; others by symbol and the start of their mint, which anyone's
 * fake "USDC" cannot copy. */
export function label(mint) {
  const t = info(mint);
  if (t.trusted) return t.symbol;
  return t.symbol ? `${t.symbol} (${t.mint.slice(0, 4)})` : short(t.mint);
}

async function getJson(url) {
  const r = await fetch(url, { signal: AbortSignal.timeout(8000) });
  if (!r.ok) throw new Error(`${r.status}`);
  return r.json();
}

/** Fills in what Jupiter knows of these mints (100 at a time). */
export async function lookup(mints) {
  const want = [...new Set(mints.map((m) => (typeof m === "string" ? m : m.toBase58())))].filter((m) => !cache.has(m) && !unknown.has(m));
  for (let i = 0; i < want.length; i += 100) {
    const part = want.slice(i, i + 100);
    if (backend) {
      try {
        const got = await getJson(`${backend}/token-info?mints=${part.join(",")}`);
        for (const m of part) { if (got[m]) remember(got[m]); else unknown.add(m); }
        continue;
      } catch { /* then Jupiter */ }
    }
    try {
      for (const t of await getJson(`${API}/tokens/v2/search?query=${part.join(",")}`)) cache.set(t.id, fromJupiter(t));
      for (const m of part) if (!cache.has(m)) unknown.add(m);
    } catch { /* names are a nicety: the page works without them */ }
  }
}

/** Tokens matching a search: by symbol, name or mint. */
export async function search(query) {
  const q = query.trim();
  if (!q) return [];
  if (backend) {
    try {
      const found = await getJson(`${backend}/tokens?q=${encodeURIComponent(q)}`);
      for (const t of found) remember(t);
      return found.map((t) => info(t.mint));
    } catch { /* then Jupiter */ }
  }
  try {
    const found = (await getJson(`${API}/tokens/v2/search?query=${encodeURIComponent(q)}`)).map(fromJupiter);
    for (const t of found) cache.set(t.mint, t);
    // the verified first, then by liquidity
    return found.sort((a, b) => Number(b.trusted) - Number(a.trusted) || Number(b.verified) - Number(a.verified) || b.liquidity - a.liquidity);
  } catch {
    return [];
  }
}

/** Fresh USD prices for these mints (into the cache too). */
export async function prices(mints) {
  // (at most once a minute for each token, and none for tokens Jupiter does not list)
  const now = Date.now();
  const ids = [...new Set(mints.map((m) => (typeof m === "string" ? m : m.toBase58())))]
    .filter((m) => !unknown.has(m) && now - (pricedAt.get(m) || 0) > 60000);
  const out = {};
  if (!ids.length) return out;
  for (const m of ids) pricedAt.set(m, now);
  if (backend) {
    try {
      const got = await getJson(`${backend}/token-info?mints=${ids.join(",")}`);
      for (const [k, t] of Object.entries(got)) if (t) { remember(t); out[k] = t.usd; }
      return out;
    } catch { /* then Jupiter */ }
  }
  try {
    const d = await getJson(`${API}/price/v3?ids=${ids.join(",")}`);
    for (const [k, v] of Object.entries(d)) {
      out[k] = v.usdPrice;
      if (cache.has(k)) cache.get(k).usd = v.usdPrice;
    }
  } catch { /* no market price: the page says so */ }
  return out;
}

/** The user's tokens: SOL and every token account with a balance, largest value first. */
export async function walletTokens(connection, owner) {
  const [sol, classic, t22] = await Promise.all([
    connection.getBalance(owner),
    connection.getParsedTokenAccountsByOwner(owner, { programId: amm.TOKEN }),
    connection.getParsedTokenAccountsByOwner(owner, { programId: amm.TOKEN_2022 }),
  ]);
  const held = new Map([[SOL, { mint: SOL, amount: BigInt(sol), decimals: 9 }]]);
  for (const a of [...classic.value, ...t22.value]) {
    const i = a.account.data.parsed?.info;
    if (!i || i.tokenAmount.amount === "0" || i.mint === SOL) continue;
    const prev = held.get(i.mint);
    held.set(i.mint, { mint: i.mint, amount: (prev?.amount || 0n) + BigInt(i.tokenAmount.amount), decimals: i.tokenAmount.decimals });
  }
  const list = [...held.values()];
  await lookup(list.map((t) => t.mint));
  const value = (t) => (Number(t.amount) / 10 ** t.decimals) * (info(t.mint).usd || 0);
  return list.sort((a, b) => value(b) - value(a));
}

// Token-2022 extensions the program takes (its `harmless`): mint close authority, confidential
// transfers, interest-bearing and scaled amounts, metadata and groups.
const HARMLESS = new Set([3, 4, 10, 25, 18, 19, 20, 21, 22, 23]);
const NAMES = { 1: "a transfer fee", 6: "frozen-by-default accounts", 9: "non-transferable tokens", 12: "a permanent delegate",
  14: "a transfer hook", 16: "confidential transfer fees", 24: "confidential minting", 26: "pausing" };

/** Can the program pool this mint? `{ ok, why }`, from the mint account, as the program checks it. */
export function poolable(account) {
  if (!account) return { ok: false, why: "no such mint on this network" };
  const owner = account.owner.toBase58();
  if (owner !== amm.TOKEN.toBase58() && owner !== amm.TOKEN_2022.toBase58()) return { ok: false, why: "not a token mint" };
  const d = account.data;
  if (d.length < 82 || d[45] !== 1) return { ok: false, why: "not an initialized mint" };
  if (d.length > 82) {
    if (d.length < 166 || d[165] !== 1) return { ok: false, why: "not a mint" };
    for (let o = 166; o + 4 <= d.length;) {
      const t = d.readUInt16LE(o);
      if (t === 0) break;
      if (!HARMLESS.has(t)) return { ok: false, why: `it has ${NAMES[t] || `an unsupported extension (${t})`}, which would let the vault drift from the pool's count` };
      o += 4 + d.readUInt16LE(o + 2);
    }
  }
  return { ok: true, decimals: d[44], token2022: owner === amm.TOKEN_2022.toBase58() };
}

export const isAddress = (s) => { try { return new PublicKey(s.trim()).toBase58() === s.trim(); } catch { return false; } };
