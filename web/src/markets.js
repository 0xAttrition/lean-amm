import { createChart, CrosshairMode } from "lightweight-charts";
import { bindPresales } from "./presales.js";
import { createMarketData } from "./marketData.js";
import { setupInsights } from "./marketInsights.js";
import { setupAlerts } from "./priceAlerts.js";
import { mountChecks } from "./verification.js";
import * as tokens from "./tokens.js";
import { icon,guardIcons } from "./picker.js";

const $ = id => document.getElementById(id);
const esc = text => String(text).replace(/[&<>"']/g, c => ({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"}[c]));
const known = n => n != null && Number.isFinite(n);
const label = mint => esc(tokens.label(mint));
const short = k => esc(tokens.short(k));
const venue = p => p.version==="meteora" ? "Meteora" : p.version==="v2" ? "Lean v2" : "Lean v1";
const compact = new Intl.NumberFormat("en-US",{notation:"compact",maximumFractionDigits:2});
const amount = x => !known(x) ? "—" : Math.abs(x)>=1000 ? compact.format(x) :
  x.toLocaleString("en-US",{maximumSignificantDigits:5});
const usd = x => known(x) ? "$" + amount(x) : "—";
const px = (x,unit="USD") => !known(x) ? "—" : (unit==="USD"?"$":"")+x.toLocaleString("en-US",{maximumSignificantDigits:6})+(unit==="USD"?"":" "+tokens.label(unit));
const pct = n => !known(n) ? "—" : (n>0?"+":"")+n.toLocaleString("en-US",{maximumFractionDigits:2})+"%";
const color = n => known(n) && n!==0 ? (n>0?"good":"bad") : "";
const age = ts => {
  if (!known(ts)||ts<=0) return "—";
  const s=Math.max(0,Date.now()/1000-ts);
  return s<60 ? "now" : s<3600? Math.floor(s/60)+"m" : s<86400 ? Math.floor(s/3600)+"h" : Math.floor(s/86400)+"d";
};
const vol = p => (p.volumeLowerBound && known(p.volume)?"≥ ":"")+usd(p.volume);
const url = p => "?t="+encodeURIComponent(p.base)+"&market="+encodeURIComponent(p.id)+"#token";
const col = [["base","Pair"],["createdAt","Age"],["price","Price"],["change","24h %"],["volume","24h vol."],["liquidity","Liquidity"],["cap","Mcap / FDV"]];
const addr = (mint,type="account") => `<a class="address" href="https://solscan.io/${type}/${encodeURIComponent(mint)}" target="_blank" rel="noopener noreferrer">${short(mint)} ↗</a>`;
const options = (el,items,selected) => {
  if(JSON.stringify(items)!==el.dataset.items) {
    el.replaceChildren(...items.map(([value,text])=>new Option(text,value)));
    el.dataset.items=JSON.stringify(items);
  }
  el.value=items.some(([v])=>v===selected)?selected:items[0]?.[0]||"";
};
function onPress(id,prop,active) {
  for(const el of $(id).querySelectorAll("[data-"+prop+"]")) el.setAttribute("aria-pressed",String(el.dataset[prop]===String(active)));
}

// Use exact matching candles only. Counts describe recent reported swaps,
// never the visitor's wallet activity or the direction of the price bar.
export function tradeMarkers(trades,times,interval,side,up,down) {
  const groups=new Map();
  for(const t of trades){
    if(!Number.isSafeInteger(t.time)||!["buy","sell"].includes(t.side)||side&&side!==t.side)continue;
    const time=Math.floor(t.time/interval)*interval;
    if(!times.has(time))continue;
    const bucket=groups.get(time)||{time,buy:0,sell:0};
    bucket[t.side]++;
    groups.set(time,bucket);
  }
  return [...groups.values()].sort((a,b)=>a.time-b.time).slice(-18).flatMap(({time,buy,sell})=>[
    ...(buy?[{time,position:"belowBar",shape:"arrowUp",color:up,size:1,id:time+"-buy",text:buy>1?String(buy):""}]:[]),
    ...(sell?[{time,position:"aboveBar",shape:"arrowDown",color:down,size:1,id:time+"-sell",text:sell>1?String(sell):""}]:[])
  ]);
}

export function orderedPairs(rows,opts) {
  const {text,quote,version,field,asc,stars,list}=opts;
  const q=text.trim().toLowerCase();
  const matches=p=>[p.base,p.quote,p.id,...[p.base,p.quote].flatMap(k=>[tokens.info(k).symbol,tokens.info(k).name])].some(v=>v && String(v).toLowerCase().includes(q));
  return rows.filter(p=>(!quote||p.quote===quote)&&(!version||p.version===version)&&(!list||stars.has(p.id))&&(!q||matches(p)))
    .sort((p,r)=>{
      if(field==="base")return (asc?1:-1)*tokens.label(p.base).localeCompare(tokens.label(r.base));
      const a=p[field],b=r[field];
      if(known(a)!==known(b))return known(a)?-1:1;
      return (known(a)&&a!==b?(asc?1:-1)*(a-b):0) || (r.createdAt||0)-(p.createdAt||0) || p.id.localeCompare(r.id);
    });
}

export function setupMarkets({api,connection,pools,store,nativeInfo,ready,onMarket,legacyProgram,refreshMarkets}) {
  const service=createMarketData({api,connection});
  const insights=setupInsights(document.querySelector("#view-token .tk-stats"),connection);
  const alerts=setupAlerts({store,service,pools,refreshMarkets});
  let showTrades=store.get("amm.chart.markers","on")!=="off";
  const tools=document.createElement("div");
  tools.className="mt-trade-tools";
  tools.innerHTML=`<button type="button" class="mt-markers" aria-pressed="${showTrades}" title="Latest 18 candle times in the recent trade sample. Numbers count trades on that side."><span aria-hidden="true">↑</span> Buys <span aria-hidden="true">↓</span> Sells</button>
    <span class="mt-time" role="status"></span><button type="button" class="mt-refresh">Refresh</button>`;
  $("ckValues").before(tools);
  const markerToggle=tools.querySelector(".mt-markers"),refreshButton=tools.querySelector(".mt-refresh"),feedTime=tools.querySelector(".mt-time");
  markerToggle.onclick=()=>{
    showTrades=!showTrades;store.set("amm.chart.markers",showTrades?"on":"off");
    markerToggle.setAttribute("aria-pressed",String(showTrades));markTrades();
  };
  refreshButton.onclick=async()=>{
    refreshButton.disabled=true;
    try{if(refreshMarkets)await refreshMarkets();else if(detail)refresh(detail.pair.base);}
    catch{feedTime.textContent="Update unavailable";}
    finally{refreshButton.disabled=false;}
  };
  window.addEventListener("storage",e=>{
    if(e.key!=="amm.favorites")return;
    try{
      const values=JSON.parse(e.newValue||"[]");
      if(!Array.isArray(values))return;
      opts.stars=new Set(values.filter(tokens.isAddress).slice(-500));paint();favorite();
    }catch{}
  });
  let saved=[];
  try{const s=JSON.parse(store.get("amm.favorites","[]"));if(Array.isArray(s))saved=s.filter(tokens.isAddress).slice(-500);}catch{}
  const opts={text:"",quote:"",version:"",field:"createdAt",asc:false,stars:new Set(saved),list:false,limit:40};
  let rows=[],syncing=null,updated=0,cacheKey="",generation=0,detail=null,side="",mode="candles",unit="price",interval=300,series=null,chart=null,chartKey="",lastChart=null;
  function star(id){
    if(!tokens.isAddress(id))return false;
    opts.stars.has(id)?opts.stars.delete(id):opts.stars.add(id);
    if(opts.stars.size>500)opts.stars.delete(opts.stars.values().next().value);
    store.set("amm.favorites",JSON.stringify([...opts.stars]));
    paint();favorite();
    return opts.stars.has(id);
  }
  function favorite(){
    const active=detail && opts.stars.has(detail.pair.id);
    $("mkWatch").hidden=!detail;
    $("mkWatch").textContent=active?"★ Saved":"☆ Save";
    $("mkWatch").setAttribute("aria-pressed",String(!!active));
  }
  function paint(){
    if($("view-pairs").hidden)return;
    const select=$("pairQuote");
    options(select,[["","All quotes"],...[...new Set(rows.map(p=>p.quote))].sort((a,b)=>tokens.label(a).localeCompare(tokens.label(b))).map(k=>[k,tokens.label(k)])],opts.quote);
    opts.quote=select.value;
    const data=orderedPairs(rows,opts);
    $("pairCount").textContent=data.length+" pair"+(data.length===1?"":"s")+(syncing?" · updating":"");
    $("pairSaved").textContent=(opts.list?"★ Saved":"☆ Saved")+(opts.stars.size?" · "+opts.stars.size:"");
    $("pairSaved").setAttribute("aria-pressed",String(opts.list));
    onPress("pairSort","sort",opts.field);
    const h=col.map(([field,name])=>`<div role="columnheader" aria-sort="${field===opts.field?opts.asc?'ascending':'descending':'none'}"><button data-sort="${field}">${name} ${field===opts.field?opts.asc?"↑":"↓":""}</button></div>`).join("");
    if($("pairTitles").innerHTML!==h)$("pairTitles").innerHTML=h;
    const output=data.slice(0,opts.limit).map(p=>{
      const star=opts.stars.has(p.id);
      const pairLabel=label(p.base)+" / "+label(p.quote);
      const first=`<button data-star="${esc(p.id)}" aria-label="Save ${pairLabel}" aria-pressed="${star}">${star?"★":"☆"}</button>
        <span class="mk-icons">${icon(tokens.info(p.base))}${icon(tokens.info(p.quote))}</span>
        <span class="mk-name"><strong>${esc(tokens.info(p.base).symbol||tokens.short(p.base))} <small>/ ${label(p.quote)}</small></strong>
        <span>${venue(p)} · ${short(p.base)}</span></span>`;
      const valuation=usd(p.cap)+(known(p.cap)&&p.capKind==="supply"?' <small>FDV</small>':"");
      return `<div class="mk-grid-row mk-entry" role="row">
        <div role="cell">${first}<a class="mk-hit" href="${esc(url(p))}" aria-label="Open ${pairLabel} on ${venue(p)}"></a></div>
        <div role="cell" title="${p.createdAt?new Date(p.createdAt*1000).toLocaleString():"Creation time unavailable"}">${age(p.createdAt)}</div>
        <div role="cell">${esc(px(p.price))}</div><div role="cell" class="${color(p.change)}">${pct(p.change)}</div>
        <div role="cell">${vol(p)}</div><div role="cell">${usd(p.liquidity)}</div><div role="cell">${valuation}</div>
      </div>`;
    }).join("");
    const el=$("pairRows");
    const focus=document.activeElement?.dataset.star;
    const empty=(!ready() || syncing)&&!rows.length?"Looking for markets…":opts.list&&!opts.stars.size?"Save a pair with ☆ to find it here.":"No pairs match your filters.";
    if(el._rendered!==output || !output){
      el.innerHTML=output || `<div class="mk-empty">${empty}</div>`;
      el._rendered=output;
      guardIcons(el);
      if(focus && tokens.isAddress(focus))el.querySelector(`[data-star="${focus}"]`)?.focus({preventScroll:true});
    }
    $("pairMore").hidden=data.length<=opts.limit;
  }
  function sorting(event){
    const el=event.target.closest("[data-sort]");
    if(!el)return;
    opts.asc=event.currentTarget.id==="pairTitles" && (opts.field===el.dataset.sort?!opts.asc:el.dataset.sort==="base");
    opts.field=el.dataset.sort;opts.limit=40;paint();
  }
  $("pairTitles").onclick=$("pairSort").onclick=sorting;
  $("pairSearch").oninput=e=>{opts.text=e.target.value;opts.limit=40;paint();};
  $("pairVenue").onchange=e=>{opts.version=e.target.value;opts.limit=40;paint();};
  $("pairQuote").onchange=e=>{opts.quote=e.target.value;opts.limit=40;paint();};
  $("pairSaved").onclick=()=>{opts.list=!opts.list;paint();};
  $("pairMore").onclick=()=>{opts.limit+=40;paint();};
  $("pairRows").onclick=e=>{
    const el=e.target.closest("[data-star]");
    if(el)return star(el.dataset.star);
    const link=e.target.closest("a.mk-hit");
    if(link&&!e.metaKey&&!e.ctrlKey&&!e.shiftKey&&!e.altKey){e.preventDefault();onMarket(link.getAttribute("href"));}
  };
  $("mkWatch").onclick=()=>{if(detail)star(detail.pair.id);};
  $("mkShare").onclick=async()=>{
    try{await navigator.clipboard.writeText(location.href);$("mkShare").textContent="Copied";setTimeout(()=>$("mkShare").textContent="Copy link",1500);}
    catch{window.prompt("Copy market link",location.href);}
  };
  async function update(){
    const list=pools(),key=list.map(p=>String(p.address)).sort().join(",");
    rows=service.pairs(list);
    if(!syncing && (key!==cacheKey || Date.now()-updated>45000)){
      cacheKey=key;
      syncing=service.discover(list).then(result=>{rows=result;updated=Date.now()}).catch(()=>{}).finally(()=>{syncing=null;paint();});
    }
    paint();
    if(syncing)await syncing;
    if(cacheKey!==pools().map(p=>String(p.address)).sort().join(","))return update();
  }
  async function snapshot(){
    await update();
    return service.pairs(pools()).map(p=>({...p,saved:opts.stars.has(p.id)}));
  }
  function current(mint){
    const q=new URLSearchParams(location.search),pin=q.get("pool")||q.get("market");
    const pairs=service.pairs(pools());
    const candidates=pairs.filter(p=>p.base===mint || p.quote===mint&&p.pool).map(p=>p.base===mint?p:service.pair(p.pool,mint)).filter(Boolean);
    const p=pin?candidates.find(p=>p.id===pin):candidates.sort((a,b)=>(mint===tokens.LEAN?Number(b.external)-Number(a.external):0)|| (b.liquidity||0)-(a.liquidity||0))[0];
    return {p,candidates,pin};
  }

  function markTrades(){
    const recent=detail?.history?.trades||[];
    markerToggle.disabled=!recent.length||!series;
    if(!series||!lastChart)return;
    const {bars,up,down}=lastChart;
    const sample=recent.filter(t=>!side||side===t.side).slice(0,70);
    series.main.setMarkers(showTrades?tradeMarkers(sample,bars,interval,side,up,down):[]);
  }
  function selectBar(time){
    if(!lastChart?.bars.has(time))return;
    for(const el of $("tkTradeRows").querySelectorAll("[data-time]"))
      el.classList.toggle("mt-active",Number(el.dataset.time)===time);
    lastChart.legend(lastChart.bars.get(time));
  }
  $("tkTradeRows").onclick=e=>{
    const time=Number(e.target.closest("[data-bar]")?.dataset.bar);
    if(!chart||!lastChart?.bars.has(time))return;
    const i=[...lastChart.bars.keys()].indexOf(time);
    chart.timeScale().setVisibleLogicalRange({from:i-14,to:i+6});
    selectBar(time);
    $("chart").scrollIntoView({block:"center"});
  };
  function trades(){
    onPress("mkTradesFilter","side",side);
    const rec=detail?.history;
    const items=(rec?.trades||[]).filter(t=>!side||t.side===side).slice(0,70);
    $("tkTradeRows").innerHTML=items.map(t=>{
      const buy=t.side==="buy",sell=t.side==="sell";
      const link=/^[1-9A-HJ-NP-Za-km-z]{80,90}$/.test(t.sig) ? `<a href="https://solscan.io/tx/${t.sig}" target="_blank" rel="noopener noreferrer" aria-label="Open trade on Solscan">${esc(t.sig.slice(0,5))} ↗</a>`:"—";
      const bucket=Math.floor(t.time/interval)*interval;
      const time=rec.candles.some(b=>b.time===bucket)?`<button type="button" data-bar="${bucket}" aria-label="Locate trade at ${new Date(t.time*1000).toISOString()} on chart">${age(t.time)}</button>`:age(t.time);
      return `<tr data-time="${bucket}"><td title="${new Date(t.time*1000).toLocaleString()}">${time}</td><td class="${buy?"good":sell?"bad":""}">${buy?"Buy":sell?"Sell":"—"}</td><td class="r">${esc(px(t.price,rec.currency))}</td><td class="r">${amount(t.amount)}</td><td class="r">${esc(px(t.total,rec.currency))}</td><td class="r">${link}</td></tr>`;
    }).join("") || `<tr><td colspan="6" class="mk-empty">${!rec?"Reading trades…":(rec.unavailable||rec.tradesUnavailable)?"Recent trades are unavailable.":side?"No matching trades in this sample.":"No recent trades in this sample."}</td></tr>`;
  }
  $("mkTradesFilter").onclick=e=>{const b=e.target.closest("[data-side]");if(b){side=b.dataset.side;trades();markTrades();}};
  function reset(){
    chart?.remove();chart=null;series=null;lastChart=null;chartKey="";
    $("ckValues").textContent="";markerToggle.disabled=true;
  }
  function empty(text){
    reset();$("chart").innerHTML=`<div class="chart-empty"><span>${esc(text)}</span></div>`;
  }
  function showChecks(mint,p){
    mountChecks($("mkDetails"),{mint,pool:p?.pool,pools:pools(),legacyProgram,connection,
      external:p?.external?p.id:null},"token");
  }
  function stats(){
    if(!detail)return;
    const p=detail.pair,h=detail.history;
    showChecks(p.base,p);
    alerts.select(p);insights(p.base,pools(),p.id);
    feedTime.textContent=!h?"Loading…":h.unavailable?"Unavailable":h.stale?"Cached prices":h.through?"Through "+new Date(h.through*1000).toLocaleTimeString():
      h.sampled?"Read "+new Date(h.sampled).toLocaleTimeString():"";
    feedTime.title=h?.through?new Date(h.through*1000).toLocaleString():"";
    const usdHistory=h?.currency==="USD";
    const currency=h?.currency || (known(p.price)?"USD":p.quote);
    const end=h?.candles?.at(-1)?.close;
    const value=currency==="USD" ? (p.price??end) : (p.quotePrice??end);
    const scaled=unit==="cap" && p.supply>0;
    $("tkPrice").textContent=scaled&&known(value)?currency==="USD"?usd(value*p.supply):amount(value*p.supply)+" "+tokens.label(currency):px(value,currency);
    $("mkQuote").textContent=scaled?"Fully diluted value":"Price";
    $("mkVenueLabel").textContent=venue(p)+" · "+tokens.label(p.base)+" / "+tokens.label(p.quote);
    $("tkChange").textContent=known(p.change)?pct(p.change)+" 24h":"";
    $("tkChange").className=color(p.change);
    $("ckMcap").disabled=!(p.supply>0);
    $("ckMcap").title=p.supply>0?"Price × total supply":"Supply unavailable";
    $("ckMcap").setAttribute("aria-pressed",String(scaled));
    $("ckPrice").setAttribute("aria-pressed",String(!scaled));
    $("tkMcap").previousElementSibling.textContent=p.capKind==="supply"?"FDV":"Market cap";
    $("tkMcap").textContent=usd(p.cap);
    $("tkLiq").textContent=usd(p.liquidity);
    $("tkVolume").textContent=vol(p);
    $("tkTrades").textContent=known(p.trades)?p.trades.toLocaleString("en-US"):"—";
    $("mkSource").textContent=h ? [h.source||venue(p),currency==="USD"?"USD":tokens.label(currency),h.partial?"Partial history":"",usdHistory&&!p.external?"Current quote conversion":""].filter(Boolean).join(" · ") : "Loading market data…";
    $("mkDetails").hidden=false;
    $("mkDetails").innerHTML=`<h3>Market details</h3><div class="facts">
      <div><span>Chart market</span><b>${venue(p)}</b></div>
      <div><span>Pool</span>${addr(p.id)}</div><div><span>Base mint</span>${addr(p.base,"token")}</div>
      <div><span>Quote mint</span>${addr(p.quote,"token")}</div>
      <div><span>Total supply</span><b>${amount(p.supply)}</b></div>
      <div><span>Created</span><b>${p.createdAt?new Date(p.createdAt*1000).toLocaleDateString():"—"}</b></div>
      </div><p class="sub">${new URLSearchParams(location.search).get("pool")?"Trading is pinned to this Lean pool.":"The chart follows this pool. Your order may use a different route."}</p>`;
    favorite();
  }
  function draw(){
    if(!detail)return;
    stats();
    const rec=detail.history,p=detail.pair;
    if(!rec)return empty("Reading market history…");
    const factor=unit==="cap" && p.supply>0?p.supply:1;
    const bars=[...new Map((rec.candles||[]).filter(b=>Number.isSafeInteger(b.time)&&b.time>0&&[b.open,b.high,b.low,b.close].every(x=>known(x)&&x>0&&Number.isFinite(x*factor))&&b.high>=Math.max(b.open,b.close)&&b.low<=Math.min(b.open,b.close)).map(b=>[b.time,{...b,open:b.open*factor,high:b.high*factor,low:b.low*factor,close:b.close*factor}])).values()].sort((a,b)=>a.time-b.time);
    if(!bars.length)return empty(rec.unavailable?"Price history is unavailable for this market.":"No trades in this interval. Choose a longer interval to see earlier activity.");
    const css=getComputedStyle(document.documentElement);
    const v=k=>css.getPropertyValue("--"+k).trim();
    const night=document.documentElement.dataset.theme==="night";
    const up=night?"#40d7ad":"#008b70",down=night?"#ff7695":"#df4160",blue=night?"#8faaff":"#264ff4";
    const currency=rec.currency;
    const formatter=x=>Number.isFinite(x)?(currency==="USD"?"$":"")+(Math.abs(x)>=1000?amount(x):Number(x.toPrecision(5)).toString()):"—";
    const key=[p.id,p.base,interval,unit,mode,currency,night].join(",");
    if(key!==chartKey){
      reset();chartKey=key;
      const el=$("chart");
      el.replaceChildren();
      chart=createChart(el,{
        autoSize:true,layout:{background:{color:v("paper")},textColor:v("ink-3"),fontFamily:"Geist Mono, ui-monospace, monospace",fontSize:11},
        rightPriceScale:{scaleMargins:{top:0.12,bottom:0.24},borderVisible:false,minimumWidth:60},
        grid:{vertLines:{visible:false},horzLines:{color:v("paper-2")}},
        timeScale:{borderVisible:false,timeVisible:interval<86400,secondsVisible:false,rightOffset:3,barSpacing:10},
        crosshair:{mode:CrosshairMode.Normal},handleScroll:{vertTouchDrag:false},
        localization:{priceFormatter:formatter}
      });
      const props={priceFormat:{type:"custom",formatter},lastValueVisible:true,priceLineVisible:true};
      const main=mode==="line"?chart.addAreaSeries({...props,lineWidth:2,lineColor:blue,topColor:blue+"38",bottomColor:blue+"00",crosshairMarkerRadius:4}):chart.addCandlestickSeries({...props,upColor:up,downColor:down,borderVisible:false,wickUpColor:up,wickDownColor:down});
      const volume=chart.addHistogramSeries({priceScaleId:"volume",priceFormat:{type:"volume"},lastValueVisible:false,priceLineVisible:false});
      volume.priceScale().applyOptions({scaleMargins:{top:0.84,bottom:0}});
      series={main,volume};
      chart.subscribeClick(param=>selectBar(param.time));
      chart.subscribeCrosshairMove(param=>{
        if(!lastChart)return;
        const i=lastChart.bars.get(param.time)||lastChart.last;
        lastChart.legend(i);
      });
    }
    const legend=b=>{
      if(!b)return;
      $("ckValues").innerHTML='<span>'+new Date(b.time*1000).toISOString().slice(5,16).replace("T"," ")+" UTC</span>"+[["O",b.open],["H",b.high],["L",b.low],["C",b.close],["Vol",b.volume]].map(([l,n])=>`<span>${l} <b class="${color(b.close-b.open)}">${l==="Vol"?amount(n):formatter(n)}</b></span>`).join("");
    };
    const first=!lastChart;
    lastChart={bars:new Map(bars.map(b=>[b.time,b])),last:bars.at(-1),legend,up,down};
    series.main.setData(mode==="line"?bars.map(b=>({time:b.time,value:b.close})):bars.map(({time,open,high,low,close})=>({time,open,high,low,close})));
    series.volume.setData(bars.filter(b=>known(b.volume)&&b.volume>=0).map(b=>({time:b.time,value:b.volume,color:(b.close>=b.open?up:down)+"50"})));
    markTrades();legend(lastChart.last);
    if(first){
      const few=bars.length<14;
      chart.timeScale().setVisibleLogicalRange(few?{from:-4,to:bars.length+3}:
        {from:Math.max(-2,bars.length-88),to:bars.length+3});
    }
  }
  function refresh(mint){
    const id=++generation;
    const selection=current(mint);
    if(!selection.p)showChecks(mint,null);
    if(!detail || detail.pair.base!==mint || detail.pair.id!==selection.p?.id){
      onPress("mkTradesFilter","side","");
      side="";detail=null;favorite();alerts.select(null);insights(mint,pools());feedTime.textContent="";
      empty("Loading market…");
      $("mkDetails").hidden=$("mkVenue").hidden=$("tkBond").hidden=true;
      for(const n of ["tkPrice","tkMcap","tkVolume","tkTrades","tkLiq"])$(n).textContent="—";
      for(const n of ["tkChange","mkVenueLabel","mkSource"])$(n).textContent="";
      trades();
    }
    const load=async()=>{
      const syncing=update();
      const stale=()=>id!==generation||$("view-token").hidden;
      let {p,candidates}=current(mint);
      if(!p){
        await syncing;if(stale())return;
        ({p,candidates}=current(mint));
      }
      if(!p){
        showChecks(mint,null);
        empty(ready()?"No matching market was found. Check the token and pool addresses.":"Looking for this pool…");
        $("tkTradeRows").innerHTML='<tr><td colspan="6" class="mk-empty">No market selected.</td></tr>';
        return;
      }
      options($("mkVenue"),candidates.map(item=>[item.id,venue(item)+" · "+tokens.label(item.quote)+" · "+tokens.short(item.id)]),p.id);
      $("mkVenue").hidden=candidates.length<2;
      if(!detail)detail={pair:p,history:null};
      else detail.pair=p;
      stats();nativeInfo(p);
      const old=detail.history;
      const data=service.history(p,interval).catch(()=>null);
      const sameMarket=()=>current(mint).candidates.find(row=>row.id===p.id)||p;
      syncing.then(()=>{if(!stale()&&detail){detail.pair=sameMarket();stats();}});
      const result=await data;if(stale())return;
      if(!result || result.unavailable && old?.candles?.length){
        if(old?.candles?.length){old.stale=true;feedTime.textContent="Cached prices";$("mkSource").textContent="Refresh unavailable · showing last sample";return;}
      }
      detail.pair=sameMarket();
      detail.history=result||{candles:[],trades:[],currency:"USD",unavailable:true};
      trades();draw();
    };
    load().catch(()=>{if(id===generation){empty("Unable to read this market right now.");$("mkSource").textContent="Refresh pending";}});
  }
  $("mkVenue").onchange=e=>{if(detail)onMarket(url({base:detail.pair.base,id:e.target.value}));};
  $("ckPrice").onclick=()=>{unit="price";draw();};
  $("ckMcap").onclick=()=>{unit="cap";draw();};
  $("ckInt").onclick=e=>{
    const b=e.target.closest("[data-i]");
    if(!b||!detail)return;
    interval=Number(b.dataset.i);onPress("ckInt","i",interval);
    detail.history=null;draw();trades();refresh(detail.pair.base);
  };
  $("ckMode").onclick=e=>{
    const b=e.target.closest("[data-mode]");if(!b)return;
    mode=b.dataset.mode;onPress("ckMode","mode",mode);draw();
  };
  $("ckFit").onclick=()=>chart?.timeScale().fitContent();
  new MutationObserver(()=>{if(detail&&!$("view-token").hidden)draw();}).observe(document.documentElement,{attributes:true,attributeFilter:["data-theme"]});
  function close(){generation++;reset();detail=null;alerts.select(null);insights(null);}
  // Reuse price, volume and candle caches from the pair explorer. No
  // background market polling on the AMM-only page or below a closed tab.
  const front=document.documentElement.hasAttribute("data-client");
  const previews=new Map();
  let visible=false,sortBy="volume",homeRun=0,lastHome="",homeTime=0;
  function trend(id){
    const values=previews.get(id);
    if(!values || values.length<2)return '<span class="lc-dash">—</span>';
    const low=Math.min(...values),high=Math.max(...values);
    const d=values.map((v,i)=>(i?"L":"M")+(i*124/(values.length-1)).toFixed(2)+" "+
      (high===low?18:33-30*(v-low)/(high-low)).toFixed(2)).join("");
    const up=values.at(-1)-values[0];
    return `<svg class="${color(up)}" viewBox="0 0 124 36" fill="none" aria-hidden="true">
      <path d="${d} V36H0Z" fill="currentColor" opacity=".08"/>
      <path d="${d}" stroke="currentColor" stroke-width="1.9" stroke-linejoin="round" stroke-linecap="round"/></svg>`;
  }
  function highlights(){
    const source=orderedPairs(rows,{text:"",field:sortBy,asc:false});
    const items=source.filter(p=>known(p[sortBy])).slice(0,5);
    return items.length ? items : source.slice(0,5);
  }
  function showHighlights(items){
    const container=$("lcRows");
    const text=items.map(p=>{
      const name=esc(tokens.info(p.base).symbol||tokens.short(p.base));
      return `<a href="${esc(url(p))}" class="lc-columns lc-entry">
        <span class="lc-identity"><span class="mk-icons">${icon(tokens.info(p.base))}${icon(tokens.info(p.quote))}</span>
        <span class="mk-name"><strong>${name} <small>/ ${label(p.quote)}</small></strong><span>${venue(p)} · ${short(p.base)}</span></span></span>
        <span class="lc-trend">${trend(p.id)}</span>
        <span class="lc-value">${esc(px(p.price))}</span>
        <span class="lc-change ${color(p.change)}">${pct(p.change)}</span>
        <span class="lc-volume">${vol(p)}</span>
        <span class="lc-depth">${sortBy==="createdAt"?age(p.createdAt):usd(p.liquidity)}</span>
        <span class="lc-arrow" aria-hidden="true">→</span></a>`;
    }).join("");
    if(!text||container._rendered===text)return;
    const focused=container.contains(document.activeElement) && document.activeElement.getAttribute("href");
    container.innerHTML=text;
    container._rendered=text;
    guardIcons(container);
    if(focused)[...container.querySelectorAll("a")].find(a=>a.getAttribute("href")===focused)?.focus({preventScroll:true});
  }
  async function home(force=false){
    if(!front || !visible || $("view-swap").hidden)return;
    if(!ready() && !pools().length && !force)return;
    const signature=sortBy+pools().map(p=>String(p.address)).join(",");
    if(!force && signature===lastHome && Date.now()-homeTime<55000)return;
    const run=++homeRun;
    lastHome=signature;homeTime=Date.now();
    const stale=()=>run!==homeRun || $("view-swap").hidden;
    try{
      await update();
      if(stale()){if(run===homeRun)lastHome="";return;}
      const items=highlights();
      showHighlights(items);
      const jobs=items.slice();
      const worker=async()=>{
        while(jobs.length && !stale()){
          const p=jobs.shift();
          const h=await service.history(p,300).catch(()=>null);
          if(!h || stale())continue;
          const values=h.candles.map(b=>b.close).filter(n=>known(n)&&n>0).slice(-48);
          if(values.length)previews.set(p.id,values);
          showHighlights(items);
        }
      };
      await Promise.all([worker(),worker()]);
    }catch{
      if(!stale()&&!$("lcRows")._rendered)$("lcRows").innerHTML='<div class="lc-load">Market data is unavailable. <a href="#pairs">Open all pairs →</a></div>';
    }
  }
  if(front){
    bindPresales();
    $("lcRows").onclick=e=>{
      const link=e.target.closest("a");
      if(!link||e.metaKey||e.ctrlKey||e.shiftKey||e.altKey)return;
      e.preventDefault();onMarket(link.getAttribute("href"));
    };
    $("lcSort").onclick=e=>{
      const b=e.target.closest("[data-by]");
      if(!b||sortBy===b.dataset.by)return;
      sortBy=b.dataset.by;
      onPress("lcSort","by",sortBy);
      $("lcMarkets").querySelector(".lc-columns span:nth-child(6)").textContent=sortBy==="createdAt"?"Age":"Liquidity";
      if(rows.length)showHighlights(highlights());
      home(true);
    };
    setTimeout(()=>{if(!lastHome && !ready())home(true);},9500);
    if("IntersectionObserver" in window){
      new IntersectionObserver(([entry])=>{visible=entry.isIntersecting;if(visible)home();},
        {rootMargin:"140px"}).observe($("lcMarkets"));
    }else visible=true;
  }
  return {update,refresh,current,close,home,snapshot,toggleSaved:star,v2History:service.v2History,tick:opts=>alerts.tick(opts).catch(()=>{})};
}
