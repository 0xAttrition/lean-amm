// Wallet balances, AMM state and staking load independently. Balance reads
// require no signatures. Transaction review stays with each action's owner.
import * as amm from "./amm.js";
import { quoteRemove, U64 } from "./v2.js";
import * as sp from "./stakepool.js";
import * as tokens from "./tokens.js";
import { dailyChange } from "./dayPrices.js";
import { icon, guardIcons } from "./picker.js";

const key = value => typeof value === "string" ? value : value?.toBase58?.();
const SOL = key(amm.WSOL);
const esc = value => String(value).replace(/[&<>"']/g, c =>
  ({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"})[c]);
const positive = n => Number.isFinite(n) && n > 0 ? n : null;
const asset = (mint, amount, decimals) => ({mint:key(mint), amount, decimals});
const units = t => Number(t.amount) / 10 ** t.decimals;
const priceable = t => t.verified || t.trusted || Object.hasOwn(tokens.TRUSTED,t.mint);

// Unlike the swap picker, keep native SOL and wrapped accounts distinct.
// Multiple accounts for the same mint, including non-ATAs, count once each.
export async function readHoldings(connection, owner) {
  const programs = [amm.TOKEN,amm.TOKEN_2022];
  const [balance,...results] = await Promise.allSettled([
    connection.getBalance(owner), ...programs.map(programId =>
      connection.getParsedTokenAccountsByOwner(owner,{programId})),
  ]);
  const issues = [], balances = new Map(), seen = new Set();
  const native = Number.isSafeInteger(balance.value) && balance.value >= 0
    ? asset(SOL, BigInt(balance.value), 9) : null;
  if (!native) issues.push("SOL balance");
  for (const [i,result] of results.entries()) {
    const rows = result.value?.value;
    if (!Array.isArray(rows)) { issues.push(i ? "Token-2022 balances" : "SPL balances"); continue; }
    for (const row of rows) {
      const account = row?.account, id = key(row?.pubkey);
      const info = account?.data?.parsed?.info, n = info?.tokenAmount;
      const prior = balances.get(info?.mint);
      if ((id && seen.has(id)) || (account?.owner && key(account.owner) !== key(programs[i])) ||
          info?.owner !== key(owner) || typeof info.mint !== "string" || info.mint.trim() !== info.mint ||
          !tokens.isAddress(info.mint) || typeof n?.amount !== "string" ||
          !Number.isInteger(n?.decimals) || n.decimals < 0 || n.decimals > 255 ||
          !/^\d{1,20}$/.test(n.amount) || (prior && prior.decimals !== n.decimals)) {
        issues.push("some token accounts");
        continue;
      }
      const amount = BigInt(n.amount);
      if (amount > U64) { issues.push("some token accounts"); continue; }
      if (id) seen.add(id);
      if (!amount) continue;
      balances.set(info.mint,{
        ...asset(info.mint,(prior?.amount ?? 0n)+amount,n.decimals),
        frozen:(prior?.frozen ?? 0n)+(info.state === "frozen" ? amount : 0n),
      });
    }
  }
  return {native,balances,issues:[...new Set(issues)]};
}

// Do not derive a dollar price from arbitrary pool reserves. lSOL uses the
// stake pool's accounting rate before exit fees when that rate is available.
function mark(mint, state, info) {
  // A cached lSOL price can itself have been derived from a previous rate.
  if (mint === state.lsol && state.stakeError) return null;
  if (mint === state.lsol && state.stakePool?.supply > 0n &&
      key(state.stakePool.mint) === mint && mint !== SOL) {
    return positive(mark(SOL,state,info) * sp.rate(state.stakePool));
  }
  const t = info(mint);
  return priceable(t) ? positive(t.usd) : null;
}

const pairAssets = (p,a,b) => [asset(p.mintA,a,p.decA),asset(p.mintB,b,p.decB)];
const v2Ready = s => s.v2?.status === "ready" && s.v2.reader === s.connection;
const positionsReady = s => v2Ready(s) && key(s.v2.account) === key(s.user) && !s.v2.positionError;

// The same launch shape as the AMM feed. This attributes a curve to its
// on-chain creator. It cannot prove who minted the token or which UI was used.
function createdCurve(p,user) {
  return key(p.creator) === key(user) && p.liquidity && !p.impaired && !p.blocked &&
    p.virtB > 0n && p.decA === 6 && p.mode === 1 && p.byTime && !p.infoA.mintAuthority &&
    p.progA.equals(amm.TOKEN) && p.progB.equals(amm.TOKEN) && !p.adjustable;
}

function positions(s, balances, issues) {
  const rows = [], skip = new Set();
  for (const pool of s.pools) {
    if (amm.isCurve(pool)) continue;
    const id = key(pool.lpMint), lp = balances.get(id);
    if (lp && skip.has(id)) { issues.push("duplicate v1 pool"); continue; }
    skip.add(id);
    if (!lp || s.readError || !s.loadedOnce) continue;
    const invalid = lp.amount > pool.shares;
    const {outA,outB} = amm.withdrawQuote(pool,lp.amount);
    rows.push({pool,lp,invalid,principal:pairAssets(pool,outA,outB),fees:[]});
  }
  if (s.readError || !s.loadedOnce) issues.push("v1 pools");
  if (positionsReady(s)) {
    const pools = new Map(s.v2.pools.map(p => [key(p.address),p]));
    for (const pos of s.v2.positions) {
      if (key(pos.owner) !== key(s.user)) continue;
      const pool = pools.get(key(pos.pool));
      if (!pool || skip.has(key(pos.nft))) { issues.push("some v2 positions"); continue; }
      skip.add(key(pos.nft));
      let invalid = Boolean(pool.impaired || pool.blocked || pool.positionBlocked);
      let a = 0n, b = 0n;
      // Locked shares can still earn fees. A zero-liquidity NFT can retain
      // unclaimed fees. Neither case adds any locked principal to the total.
      if (pos.available && !invalid) {
        try { ({netA:a,netB:b} = quoteRemove(pool,pos.available)); }
        catch { invalid = true; }
      }
      rows.push({pool,pos,invalid,principal:pairAssets(pool,a,b),
        fees:pairAssets(pool,pos.netClaimA,pos.netClaimB)});
    }
  } else issues.push("v2 positions");
  return {rows,skip};
}

// The accounting boundary is intentionally small. A contribution, proof
// award, LP receipt or launch market is never added as a second wallet asset.
export function portfolioData(s, held, info = tokens.info) {
  const issues = [...held.issues], unpriced = new Set();
  function value(t) {
    let usd = mark(t.mint,s,info);
    if (!Number.isFinite(units(t)*usd)) usd = null;
    if (usd == null && t.amount > 0n) unpriced.add(t.mint);
    return {...t,usd,value:t.amount === 0n ? 0 : usd == null ? null : units(t)*usd};
  }
  const {rows,skip} = positions(s,held.balances,issues);
  const wallet = [], staking = [], created = [];
  if (held.native?.amount) wallet.push({...value(held.native),native:true});
  for (const entry of held.balances.values()) {
    if (skip.has(entry.mint)) continue;
    const t = value(entry);
    if (t.mint === s.lsol) staking.push({...t,status:"liquid"});
    else wallet.push(t);
  }
  for (const a of s.unstakesReady === false ? [] : s.unstakes) {
    if (key(a.withdrawer) !== key(s.user) || !a.lamports) continue;
    const status = s.epoch?.epoch != null ? sp.unstakeStatus(a,s.epoch.epoch) : "native";
    staking.push({...value(asset(SOL,a.lamports,9)),status,address:key(a.pubkey)});
  }
  if (s.unstakesReady === false) issues.push("native stake accounts");
  if (s.stakeError && held.balances.has(s.lsol)) issues.push("lSOL rate");
  if (v2Ready(s)) for (const p of s.v2.pools) if (createdCurve(p,s.user)) created.push(p);
  for (const row of rows) {
    if (row.invalid) { issues.push("some liquidity positions"); continue; }
    row.principal = row.principal.map(value);
    row.fees = row.fees.map(value);
  }
  const sum = list => list.reduce((n,t) => n+(t.value ?? 0),0);
  const eligible = rows.filter(r => !r.invalid);
  const groups = [
    {label:"Wallet",amount:sum(wallet)},
    {label:"Liquidity",amount:sum(eligible.flatMap(r => r.principal))},
    {label:"Staking",amount:sum(staking)},
    {label:"Unclaimed fees",amount:sum(eligible.flatMap(r => r.fees))},
  ];
  wallet.sort((a,b) => (b.value ?? -1) - (a.value ?? -1));
  return {wallet,staking,positions:rows,created,groups,unpriced:unpriced.size,
    total:groups.reduce((n,g) => n+g.amount,0),issues:[...new Set(issues)]};
}

const fmt = (n,digits=5) => n.toLocaleString("en-US",{maximumFractionDigits:digits});
const amount = t => {
  const n = units(t);
  return n > 0 && n < .00001 ? n.toPrecision(3) : fmt(n);
};
const dollars = new Intl.NumberFormat("en-US",{style:"currency",currency:"USD"});
const money = n => n == null ? "—" : n > 0 && n < .01 ? "&lt;$0.01" : dollars.format(n);
const unitPrice = n => n > 0 && n < 1 ? "$"+n.toPrecision(4) : money(n);
const clock = d => d.toLocaleTimeString([], {hour:"numeric",minute:"2-digit"});
const label = mint => esc(tokens.label(mint).replace(/[\p{Cc}\p{Cf}]/gu," ").trim().slice(0,40));
const art = mint => icon(tokens.info(mint));
const link = (href,text) => `<a class="pf-action" href="${href}">${text}</a>`;
const empty = (text,href,cta) => `<div class="pf-empty">${text} ${href ? link(href,cta) : ""}</div>`;
const title = (name,right="") => `<div class="pf-title"><h2>${name}</h2>${right}</div>`;
const pill = s => `<span class="pf-tag">${s}</span>`;
const panel = (id,heading,body) =>
  `<section class="pf-panel" data-block="${id}" tabindex="-1">${heading}${body}</section>`;

const copySvg = '<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="8" y="8" width="12" height="13" rx="3"/><path d="M5 16H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/></svg>';
const refreshSvg = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M21 10a9 9 0 1 0-2.4 8M21 4v6h-6"/></svg>';
const copy = (address,label) => `<button class="pf-copy" type="button" data-copy="${esc(address)}"
  title="${esc(address)}" aria-label="Copy ${label} ${esc(address)}">${esc(tokens.short(address))} ${copySvg}</button>`;

// A price comparison on identical wallet balances is possible without a
// transaction ledger. Don't turn a deposit or withdrawal into an investment gain.
export function priceMove(asset, baseline) {
  if (!positive(asset.usd) || !positive(baseline?.usd) || asset.amount !== baseline.amount || asset.decimals !== baseline.decimals) return null;
  return 100*(asset.usd/baseline.usd-1);
}

function movement(pct,period) {
  if (!Number.isFinite(pct)) return "";
  const n = Number(pct.toFixed(2));
  return `<small class="pf-move ${n>0?"pf-up":n<0?"pf-down":""}">${n>0?"+":""}${fmt(n,2)}% <span>${period}</span></small>`;
}

function summary(data,at) {
  let end = 0;
  const stops = data.groups.map((g,i) => {
    const start = end;
    end += data.total ? g.amount / data.total * 100 : 0;
    return `var(--pf-${i}) ${start}% ${end}%`;
  });
  const bar = data.total ? `linear-gradient(90deg,${stops.join(",")})` : "var(--paper-3)";
  const ring = data.total ? `conic-gradient(${stops.join(",")})` : "var(--paper-3)";
  const partial = data.issues.length || data.unpriced;
  const excluded = data.unpriced ? `${data.unpriced} unpriced ${data.unpriced===1?"asset":"assets"} excluded` : "";
  const targets = ["wallet","liquidity","stake","liquidity"];
  const legend = data.groups.map((g,i) => `<button type="button" data-jump="${targets[i]}">
    <i style="background:var(--pf-${i})"></i>${g.label}<b>${money(g.amount || (partial ? null : 0))}</b>
    <span>${data.total && g.amount ? fmt(g.amount/data.total*100,1)+"%" : "—"}</span></button>`).join("");
  return `<div class="pf-summary pf-panel">
    <div class="pf-total">
      <div class="pf-kicker">Estimated value <span>USD</span>${partial?"<span>Partial</span>":""}</div>
      <strong>${money(data.total || (partial ? null : 0))}</strong>
      <div class="pf-meta">Wallet read at ${esc(clock(at))}${excluded ? " · "+excluded : ""}</div>
    </div>
    <div class="pf-weights">
      <div class="pf-bar" aria-hidden="true" style="background:${bar}"></div>
      <div class="pf-ring" aria-hidden="true" style="background:${ring}"></div>
      <div class="pf-legend">${legend}</div>
    </div>
    <details><summary>How this estimate works</summary><p>Verified or trusted token prices, plus lSOL at the stake pool rate when available. Values can lag the market. Wallet assets include frozen tokens. Native stake includes the full balance of stake accounts where this wallet can authorize withdrawals, including rent. Lockups can restrict access. Liquidity counts the unlocked share of real reserves. V2 estimates include token transfer fees and show pending earnings separately. Locked shares, Fair Launches and proof awards are excluded.</p></details>
  </div>${data.issues.length ? `<div class="pf-notice" role="status">Unavailable now · ${esc(data.issues.join(", "))}. Refresh to retry.</div>` : ""}`;
}

function holdings(data,baseline,showAll,feed) {
  const limit = 8, visible = showAll ? data.wallet : data.wallet.slice(0,limit);
  const rows = visible.map(t => {
    const meta = tokens.info(t.mint), isWrapped = t.mint === SOL && !t.native;
    const id = t.native ? "native" : t.mint;
    const tags = (t.frozen ? pill("Frozen") : "")+(!priceable(meta) ? pill("Unverified") : "");
    const name = isWrapped ? "Wrapped SOL" : label(t.mint);
    const day = dailyChange(feed,t);
    const visit = priceMove(t,baseline.assets.get(id));
    const move = day != null ? movement(day,"24h") : visit ? movement(visit,"visit") : "";
    return `<div class="pf-hold">
      <div class="pf-asset">${art(t.mint)}<div><b>${name}</b>${tags}
        ${t.native ? '<small>Native</small>' : copy(t.mint,"mint address")}</div></div>
      <span>${amount(t)}${t.frozen && t.frozen<t.amount?`<small>${amount({...t,amount:t.frozen})} frozen</small>`:""}</span>
      <span>${unitPrice(t.usd)}${move}</span>
      <div><b>${money(t.value)}</b><div class="pf-compact"><small>${amount(t)} held</small>${move}</div></div>
    </div>`;
  });
  const more = data.wallet.length <= limit ? "" :
    `<button class="pf-more" type="button" data-all aria-expanded="${showAll}">${showAll ? "Show fewer" : `View all ${data.wallet.length} assets`}</button>`;
  const body = rows.length ? `<div class="pf-hold pf-labels"><span>Asset</span><span>Balance</span><span>Price</span><span>Value</span></div>${rows.join("")}${more}
    <p class="pf-note">24h shows the token’s USD price change from Jupiter. Visit compares prices since ${esc(clock(baseline.at))} for unchanged balances. Neither measures your profit.</p>` :
    empty(data.issues.length ? "No wallet balances loaded." : "No wallet balances yet.");
  return panel("wallet",title("Holdings",link("#swap","Swap")),body);
}

function pair(pool,pos) {
  const a = key(pool.mintA), b = key(pool.mintB);
  return `<div class="pf-asset"><span class="pairicons">${art(a)}${art(b)}</span>
    <div><b>${label(a)} / ${label(b)}</b>${pill(pool.version===2?"V2":"V1")}${pos ? copy(key(pos.nft),"position NFT") : copy(key(pool.address),"pool address")}</div></div>`;
}

function amounts(list) {
  return list.filter(t => t.amount).map(t => `${amount(t)} ${label(t.mint)}`).join(" + ") || "0";
}

function positionValue(list) {
  return list.some(t => t.value == null) ? "—" : money(list.reduce((a,t) => a+t.value,0));
}

function liquidity(s,data) {
  const rows = data.positions.map(({pool,pos,principal,fees,invalid,lp},i) => {
    const locks = pos ? [pos.locked ? `${fmt(pos.locked)} vesting` : "",
      pos.permanent ? `${fmt(pos.permanent)} permanently locked` : ""].filter(Boolean) : [];
    const shares = pos ? `${fmt(pos.available)} unlocked` : `${amount(lp)} LP tokens`;
    const lock = invalid ? "Position unavailable · excluded from estimate" :
      `${shares}${locks.length?" · "+locks.join(" · "):""}`;
    return `<div class="pf-position">
      <div>${pair(pool,pos)}<small class="${invalid?"pf-caution":""}">${lock}</small></div>
      <div><small class="pf-mobile">Unlocked</small><b>${invalid?"—":positionValue(principal)}</b><small>${invalid?"":amounts(principal)}</small></div>
      <div><small class="pf-mobile">Earned fees</small><b>${!pos?"In pool":invalid?"—":positionValue(fees)}</b><small>${!pos?"Included in LP value":invalid?"":amounts(fees)}</small></div>
      <button type="button" class="pf-action" data-position="${i}"${pos&&!invalid&&fees.some(t=>t.amount>0n)?" data-fees":""}>${invalid?"Review":"Manage"}</button>
    </div>`;
  }).join("");
  const status = positionsReady(s) && s.loadedOnce && !s.readError ? "No open liquidity positions." : "No positions loaded.";
  const content = rows ? `<div class="pf-position pf-labels"><span>Pool &amp; shares</span><span>Unlocked</span><span>Earned fees</span></div>${rows}
    <p class="pf-note">V2 fees are unclaimed estimates after token fees. Locked shares can keep earning. V1 includes all LP balances. Manage uses the associated LP account.</p>` : empty(status);
  return panel("liquidity",title("Liquidity",link("#pools","Explore pools")),content);
}

function stake(s,data) {
  const labels = {liquid:"Liquid staking",active:"Delegated SOL",cooling:"Cooling down",ready:"Inactive stake",native:"Native stake"};
  const rows = data.staking.map(t => {
    const note = t.address ? copy(t.address,"stake account") :
      s.stakePool?.supply && !s.stakeError ? `<small>1 lSOL ≈ ${fmt(sp.rate(s.stakePool))} SOL</small>` : "";
    return `<div class="pf-line"${t.status==="ready"?" data-inactive":""}><div class="pf-asset">${art(t.mint)}<div><b>${labels[t.status]}</b>${t.frozen?pill("Frozen"):""}${note}</div></div>
      <div class="pf-end"><b>${money(t.value)}</b><small>${amount(t)} ${label(t.mint)}</small></div></div>`;
  }).join("");
  return panel("stake",title("Staking",link("#stake","Stake &amp; unstake")),rows || empty("No lSOL or native stake accounts loaded."));
}

function launches(s,data) {
  const rows = data.created.map(p => {
    const mint = key(p.mintA), href = `?t=${encodeURIComponent(mint)}&amp;pool=${encodeURIComponent(key(p.address))}#token`;
    return `<div class="pf-line"><div class="pf-asset">${art(mint)}<div><b>${label(mint)} / ${label(key(p.mintB))}</b>${copy(mint,"mint address")}</div></div>
      ${link(href,"View market")}</div>`;
  }).join("");
  const message = v2Ready(s) ? "No v2 launch curves found for this wallet." : "Launch markets are unavailable.";
  return panel("launches",title("Created tokens",link("#launch","Launch")),rows ?
    rows+'<p class="pf-note">V2 launch curves opened by this wallet. The mint creator can differ.</p>' : empty(message));
}

const disconnected = `<div class="pf-guest pf-panel">
  <svg viewBox="0 0 120 100" aria-hidden="true"><g fill="var(--paper)" stroke-width="2" stroke="var(--accent)" stroke-linejoin="round">
    <path fill="var(--tint)" d="M19 31 73 9Q81 6 84 13L98 47 19 59Z"/>
    <rect x="14" y="28" width="88" height="62" rx="13"/>
    <path fill="var(--tint)" d="M101 46H83a13 13 0 0 0 0 26h18a6 6 0 0 0 6-6V52a6 6 0 0 0-6-6Z"/>
    <circle cx="85" cy="59" r="3" fill="var(--accent)"/></g></svg>
  <h1 id="portfolioTitle">Your portfolio</h1><p>See your balances, liquidity and staking alongside Fair Launches and proof earnings.</p>
  <button type="button" class="pf-connect" data-connect>Connect wallet</button><small>Viewing your portfolio requires no transaction.</small>
</div>`;

function shell(address) {
  return `<div class="pf-heading"><h1 id="portfolioTitle">Portfolio</h1>
    <div>${copy(address,"wallet address")}<button type="button" class="pf-reload" data-reload>${refreshSvg} Refresh</button></div>
    </div>
    <div class="pf-feedback" role="status"></div>
    <div class="pf-review" role="region" aria-label="Ready to review" hidden></div>
    <div class="pf-body" aria-busy="true"><div class="pf-panel pf-busy" role="status">Reading wallet balances…</div></div>
    <div class="pf-grid pf-extras">
      ${panel("presales",title("Fair Launches"),'<div data-slot="presales"></div>')}
      ${panel("proofs",title("Proof earnings"),'<div data-slot="proofs"></div>')}
    </div>`;
}

// Bound background metadata work even when a wallet has hundreds of unsolicited
// assets. Holdings outside the lookup budget still show their mint and balance.
async function priceAssets(state,held,signal) {
  const priority = new Set([SOL,...tokens.POPULAR.filter(m => held.balances.has(m))]);
  const data = portfolioData(state,held);
  for (const {pool} of [...data.positions,...data.created.map(pool => ({pool}))]) {
    priority.add(key(pool.mintA)); priority.add(key(pool.mintB));
  }
  const mints = [...new Set([...priority,...data.wallet.map(t => t.mint)])].slice(0,200);
  for (let i=0; i<mints.length && !signal.aborted; i+=80) {
    const batch = mints.slice(i,i+80);
    await tokens.lookup(batch);
    if (signal.aborted) return;
    await tokens.prices(batch);
  }
}

async function readDayPrices(signal) {
  const response=await fetch("/api/market?feed=prices",{
    credentials:"omit",redirect:"error",signal:AbortSignal.any([signal,AbortSignal.timeout(5500)])
  });
  if (!response.ok) throw Error("No daily quotes");
  return response.json();
}

import { tradingResults } from "./performance.js";

function performancePanel(s,balances,history) {
  const ledger=v2Ready(s) && !s.readError && tradingResults({
    feed:history,owner:key(s.user),pools:s.v2.pools,held:balances
  });
  const heading=title("V2 trading results",link("#pairs","Explore pairs"));
  if (!ledger) return panel("results",heading,empty("Trade history is unavailable. Refresh to check again."));
  const {results,recent,partial}=ledger;
  const unit=(n,d,signed=false)=>{
    if (n==null) return "—";
    const digits=String(n<0n ? -n : n).padStart(d+1,"0");
    const frac=d ? digits.slice(-d).replace(/0+$/,"") : "";
    return (n<0n?"−":n>0n&&signed?"+":"")+(d?digits.slice(0,-d):digits)+(frac?"."+frac:"");
  };
  const rows=results.map(r=>`<div class="pf-result">
    <div><b>${label(r.base)} / ${label(r.quote)}</b><small>${copy(r.id,"pool address")} · ${r.count} trade${r.count===1?"":"s"}</small></div>
    ${r.missing?'<div class="pf-gap">Basis unavailable. Trade history or matching wallet balances are incomplete.</div>':
      `<div><small>Open cost</small>${unit(r.cost,r.qd)}</div>
       <div><small>Realized P&amp;L</small>${unit(r.realized,r.qd,true)}</div>
       <div><small>Unrealized P&amp;L</small>${unit(r.unrealized,r.qd,true)}</div>`}
    </div>`).join("");
  const trades=recent.slice(0,20).map(t=>`<div class="pf-trade">
    <span>${t.side==="buy"?"Bought":"Sold"} ${unit(t.size,t.bd)} ${label(t.base)} for ${unit(t.value,t.qd)} ${label(t.quote)}</span>
    <a class="pf-action" href="https://solscan.io/tx/${t.sig}" target="_blank" rel="noopener noreferrer">${new Date(t.time*1000).toLocaleString()} ↗</a>
    </div>`).join("");
  return panel("results",heading,(partial?'<p class="pf-note">Partial history. Some trades may be missing or delayed.</p>':"")+
    (rows?rows+`<p class="pf-explainer">Amounts in each pair’s quote token. Estimates use average cost on finalized Lean v2 swaps through ${new Date(ledger.through*1000).toLocaleString()}. Open P&amp;L uses a full-size sell quote when available. Excludes network fees, transfers and other venues.</p>
    <details class="pf-history"><summary>Recent swaps (${Math.min(20,recent.length)})</summary>${trades}</details>`:
    empty("No swaps for this wallet in the available v2 history.")));
}

export function setupPortfolio({activity,root,snapshot,connect,refresh,manageV1,manageV2,extras,
                                 read = readHoldings, updatePrices = priceAssets, dayPrices = readDayPrices}) {
  let visible = false, owner = null, reader = null;
  let history, reviewMarkup, pricesJob, feed, balances, at, current, baseline, expanded = false, walletJob, extrasJob, timer, lastMarkup;
  const el = selector => root.querySelector(selector);
  const matches = s => visible && owner === key(s.user) && reader === s.connection;

  function reset() {
    walletJob?.abort(); extrasJob?.abort(); pricesJob?.abort();
    walletJob = extrasJob = null;
    history = reviewMarkup = owner = reader = feed = balances = at = current = baseline = lastMarkup = null;
    expanded = false;
    clearTimeout(timer);
    root.replaceChildren();
  }

  // Shortcuts only move to the matching row. No wallet action is called here.
  function review() {
    const box=el(".pf-review");
    if (!box) return;
    const buttons=[];
    const add=(count,kind,noun,suffix="")=>{
      if (count) buttons.push(`<button type="button" data-review="${kind}">${count} ${noun}${count===1?"":"s"}${suffix} <span aria-hidden="true">↓</span></button>`);
    };
    add(root.querySelectorAll('[data-collect="claim"]').length,"claim","Fair Launch claim");
    add(root.querySelectorAll('[data-collect="refund"]').length,"refund","Fair Launch refund");
    add(root.querySelectorAll('[data-fees]').length,"fees","position"," with LP fees");
    add(root.querySelectorAll('[data-inactive]').length,"stake","inactive stake account");
    const html=buttons.length ? `<strong>Ready to review</strong><div>${buttons.join("")}</div>` : "";
    if (reviewMarkup!==html) {
      box.hidden=!html;
      box.innerHTML=reviewMarkup=html;
    }
  }

  // Keep independent nodes alive across pool and price updates. A late result
  // from another wallet can only modify its own detached nodes.
  function refreshExtras() {
    const s = snapshot();
    if (!owner || !matches(s)) return;
    extrasJob?.abort();
    extrasJob = new AbortController();
    const {signal} = extrasJob;
    function slot(id) {
      const node = document.createElement("div");
      node.className = "pf-content";
      node.innerHTML = empty(extras ? "Checking activity…" : "Activity is unavailable.");
      el(`[data-slot="${id}"]`).replaceChildren(node);
      return node;
    }
    const presales = slot("presales"), proofs = slot("proofs");
    review();
    const onReceipts=()=>{if(!signal.aborted && matches(snapshot()))review();};
    if (extras) Promise.resolve().then(() => {
      if (!signal.aborted) return extras({owner:s.user,connection:reader,presales,proofs,signal,onReceipts});
    }).catch(() => {
      if (signal.aborted) return;
      for (const slot of [presales,proofs]) slot.innerHTML = empty("Activity is unavailable. Refresh to retry.");
      review();
    });
  }

  function paint() {
    const s = snapshot();
    if (!owner || !balances || !matches(s)) return;
    current = portfolioData(s,balances);
    const body = el(".pf-body"), details = body.querySelector("details");
    const open = details?.open, swapsOpen = body.querySelector(".pf-history")?.open;
    const previous = document.activeElement;
    const focusIndex = [...body.querySelectorAll("button,summary")].indexOf(previous);
    const markup = summary(current,at)+holdings(current,baseline,expanded,feed)+
      (activity ? performancePanel(s,balances,history) : "")+liquidity(s,current)+
      `<div class="pf-grid">${stake(s,current)}${launches(s,current)}</div>`;
    if (markup === lastMarkup) return;
    body.innerHTML = lastMarkup = markup;
    if (swapsOpen) body.querySelector(".pf-history")?.setAttribute("open","");
    if (open) body.querySelector("details").open = true;
    if (focusIndex >= 0) body.querySelectorAll("button,summary")[focusIndex]?.focus({preventScroll:true});
    guardIcons(body);
    review();
  }

  async function fetchWallet(manual = false) {
    const s = snapshot();
    if (!owner || !matches(s) || walletJob) return;
    walletJob = new AbortController();
    const {signal} = walletJob;
    const button = el("[data-reload]"), body = el(".pf-body");
    const valid = () => !signal.aborted && matches(snapshot());
    button.disabled = true;
    body.setAttribute("aria-busy","true");
    el(".pf-feedback").textContent = "";
    if (manual) refreshExtras();
    try {
      const pools = manual ? Promise.resolve().then(refresh).catch(() => {}) : Promise.resolve();
      // An optional public quote must never delay a wallet read or the action panels.
      pricesJob?.abort();
      const dayJob=pricesJob=new AbortController();
      void Promise.resolve().then(()=>dayPrices(dayJob.signal)).then(result=>{
        if (dayJob.signal.aborted || !valid()) return;
        feed=result;
        paint();
      }).catch(()=>{});
      history=null;
      if (activity) void Promise.resolve().then(activity).then(data=>{
        if (dayJob.signal.aborted || !valid()) return;
        history=data;
        paint();
      }).catch(()=>{});
      const result = await read(reader,s.user);
      if (!valid()) return;
      balances = result;
      at = new Date();
      baseline ??= {at,assets:new Map()};
      paint();
      await Promise.all([pools, updatePrices(snapshot(),result,signal).catch(() => {})]);
      if (!valid()) return;
      paint();
      // Save unit prices for this visit. Compare only equal balances.
      if (!baseline.assets.size) {
        baseline.at = at;
        for (const t of current.wallet) if (t.usd) baseline.assets.set(t.native ? "native" : t.mint,t);
      }
    } catch {
      if (!valid()) return;
      balances = current = lastMarkup = null;
      body.innerHTML = '<div class="pf-panel pf-busy" role="status">Could not read this wallet. Refresh to retry.</div>';
      review();
    } finally {
      if (valid()) {
        button.disabled = false;
        body.setAttribute("aria-busy","false");
        walletJob = null;
      }
    }
  }

  function render() {
    if (!visible) return;
    const s = snapshot();
    if (!matches(s)) {
      reset();
      owner = key(s.user);
      reader = s.connection;
      root.innerHTML = owner ? shell(owner) : disconnected;
      if (owner) { refreshExtras(); void fetchWallet(); }
    } else if (owner) {
      if (at && Date.now() - at.getTime() > 60_000 && !document.hidden && !walletJob) void fetchWallet();
      else paint();
    }
  }

  // After a confirmed transaction, discard any older balance read. This
  // refresh leaves action panels intact, including the claim being reviewed.
  function refreshBalances() {
    if (!visible || !owner || !matches(snapshot())) return;
    walletJob?.abort();
    walletJob = null;
    return fetchWallet();
  }

  function show(on) {
    visible = Boolean(on);
    if (visible) render();
    else if (root.firstChild) reset();
  }

  root.addEventListener("click", async event => {
    const button = event.target.closest("button");
    if (!button || !visible || !matches(snapshot())) return;
    const action = button.dataset;
    if ("connect" in action) return connect();
    if ("reload" in action) return fetchWallet(true);
    if ("all" in action) {
      expanded = !expanded;
      paint();
      el("[data-all]")?.focus({preventScroll:true});
    }
    if (action.review) {
      const selector={stake:"[data-inactive]",fees:"[data-fees]",claim:'[data-collect="claim"]',refund:'[data-collect="refund"]'}[action.review];
      const row=selector && el(selector)?.closest(".pf-line,.pf-position");
      if (row) {
        row.tabIndex=-1;
        row.focus({preventScroll:true});
        row.scrollIntoView({block:"center"});
      }
      return;
    }
    if (action.jump) {
      const target = el(`[data-block="${action.jump}"]`);
      target?.focus({preventScroll:true});
      target?.scrollIntoView({block:"start"});
    }
    if (action.copy) {
      let feedback = "Address copied";
      try { await navigator.clipboard.writeText(action.copy); }
      catch { feedback = "Copy this address · "+action.copy; }
      if (!root.contains(button)) return;
      const notice = el(".pf-feedback");
      notice.textContent = feedback;
      clearTimeout(timer);
      timer = setTimeout(() => { notice.textContent = ""; },4000);
    }
    if ("position" in action) {
      const row = current?.positions[Number(action.position)];
      if (!row) return;
      if (row.pos) manageV2(row.pool,key(row.pos.nft));
      else manageV1(key(row.pool.address));
    }
  });
  return {show,render,refreshBalances,refreshExtras};
}
