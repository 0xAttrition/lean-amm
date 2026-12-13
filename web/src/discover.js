// Public mainnet discovery. No wallet reads or signatures. Cross-links are
// keyed only by addresses. A symbol, a name and a program ID are different.
import * as tokens from "./tokens.js";
import { openingValue, warmLaunchPrices, launchTerms } from "./launchValuation.js";
import { icon, guardIcons } from "./picker.js";
import { V2_PROGRAM } from "./v2deployment.js";

const CHAIN = "mainnet-beta";
const VAULT = "AE7m5Xh5aSFEBLsxV2Jukm87yswsC7QnNAt8iSvLkJEj";
const feeds = {programs:"/api/programs?cluster="+CHAIN,sales:"/presales.json",
  bounties:"/api/bounties",proofs:"/api/proof-activity"};
const names = {markets:"Markets",sales:"Fair Launches",programs:"Programs",proofs:"Proofs",bounties:"Bounties",creators:"Creators"};
const order = Object.keys(names);
const categoryName = id=>id==="sales"?names[id]:names[id].toLowerCase();
const sec = () => Math.floor(Date.now()/1000);
const address = k => typeof k==="string" && /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(k) && tokens.isAddress(k);
const valueOf = k => typeof k==="string" ? k : k?.toBase58?.();
const clean = (s,n=110) => typeof s==="string" ? s.replace(/[\p{Cc}\p{Cf}]/gu," ").trim().slice(0,n) : "";
const esc = s => String(s).replace(/[&<>"']/g,c=>({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"})[c]);
const short = tokens.short;
const count = n => Number.isSafeInteger(n) && n>=0;
const number = n => Number.isFinite(n) && n>=0 ? n : null;
const text = (n,name) => `${n} ${name}${n===1?"":"s"}`;
const demand = ok => { if(!ok) throw Error("Incomplete mainnet index"); };

function rowsOf(list,parse,partial=false) {
  demand(Array.isArray(list));
  const seen = new Set(), rows = [];
  for (const x of list) {
    try {
      const row = parse(x);
      if (!row || seen.has(row.id)) continue;
      seen.add(row.id);
      rows.push(row);
    } catch { partial=true; }
  }
  return {rows,partial};
}

// Directory free_count already excludes duplicate statements represented by
// a counted bounty. Activity rows are receipts and must never be added again.
function program(p) {
  demand(p.cluster===CHAIN && address(p.address));
  const c = p.counts || {};
  const available = p.records_here===true && [p.free_count,c.model,c.source,c.bytecode].every(count);
  const levels = available ? [[c.bytecode,"bytecode"],[c.source,"source"],[c.model+p.free_count,"model"]].filter(([n])=>n) : [];
  const build = ({match:"Build match",stale:"Stale build",differs:"Build differs",none:"No build pin"})[p.build_match];
  const flags = c.flagged>0 || c.stale>0 || ["stale","differs"].includes(p.build_match);
  const frozen = p.facts?.frozen;
  return {
    id:p.address,name:clean(p.name,72)||short(p.address),description:clean(p.description,200),
    read:count(p.facts?.read_at) ? p.facts.read_at : 0,
    frozen:frozen==="frozen"?"Frozen":frozen==="upgradeable"?"Upgradeable":"Authority unknown",
    scope:levels.map(([n,k])=>n+" "+k).join(" · ") || (available?"No proofs indexed":"Coverage unknown"),
    hasProof:levels.length>0,flags,build:typeof build==="string"?build:"Build unknown",
  };
}

function sale(s) {
  const start=Date.parse(s.opens)/1000, end=Date.parse(s.closes)/1000;
  demand([s.presale,s.mint,s.launcher].every(address) && ["notice","open","filled"].includes(s.phase) && (s.phase!=="filled"||s.full===true) &&
    ["SOL","USDC"].includes(s.currency) && Number.isFinite(start) && start<end &&
    [s.raised,s.maximum].every(n=>typeof n==="string" && /^\d{1,22}(?:\.\d{1,10})?$/.test(n)) &&
    +s.maximum>0 && typeof s.full==="boolean");
  const stats=s.creatorStats, keys=["total","launched","refunding","cancelled"];
  const valid=stats && keys.every(k=>count(stats[k])) && stats.total>0 &&
    stats.total>=stats.launched+stats.refunding+stats.cancelled;
  return {id:s.presale,mint:s.mint,creator:s.launcher,program:address(s.program)?s.program:null,
    name:clean(s.name,72)||clean(s.symbol,16)||short(s.mint),symbol:clean(s.symbol,16),
    start,end,upcoming:s.phase==="notice",filled:s.phase==="filled",full:s.full,raised:+s.raised,maximum:+s.maximum,currency:s.currency,
    starting_fdv:s.starting_fdv,opening_pool_fdv:s.opening_pool_fdv,token_supply:s.token_supply,
    virtual_curve:s.virtual_curve===true,custom_token:s.custom_token===true,features:launchTerms(s),stats:valid?stats:null};
}

function bounty(b) {
  demand(b.market===VAULT && address(b.address) && b.statement?.cluster===CHAIN &&
    ["sol","lean"].includes(b.kind) && typeof b.reward==="string" && /^\d{1,20}$/.test(b.reward));
  const active = b.state==="open" && b.chain_state && b.canonical===true && b.superseded===false &&
    (b.submission_enabled===true || (!b.directory && b.submission_enabled!==false));
  const state = b.superseded ? "Superseded" : b.state==="closed" ? "Closed" :
    b.state==="open" ? "Paused" : b.state==="awarded" ? "Awarded" : "Review vault";
  const id=b.directory?.program_id || b.program_id;
  return {id:b.address,name:clean(b.statement.title)||short(b.address),program:address(id)?id:null,
    sponsor:address(b.sponsor)?b.sponsor:null,active:!!active,expires:count(b.expiry)?b.expiry:0,state,
    created:count(b.posted?.time)?b.posted.time:0,reward:Number(b.reward)/10**(b.kind==="sol"?9:6),
    currency:b.kind.toUpperCase()};
}

function proof(x) {
  const free=x.kind==="free";
  demand(address(x.prover) && count(x.time) &&
    (free ? typeof x.id==="string" && /^[0-9a-f]{64}$/.test(x.id) && x.status==="accepted" :
      x.kind==="vault" && address(x.id) && count(x.index)));
  // A failed, expired or pending submission is not a checked proof.
  if(!["paid","accepted"].includes(x.status)) return null;
  return {id:free?x.id:x.id+"/"+x.index,record:x.id,name:clean(x.title)||short(x.id),prover:x.prover,
    program:address(x.program)?x.program:null,time:x.time,free,paid:x.status==="paid",
    href:(free?"/proofs/":"/bounties/")+x.id};
}

export function readDiscoverFeed(kind,data) {
  demand(data && typeof data==="object");
  if(kind==="bounties")return rowsOf(data.bounties,bounty);
  demand(data.cluster===CHAIN);
  if(kind==="programs")return rowsOf(data.programs,program);
  if(kind==="sales"){
    demand(count(data.unreadable));
    return rowsOf(data.presales,sale,data.unreadable>0 || data.truncated===true);
  }
  demand(kind==="proofs" && data.market===VAULT && typeof data.partial==="boolean");
  return rowsOf(data.items,proof,data.partial);
}

export function discoverMarkets(list,legacyProgram) {
  return rowsOf(list,p=>{
    demand([p.base,p.quote,p.id].every(address) && ["v1","v2","meteora"].includes(p.version));
    const local=!p.external && p.version!=="meteora";
    const expected=p.version==="v2"?V2_PROGRAM:valueOf(legacyProgram);
    const observed=valueOf(p.pool?.program);
    const identity=p.version==="v2"?observed===expected:!observed||observed===expected;
    const program=local && address(expected) && identity &&
      (!p.pool?.address || valueOf(p.pool.address)===p.id)?expected:null;
    const creator=program && p.version==="v2"?valueOf(p.pool?.creator):null;
    const warnings=!!(p.pool?.impaired||p.pool?.blocked);
    return {id:p.id,base:p.base,quote:p.quote,program,creator:address(creator)?creator:null,
      name:[p.base,p.quote].map(k=>clean(tokens.label(k),32)).join(" / "),
      venue:local?(p.version==="v2"?"Lean AMM v2":"Lean AMM v1"):"Meteora",
      external:!local,price:number(p.price),change:Number.isFinite(p.change)?p.change:null,
      volume:number(p.volume),floor:!!p.volumeLowerBound,trades:number(p.trades),
      created:count(p.createdAt)?p.createdAt:0,saved:!!p.saved,warnings,
      href:`/?t=${p.base}&market=${p.id}#token`};
  });
}

function creatorRecords(sales,markets) {
  const records=new Map();
  function entry(id) {
    if(!records.has(id))records.set(id,{id,sales:[],markets:[],stats:null});
    return records.get(id);
  }
  for(const s of sales){
    const creator=entry(s.creator);
    creator.sales.push(s);
    if(s.stats)creator.stats=s.stats;
  }
  for(const p of markets)if(p.creator)entry(p.creator).markets.push(p);
  return [...records.values()].sort((a,b)=>(b.stats?.total??b.sales.length)-(a.stats?.total??a.sales.length) ||
    b.markets.length-a.markets.length || a.id.localeCompare(b.id));
}

export function discoverIndex(feeds,now=sec()) {
  const rows = k => feeds[k]?.rows || [];
  const programs = [...rows("programs")].sort((a,b)=>b.read-a.read || a.name.localeCompare(b.name));
  const markets = [...rows("markets")].sort((a,b)=>(b.volume??-1)-(a.volume??-1) ||
    (b.trades??-1)-(a.trades??-1) || b.created-a.created || a.id.localeCompare(b.id));
  const sales = rows("sales").filter(s=>s.end>now).map(s=>({...s,when:s.upcoming?s.start:s.end}))
    .sort((a,b)=>Number(b.upcoming)-Number(a.upcoming) || a.when-b.when);
  const bounties = rows("bounties").map(b=>({...b,open:b.active && b.expires>now}))
    .sort((a,b)=>Number(b.open)-Number(a.open)||b.created-a.created);
  const vaults = new Map(bounties.map(b=>[b.id,b]));
  const proofs = rows("proofs").map(p=>({...p,program:p.free?p.program:vaults.get(p.record)?.program || null}))
    .sort((a,b)=>b.time-a.time);
  const byProgram = new Map(programs.map(p=>[p.id,p]));
  const recent = new Map();
  for(const p of proofs)if(p.program && !recent.has(p.program))recent.set(p.program,p);
  return {markets,sales,programs,proofs,bounties,creators:creatorRecords(sales,markets),byProgram,recent};
}

export function searchDiscover(index,query) {
  const parts = clean(query,160).split(/\s+/).filter(Boolean);
  if(!parts.length)return index;
  const matches=(...terms)=> {
    const value=terms.filter(Boolean).join(" ").toLowerCase();
    return parts.every(term=>address(term) || /^[0-9a-f]{64}$/.test(term)
      ? terms.includes(term) : value.includes(term.toLowerCase()));
  };
  const related = row=>[row.name,row.id,row.program,index.byProgram.get(row.program)?.name];
  const token = k=>[k,tokens.info(k).symbol,tokens.info(k).name];
  // A token ticker can also be the first word of every venue name.
  // Resolve an exact symbol before broadening the search to venue labels.
  const exact=parts.length===1 ? index.markets.filter(p=>[p.base,p.quote].some(k=>
    tokens.info(k).symbol?.toLowerCase()===parts[0].toLowerCase())) : [];
  return {
    markets:exact.length ? exact : index.markets.filter(p=>matches(...related(p),...token(p.base),...token(p.quote),p.venue,p.creator)),
    sales:index.sales.filter(s=>matches(names.sales,...related(s),s.symbol,s.mint,s.creator,s.currency,s.upcoming?"upcoming":"live")),
    programs:index.programs.filter(p=>matches(...related(p),p.description,p.scope,p.frozen,p.build)),
    proofs:index.proofs.filter(p=>matches(...related(p),p.prover,p.free?"free proof":"bounty proof",p.paid?"paid":"accepted")),
    bounties:index.bounties.filter(b=>matches(...related(b),b.currency,b.sponsor,b.open?"open":b.state)),
    creators:index.creators.filter(c=>matches(c.id,...c.sales.flatMap(s=>[s.name,s.symbol,s.mint,s.id]),
      ...c.markets.flatMap(p=>[p.name,p.base,p.id]))),
  };
}

const usd = new Intl.NumberFormat("en-US",{style:"currency",currency:"USD",maximumSignificantDigits:5});
const numberFmt = new Intl.NumberFormat("en-US",{maximumSignificantDigits:6});
const compact = new Intl.NumberFormat("en-US",{notation:"compact",maximumFractionDigits:2});
const dateFmt = new Intl.DateTimeFormat(undefined,{month:"short",day:"numeric",hour:"numeric",minute:"2-digit"});
const relative = time=>{
  const d=sec()-time;
  return !time || d < -60 ? "Time unknown" : d<60 ? "Just now" : d<3600 ? Math.floor(d/60)+"m ago" :
    d<86400 ? Math.floor(d/3600)+"h ago" : Math.floor(d/86400)+"d ago";
};
const arrow = '<span class="dc-arrow" aria-hidden="true">→</span>';
const idLink = id=>"/p/"+id;
const historyLink = id=>"/presales/creator/"+id+"/"+CHAIN;
const tag = (body,style="")=>`<span class="dc-tag ${style}">${body}</span>`;
const note = (body,cls="")=>`<p class="dc-note ${cls}">${body}</p>`;
const more = (id,body)=>`<button type="button" class="dc-more" data-category="${id}">${body} ${arrow}</button>`;
const programLink=(id,index)=>id?`<a class="dc-related" href="${idLink(id)}" title="${id}">${esc(index.byProgram.get(id)?.name||short(id))}</a>`:"";
const mark = id=>{
  // Deterministic decorative mark. Each link also displays a shortened address.
  let h=0;
  for(const c of id)h=(Math.imul(h,33)^c.charCodeAt(0))>>>0;
  const path=Array.from({length:25},(_,i)=>h&(1<<(3*Math.floor(i/5)+Math.min(i%5,4-i%5)))?
    `M${i%5} ${Math.floor(i/5)}h1v1h-1z`:"").join("");
  return `<svg class="dc-mark" viewBox="-1.2 -1.2 7.4 7.4" aria-hidden="true" style="--h:${160+h%118}"><path fill="currentColor" d="${path}"/></svg>`;
};

function evidence(row,index) {
  const id=row.program;
  if (!id) return `<span class="dc-muted">${row.external?"External venue":"Program unknown"}</span>`;
  const p=index.byProgram.get(id), receipt=index.recent.get(id);
  return `<div class="dc-evidence">
    <a href="${idLink(id)}" title="Program ${id}" class="${p?.flags?"dc-warn":""}">${esc(p?.scope || "View program")}</a>
    ${p?`<small>${p.flags?"Review flags · ":""}${esc(p.build)}</small>`:""}
    ${receipt?`<a class="dc-receipt" href="${receipt.href}" title="${esc(receipt.name)}">Recent proof ↗</a>`:""}
  </div>`;
}

function marketRow(p,index,limit) {
  const change=p.change==null?"—":(p.change>0?"+":"")+p.change.toLocaleString("en-US",{maximumFractionDigits:2})+"%";
  const volume=p.volume==null?"—":(p.floor?"≥ ":"")+"$"+compact.format(p.volume);
  const level=limit>0 && p.volume>0 ? Math.min(100,p.volume/limit*100) : 0;
  const ticker=clean(tokens.info(p.base).symbol,18)||short(p.base);
  return `<div class="dc-market dc-item">
    <button class="dc-star" type="button" data-star="${p.id}" aria-label="Save ${esc(p.name)}" aria-pressed="${p.saved}">${p.saved?"★":"☆"}</button>
    <a href="${esc(p.href)}" class="dc-pair">
      <span class="pairicons">${icon(tokens.info(p.base))}${icon(tokens.info(p.quote))}</span>
      <span><b>${esc(ticker)} <span>/ ${esc(clean(tokens.label(p.quote),20))}</span></b>
        <small>${p.venue} · <span>${short(p.base)}</span></small>${p.warnings?tag("Check pool","dc-alert"):""}</span></a>
    <div class="dc-amount"><b>${p.price==null?"—":usd.format(p.price)}</b>
      <small class="${p.change>0?"dc-good":p.change<0?"dc-bad":""}">${change}</small></div>
    <div class="dc-amount"><b>${volume}</b>
      ${level?`<span class="dc-meter" aria-hidden="true"><i style="width:${level}%"></i></span>`:""}</div>
    <div class="dc-program-link">${evidence(p,index)}</div>
  </div>`;
}

function saleRow(s,index) {
  const when=esc(dateFmt.format(s.when*1000)), percent=Math.min(100,s.raised/s.maximum*100);
  const state=s.upcoming?(s.start>sec()?"Upcoming":"Check status"):s.full?"Full":"Live";
  const stats=s.stats, opening=openingValue(s);
  return `<div class="dc-item dc-sale">
    <div class="dc-line"><a href="/presales/${s.id}" title="Mint ${s.mint}">${esc(s.name)} ${arrow}</a>
      ${tag(state,state==="Live"?"dc-positive":"")}</div>
    <div class="dc-line dc-details"><span>${s.upcoming?"Opens":s.filled?"Launch from":"Closes"} ${when}</span>
      <span>${numberFmt.format(s.raised)} / ${numberFmt.format(s.maximum)} ${s.currency}</span></div>
    <progress aria-label="Fair Launch funding toward hard cap" value="${percent}" max="100"></progress>
    <div class="dc-line dc-details dc-opening" title="${esc(opening?.title||"Opening valuation unavailable")}"><span>Starting cap · full supply</span><b>${esc(opening?.text||"—")}</b></div>
    ${opening?.price ? `<div class="dc-details"><span>Pool opens at ≈ ${esc(opening.price)}</span></div>` : ""}
    ${s.features.length ? `<div class="dc-details"><span>${esc(s.features.join(" · "))}</span></div>` : ""}
    <div class="dc-sale-bottom"><a class="dc-related" href="${historyLink(s.creator)}" title="${s.creator}">Creator ${short(s.creator)} ↗</a>
      ${stats?`<span>${stats.launched} launched · ${stats.total} announced</span>`:""}</div>
    ${s.program?`<div class="dc-association"><span>Launch program</span>${evidence(s,index)}</div>`:""}
  </div>`;
}

function programRow(p) {
  return `<a class="dc-item dc-record" href="${idLink(p.id)}" title="${p.id}">
    ${mark(p.id)}<span class="dc-label"><b>${esc(p.name)}</b>
      <small>${short(p.id)} · ${esc(p.frozen)}</small>
      <small>${p.read?"Account read "+relative(p.read).toLowerCase():"Account read unavailable"}</small></span>
    <span class="dc-end">${tag(esc(p.scope),p.flags?"dc-alert":p.hasProof?"":"dc-plain")}
      <small class="${p.flags?"dc-warn":""}">${p.flags?"Review flags · ":""}${esc(p.build)}</small></span>
  </a>`;
}

function proofRow(p,index) {
  return `<div class="dc-item dc-entry"><a href="${p.href}">${esc(p.name)} ${arrow}</a>
    <div class="dc-details">${tag(p.free?"Free proof":p.paid?"Paid bounty":"Accepted")}
      ${programLink(p.program,index)}<span title="${p.prover}">By ${short(p.prover)}</span><span>${relative(p.time)}</span>
    </div></div>`;
}

function bountyRow(b,index) {
  return `<div class="dc-item dc-line dc-vault">
    <div><a href="/bounties/${b.id}">${esc(b.name)} ${arrow}</a>
      <div class="dc-details">${programLink(b.program,index)}
        <span>${b.open?"Closes "+esc(dateFmt.format(b.expires*1000)):relative(b.created)}</span></div>
    </div>
    <div class="dc-end"><b>${numberFmt.format(b.reward)} ${b.currency}</b>
      ${tag(b.open?"Open":b.state,b.open?"dc-positive":"dc-plain")}</div>
  </div>`;
}

function creatorRow(c) {
  const stats=c.stats, count=stats?.total??c.sales.length;
  const known=[...c.sales.map(s=>s.symbol||s.name),...c.markets.map(p=>p.name)];
  const facts=stats?[[stats.launched,"launched"],[stats.refunding,"refunding"],[stats.cancelled,"cancelled or reclaimed"]]:[];
  return `<div class="dc-item dc-creator">
    <a href="${historyLink(c.id)}" class="dc-line" title="${c.id}"><span>${mark(c.id)}${short(c.id)}</span>History ${arrow}</a>
    <small>${esc(known.slice(0,2).join(" · "))}</small>
    <div class="dc-details"><span>${count} ${stats?"":"current "}${count===1?"Fair Launch":names.sales}</span>
      ${facts.map(([n,k])=>`<span>${n} ${k}</span>`).join("")}
      ${c.markets.length?`<span>${text(c.markets.length,"v2 pool")}</span>`:""}</div>
  </div>`;
}

const limits={markets:5,sales:3,programs:4,proofs:4,bounties:3,creators:3};
const links={markets:["/#pairs","All pairs"],sales:["/presales","View all"],programs:["/proofs","Directory"],
  proofs:["/proofs","Proofs"],bounties:["/bounties","View vaults"]};
const titles={markets:"Trending markets",sales:names.sales,programs:"Program checks",
  proofs:"Recent proofs",bounties:"Bounties",creators:"Creator history"};
const tips={
  markets:"Ranked by reported 24h USD volume. ≥ marks partial volume. Program proofs apply to specific statements. They do not certify a token or pool.",
  sales:"Starting cap = opening pool price × full supply. Dollar estimates use recent quotes.",
  programs:"Account reads reflect the last Directory scan. Proof counts are distinct statements by level.",
  proofs:"Accepted submissions can cover the same statement. Open a receipt to inspect its assumptions.",
  bounties:"Vault rewards are shown before fees. Check the vault for current submission terms.",
  creators:"Track records follow wallet addresses. Open History for past Fair Launch outcomes.",
};
const heading=(id,label)=>{
  const link=links[id];
  return `<div class="dc-heading"><h2>${esc(label)}</h2>${link?`<a href="${link[0]}">${link[1]} ${arrow}</a>`:""}</div>`;
};

function section(id,all,index,opts,feeds) {
  const overview=opts.category==="all", filtered=!!opts.query;
  const sources=(id==="creators"?["sales","markets"]:[id]).map(k=>feeds[k]);
  const failed=sources.some(x=>x===null), pending=sources.some(x=>x===undefined);
  const partial=failed||sources.some(x=>x?.partial);
  if(overview && filtered && !all.length)return "";
  let rows=all, title=overview&&!filtered?titles[id]:names[id];
  if(id==="programs" && overview && !filtered)rows=[...all.filter(p=>p.hasProof),...all.filter(p=>!p.hasProof)];
  if(id==="markets" && overview && !filtered && !all.some(p=>p.volume>0)) title="Markets";
  const showing=rows.slice(0,overview?limits[id]:opts.limit);
  const header=heading(id,title);
  const status=!rows.length?(pending?"Loading…":failed?"Feed unavailable. Try Refresh.":partial?"Some records are unavailable.":
    filtered?"No matches in this category.":id==="sales"?"No live or upcoming Fair Launches.":"Nothing indexed yet."):"";
  const titleRow=id==="markets" && rows.length?
    '<div class="dc-market dc-caption"><span></span><span>Pair</span><span>Price · 24h</span><span>24h vol.</span><span>Program proofs</span></div>':"";
  const draw={markets:marketRow,sales:saleRow,programs:programRow,proofs:proofRow,bounties:bountyRow,creators:creatorRow}[id];
  const body=showing.map(row=>draw(row,index,rows[0]?.volume)).join("");
  const rest=all.length>showing.length?(overview?more(id,`View all ${all.length} ${categoryName(id)}`):
    '<button type="button" class="dc-more" data-more>Show more</button>'):"";
  return `<section class="dc-panel dc-${id}">
    ${header}${titleRow}${body}${rest}
    ${status?note(status,failed?"dc-warn":""):note(tips[id])}
    ${partial && rows.length?note("Some records are missing from this view.","dc-warn"):""}
  </section>`;
}

const shell=`<header class="dc-header">
  <div><h1 id="discoverTitle">Discover</h1>
    <p>Find markets and Fair Launches on Solana. Check the programs behind them.</p></div>
  <button type="button" class="dc-sync" data-refresh>
    <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M21 10a9 9 0 1 0-2.4 8M21 4v6h-6"/></svg>
    Refresh</button>
</header>
<div class="dc-search" role="search">
  <svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="10.5" cy="10.5" r="6.8"/><path d="m16 16 5 5"/></svg>
  <input type="search" aria-label="Search tokens, Fair Launches, programs, proofs, bounties or creators"
    placeholder="Search by name or address" autocomplete="off" maxlength="160" spellcheck="false">
  <kbd aria-hidden="true">/</kbd><button type="button" hidden data-discover-clear>Clear</button>
</div>
<div class="dc-tabs" role="group" aria-label="Filter discoveries"></div>
<div class="dc-feedback" role="status"></div>
<div class="dc-panels"></div>`;

async function readPublic(url,signal) {
  const response=await fetch(url,{credentials:"omit",referrerPolicy:"no-referrer",redirect:"error",
    signal:AbortSignal.any([signal,AbortSignal.timeout(14000)])});
  if(!response.ok)throw Error("Unavailable");
  return response.json();
}

export function setupDiscover({root,markets,legacyProgram,read=readPublic}) {
  let visible=false, request, previous="", lastFeed=0, lastMarket=0;
  const busy=new Set(), opts={category:"all",query:"",limit:24};
  const results={};
  root.innerHTML=shell;
  const get=sel=>root.querySelector(sel);
  const input=get("input"),tabs=get(".dc-tabs"),panels=get(".dc-panels");
  const categories={all:"All",...names};
  tabs.innerHTML=Object.entries(categories).map(([id,name])=>`<button type="button" data-category="${id}">${name}<span></span></button>`).join("");
  const select=id=>tabs.querySelector(`[data-category="${id}"]`);

  function paint(){
    if(!visible)return;
    const index=discoverIndex(results), filtered=searchDiscover(index,opts.query);
    const querying=!!opts.query, overview=opts.category==="all";
    get("[data-discover-clear]").hidden=!querying;
    get("kbd").hidden=querying;
    get("[data-refresh]").disabled=busy.size>0;
    for(const id of Object.keys(categories)){
      const button=select(id);
      button.setAttribute("aria-pressed",String(opts.category===id));
      button.querySelector("span").textContent=id==="all"||!querying?"":String(filtered[id].length);
    }
    const sections=overview?order:[opts.category];
    const total=sections.reduce((n,k)=>n+filtered[k].length,0);
    const missing=["markets",...Object.keys(feeds)].filter(k=>results[k]===null || results[k]?.partial);
    let status=querying?(busy.size?"Searching available records…":total?text(total,"result"):"No matching results."):"";
    if(missing.length)status+=(status?" · ":"")+"Incomplete data for "+missing.map(categoryName).join(", ")+".";
    get(".dc-feedback").textContent=status;
    const content=sections.map(k=>section(k,filtered[k],index,opts,results)).join("") ||
      `<div class="dc-panel dc-zero">${busy.size?"Checking the indexes…":"Try a mint, program address or fewer words."}</div>`;
    panels.classList.toggle("dc-wide",!overview);
    if(previous===content)return;
    previous=content;
    const star=document.activeElement?.dataset?.star;
    panels.innerHTML=content;
    guardIcons(panels);
    if(address(star))get(`[data-star="${star}"]`)?.focus({preventScroll:true});
  }

  async function load(k) {
    if(busy.has(k))return;
    const {signal}=request;
    busy.add(k);
    try{
      const data=k==="markets"?discoverMarkets(await markets.snapshot(),legacyProgram):
        readDiscoverFeed(k,await read(feeds[k],signal));
      if(!signal.aborted){
        results[k]=data;
        if (k==="sales" && data.rows.length) warmLaunchPrices(paint);
      }
    }catch{
      if(!signal.aborted)results[k]=null;
    }finally{
      if(!signal.aborted){busy.delete(k);paint();}
    }
  }

  function refresh(force=false){
    if(!visible || (!force && document.hidden))return;
    const now=Date.now();
    if(force || now-lastFeed>=60000) {
      lastFeed=now;
      for(const id of Object.keys(feeds))void load(id);
    }
    // Refresh market rows from the shared cache after the app's initial pool
    // read and during its regular renders. The market service owns its TTL.
    if(force || now-lastMarket>=10000 || !results.markets?.rows.some(p=>!p.external)){
      lastMarket=now;
      void load("markets");
    }
    paint();
  }

  function search(){
    opts.query=clean(input.value,160);
    opts.limit=24;
    const url=new URL(location.href);
    if(opts.query)url.searchParams.set("q",opts.query);
    else url.searchParams.delete("q");
    try{ history.replaceState(history.state,"",url); } catch { /* Local filtering works without history. */ }
    paint();
  }
  input.addEventListener("input",search);
  root.addEventListener("click",e=>{
    const button=e.target.closest("button");
    if(!visible || !button)return;
    const action=button.dataset;
    if("refresh" in action)refresh(true);
    if("discoverClear" in action){input.value="";search();input.focus();}
    if(action.category){
      opts.category=action.category;opts.limit=24;paint();
      if(!tabs.contains(button)){select(opts.category).focus({preventScroll:true});tabs.scrollIntoView({block:"start"});}
    }
    if("more" in action){opts.limit+=24;paint();}
    if(action.star){
      const item=results.markets?.rows.find(r=>r.id===action.star);
      if(item){item.saved=markets.toggleSaved(item.id);paint();}
    }
  });
  const shortcut=event=>{
    if(event.key!=="/" || event.ctrlKey || event.metaKey || event.altKey || event.defaultPrevented ||
       event.target?.closest?.("input,textarea,select,[contenteditable]") || document.querySelector("dialog[open]"))return;
    event.preventDefault();input.focus();input.select();
  };
  function show(on){
    if(visible===!!on)return;
    visible=!!on;
    if(!visible){
      request.abort();busy.clear();document.removeEventListener("keydown",shortcut);
      return;
    }
    request=new AbortController();
    document.addEventListener("keydown",shortcut);
    opts.query=clean(new URL(location.href).searchParams.get("q"),160);
    opts.category="all";opts.limit=24;input.value=opts.query;
    refresh(true);
  }
  return {show,render:()=>refresh(false)};
}
