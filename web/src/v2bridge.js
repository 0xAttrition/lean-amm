// Keep v2 data separate from the v1 index. A failed identity check drops every
// v2 route and position. No query string or local storage value enables a program.
import { PublicKey } from "@solana/web3.js";
import { V2_ENABLED, V2_PROGRAM } from "./v2deployment.js";
import * as client from "./v2client.js";
import { plain } from "./trade.js";
import * as tokens from "./tokens.js";

export const live = V2_ENABLED;
export const program = new PublicKey(V2_PROGRAM);
export const state = { status: live ? "loading" : "off", pools: [], positions: [], account:null, reader:null, positionError:false };
const key = x => x.toBase58();
const esc = text => String(text).replace(/[&<>"']/g, c => ({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"}[c]));
export const pct = rate => rate == null ? "Pending" : plain(rate,7) + "%";
export const reason = e => {
  const s = String(e?.message || e);
  return s.length > 190 || /https?:|rpc|api[-_]?key|failed to fetch|^error|^unexpected token/i.test(s)
    ? "Could not confirm the account data. Refresh and try again." : s;
};
let request = 0;
export function clear() {
  request++;
  Object.assign(state,{status:live?"loading":"off",pools:[],positions:[],reader:null,account:null,positionError:false});
}
export function forgetWallet() {
  request++;
  state.positions = []; state.account = null; state.positionError = false;
}
export async function sync(connection, user) {
  if (!live) return;
  const seq = ++request;
  try {
    await client.verifyDeployment(connection);
    const pools = await client.fetchPools(connection,program);
    let positions = [], positionError = false;
    if (user) {
      try { positions = await client.fetchPositions(connection,program,user,pools); }
      catch { positionError = true; }
    }
    if (seq !== request) return;
    Object.assign(state,{pools,positions,account:user,reader:connection,status:"ready",positionError});
    await tokens.lookup(pools.flatMap(p => [p.mintA,p.mintB])).catch(()=>{});
  } catch {
    if (seq === request) Object.assign(state,{pools:[],positions:[],account:null,reader:null,status:"unavailable",positionError:false});
  }
}
export function owned(p) { return state.positions.filter(v => p.address.equals(v.pool)); }
export async function verified(reader, action) {
  if (!live || state.status !== "ready" || reader !== state.reader) throw Error("Wait for the v2 program check.");
  await client.verifyDeployment(reader);
  return action();
}

export function direct(from,to,amount) {
  if (!live || state.status !== "ready") return [];
  const routes = [];
  for (const p of state.pools) {
    const aToB = key(p.mintA) === from;
    if (!p.active || !p.liquidity || p.blocked || p.impaired ||
        key(aToB ? p.mintB : p.mintA) !== to || key(aToB ? p.mintA : p.mintB) !== from) continue;
    let q=null;
    // A route with obsolete fee data must not break quotes in another pool.
    try { q=amount?client.quoteSwap(p,aToB,amount):null; }
    catch { continue; }
    routes.push({kind:"v2",p,aToB,q,out:q?.received ?? 0n,
      decIn:aToB?p.decA:p.decB,decOut:aToB?p.decB:p.decA,
      progIn:aToB?p.progA:p.progB,progOut:aToB?p.progB:p.progA});
  }
  return routes;
}

export function spot(route) {
  const {p,aToB,decIn,decOut} = route;
  const x = Number(p.resA+p.virtA), y = Number(p.resB+p.virtB);
  // Indicative price before token transfer fees. Impact below isolates curve movement.
  const rate = (aToB ? y/x : x/y) * 10 ** (decIn-decOut) * (1-Number(p.rate)/1e9);
  return rate > 0 && Number.isFinite(rate) ? rate : null;
}
export function impact(route,amount) {
  const {p,aToB,q} = route;
  if (!q) return 0;
  const x = aToB ? p.resA+p.virtA : p.resB+p.virtB;
  const net = amount-q.inputFee-(q.onInput?q.total:0n);
  return Number(net)/Number(x+net);
}

export async function swap(reader, payer, quote, priority) {
  const {best:b,amount,min} = quote;
  return verified(reader, async () => {
    const receipt = await client.refreshSwapTx(reader,program,b.p,payer,b.aToB,amount,min,priority);
    if (!receipt.quote || receipt.quote.rate > b.q.rate || receipt.quote.received < min)
      throw Error("The fee or expected output changed. Review this route again.");
    return receipt;
  });
}
const account = k => `<a class="address" target="_blank" rel="noopener" href="https://solscan.io/account/${key(k)}">${key(k)}</a>`;
export function warnings(pair, expanded=false) {
  const list = [...new Set([pair.blocked,...pair.warnings].filter(Boolean))];
  const controls = ["A","B"].map(side => {
    const t = pair["info"+side], saved = pair[side.toLowerCase()];
    const history = saved && (saved.flags !== t.flags || Object.keys(t.authorities).some(name =>
      saved.authorities[name]?.toBase58() !== t.authorities[name]?.toBase58()));
    return `<div class="mint-audit"><b>Token ${side} · ${esc(tokens.label(t.mint))}</b>${account(t.mint)}
      <span>Current flags 0x${t.flags.toString(16)}${saved?" · at creation 0x"+saved.flags.toString(16):""}</span>
      ${history?Object.entries(saved.authorities).filter(([,v])=>v).map(([k,v])=>`<span>Original ${k}</span>${account(v)}`).join(""):""}</div>`;
  }).join("");
  return `${pair.adjustable?'<p class="danger-note"><b>Adjustable pool · effectively unlocked.</b> The sole holder can change the price and reserves while all liquidity is unlocked.</p>':""}
    ${pair.impaired?'<p class="danger-note"><b>Impaired pool.</b> The vault balance is below the amount owed.</p>':""}
    <details class="permissions" ${expanded?"open":""}><summary>${list.length?`Review ${list.length} notice${list.length===1?"":"s"}`:"Mints and permissions"}</summary>
    ${list.length?`<ul>${list.map(x=>`<li>${esc(x)}</li>`).join("")}</ul>`:""}${controls}
    <a href="https://amm.leanclient.app/docs#v2-checks">How to inspect these permissions →</a></details>`;
}

export function swapFacts(quote, fact) {
  const {p,aToB,q} = quote.best;
  const output = aToB ? p.mintB : p.mintA;
  const input = aToB ? p.mintA : p.mintB;
  const quantity = (n,mint) => plain(n, mint.equals(p.mintA) ? p.decA : p.decB) + " " + esc(tokens.label(mint));
  let facts = fact("Route", `V2 · <a href="https://solscan.io/account/${key(p.address)}" target="_blank" rel="noopener">${tokens.short(p.address)} ↗</a>`);
  facts += fact("Current pool fee",pct(p.rate)+(p.dynamic?" · dynamic":"")+(p.schedule?" · scheduled":""));
  if (q) {
    facts += fact("Minimum received",quantity(quote.min,output)) +
      fact("Pool fee",quantity(q.total,q.feeMint)) + fact("Protocol share within fee",quantity(q.protocol,q.feeMint));
    if (q.compounded) facts += fact("Compounded for LPs",quantity(q.compounded,q.feeMint));
    if (q.inputFee) facts += fact("Token fee on input",quantity(q.inputFee,input));
    if (q.outputFee) facts += fact("Token fee on output",quantity(q.outputFee,output));
    facts += fact("Curve impact",(quote.impact*100).toFixed(2)+"%");
  }
  return facts;
}
