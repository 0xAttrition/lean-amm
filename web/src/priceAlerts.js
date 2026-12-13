// Browser-local, one-shot notifications. A sample must identify the exact pool,
// base mint, quote mint and price unit. No wallet, system notifications or orders.
import {isAddress,label,short,prices} from "./tokens.js";
import {escapeText as esc} from "./marketInsights.js";
import {METEORA_POOL} from "./marketData.js";

const storageKey="amm.price-alerts.v1",maxAlerts=30;
const positive=n=>Number.isFinite(n)&&n>0;
const validKey=s=>typeof s==="string"&&s.length>=32&&s.length<=44&&s===s.trim()&&isAddress(s);
const format=(n,currency)=>!positive(n)?"Unavailable":(currency==="USD"?"$":"")+
  n.toLocaleString("en-US",{maximumSignificantDigits:8})+(currency==="USD"?"":" "+label(currency));
const title=p=>label(p.base)+" / "+label(p.quote);
const priceOf=(p,unit)=>unit==="USD"?p?.price:p?.quote===unit?p.quotePrice:null;
const match=(a,p)=>p&&a.id===p.id&&a.base===p.base&&a.quote===p.quote;
const identity=a=>[a.id,a.base,a.quote,a.currency,a.direction,a.target].join("|");
const element=(tag,cls)=>{const n=document.createElement(tag);n.className=cls;return n;};
const anchor=a=>`<a href="?t=${a.base}&amp;market=${a.id}#token">${esc(title(a))} ↗</a>`;

export function alertTarget(value) {
  if(typeof value!=="string"||value.length>50||!/^\d{1,20}(?:\.\d{1,25})?$/.test(value.trim()))return null;
  const n=Number(value);
  return positive(n)?n:null;
}
export function parseAlerts(value) {
  try {
    const raw=JSON.parse(value),alerts=new Map();
    if(!Array.isArray(raw)||raw.length>maxAlerts)return [];
    for(const a of raw){
      if(!a||![a.id,a.base,a.quote].every(validKey)||a.base===a.quote||
        !["above","below"].includes(a.direction)||![a.quote,"USD"].includes(a.currency)||
        !positive(a.target)||!Number.isSafeInteger(a.created)||a.created<=0||
        !(a.hit===null||Number.isSafeInteger(a.hit)&&a.hit>=a.created&&positive(a.observed)))continue;
      const {id,base,quote,currency,direction,target,created,hit}=a;
      alerts.set(identity(a),{id,base,quote,currency,direction,target,created,hit,observed:hit?a.observed:null});
    }
    return [...alerts.values()];
  }catch{return [];}
}

export function evaluateAlerts(alerts,samples,now=Date.now()){
  const hits=[];
  const records=alerts.map(a=>{
    if(a.hit!==null||a.created>now)return a;
    const p=samples.find(row=>match(a,row)),price=priceOf(p,a.currency);
    if(!positive(price)||p.pool?.impaired||p.pool?.blocked||p.pool?.active===false||
      (a.direction==="above"?price<a.target:price>a.target))return a;
    const fired={...a,hit:now,observed:price};
    hits.push(fired);
    return fired;
  });
  return {records,hits};
}
const rule=a=>(a.direction==="above"?"≥ ":"≤ ")+format(a.target,a.currency);

export function setupAlerts({store,service,pools,refreshMarkets}) {
  const byId=id=>document.getElementById(id);
  let records=parseAlerts(store.get(storageKey,"[]")),selected=null,samples=[],observedAt=0,nonce=0,manual=false;
  const tokenButton=element("button","pa-open"),listButton=element("button","pa-open");
  for(const b of [tokenButton,listButton]){b.type="button";b.setAttribute("aria-haspopup","dialog");}
  byId("mkWatch").after(tokenButton);byId("pairSaved").after(listButton);
  const panel=element("dialog","pa-dialog"),toast=element("section","pa-toast");
  panel.setAttribute("aria-labelledby","paTitle");toast.hidden=true;toast.setAttribute("role","status");
  panel.innerHTML=`<div class="menu">
    <div class="phead"><h3 id="paTitle">Price alerts</h3><button type="button" class="x" aria-label="Close">✕</button></div>
    <form>
      <div class="pa-market"></div>
      <div class="pa-fields"><label>Notify me at<select name="direction"><option value="above">At or above</option><option value="below">At or below</option></select></label>
      <label>Target price<input name="target" inputmode="decimal" maxlength="50" placeholder="0.00" required></label>
      <label>Unit<select name="currency"></select></label></div>
      <div class="pa-presets">${[-10,-5,5,10].map(n=>`<button type="button" data-percent="${n}">${n>0?"+":""}${n}%</button>`).join("")}</div>
      <button class="go" type="submit">Create alert</button>
    </form>
    <div class="pa-status" role="status"></div>
    <div class="pa-heading"><h4>Your alerts</h4><button type="button" class="pa-refresh">Refresh prices</button></div>
    <div class="pa-items"></div>
    <p class="pa-hint">Alerts appear once in this browser while the tab is visible. Sampled pool prices can miss moves. USD estimates use the latest available quote conversion. No order is placed.</p>
  </div>`;
  document.body.append(panel,toast);
  const find=s=>panel.querySelector(s),form=find("form"),status=find(".pa-status"),refresh=find(".pa-refresh");
  const {direction,target,currency}=form.elements;
  const buttons=()=>{
    const remaining=records.filter(a=>a.hit===null);
    listButton.textContent="Alerts"+(records.length?" · "+records.length:"");
    tokenButton.textContent=remaining.some(a=>match(a,selected))?"Alert set":"Set alert";
    tokenButton.hidden=!selected;
  };
  const persist=()=>{
    const value=JSON.stringify(records);
    store.set(storageKey,value);
    if(store.get(storageKey,"")!==value)status.textContent="Storage unavailable. Changes apply to this tab only.";
  };
  const render=()=>{
    buttons();
    if(!panel.open)return;
    if(selected){
      const p=samples.find(row=>match(selected,row))||selected;
      find(".pa-market").innerHTML=`<b>${esc(title(selected))}</b> · Pool ${esc(short(selected.id))}
        <span>Current estimate <strong>${esc(format(priceOf(p,currency.value),currency.value))}</strong></span>`;
    }
    const html=records.map((a,i)=>{
      const seen=priceOf(samples.find(row=>match(a,row)),a.currency);
      const note=a.hit!==null?"Reached "+format(a.observed,a.currency)+" · "+new Date(a.hit).toLocaleString():
        positive(seen)?"Watching · "+format(seen,a.currency)+" at "+new Date(observedAt).toLocaleTimeString():"Waiting for a fresh price";
      return `<div class="pa-item"><div>${anchor(a)} <strong>${esc(rule(a))}</strong>
        <small>Pool ${short(a.id)} · ${esc(note)}</small></div>
        <button type="button" data-remove="${i}" aria-label="Remove ${esc(rule(a))} alert">Remove</button></div>`;
    }).join("")||"<p>Open a token and choose Set alert to track its price.</p>";
    if(html!==find(".pa-items")._html){find(".pa-items").innerHTML=html;find(".pa-items")._html=html;}
  };
  const display=(p=null)=>{
    selected=p;
    status.textContent="";form.hidden=!p;
    if(p){
      currency.replaceChildren(...[...(positive(p.price)?[new Option("USD","USD")]:[]),new Option(label(p.quote),p.quote)]);
      target.value="";direction.value="above";
    }
    panel.showModal();render();
  };
  const notify=hits=>{
    const a=hits[0];
    toast.innerHTML=`<div><strong>Price alert${hits.length>1?"s · "+hits.length:""}</strong>
      <div>${anchor(a)} reached ${esc(format(a.observed,a.currency))}</div></div>
      <button type="button" class="pa-all">View</button><button type="button" aria-label="Dismiss alert">✕</button>`;
    toast.hidden=false;
  };
  toast.onclick=e=>{
    if(e.target.closest(".pa-all")&&!panel.open)display();
    if(e.target.closest("button,a"))toast.hidden=true;
  };
  let token=null;
  const select=p=>{token=p;tokenButton.hidden=!p;
    tokenButton.textContent=records.some(a=>a.hit===null&&match(a,p))?"Alert set":"Set alert";};
  tokenButton.onclick=()=>{if(token)display(token);};
  listButton.onclick=()=>display();
  find(".x").onclick=()=>panel.close();
  panel.onclose=()=>{selected=null;select(token);};
  currency.onchange=()=>{target.value="";render();};
  find(".pa-presets").onclick=e=>{
    const n=Number(e.target.closest("button")?.dataset.percent);
    if(!n||!selected)return;
    const value=priceOf(samples.find(p=>match(selected,p))||selected,currency.value);
    if(!positive(value)){status.textContent="No current price for this unit.";return;}
    target.value=Number((value*(1+n/100)).toPrecision(8)).toLocaleString("en-US",{useGrouping:false,maximumSignificantDigits:9});
    direction.value=n>0?"above":"below";status.textContent="";
  };
  find(".pa-items").onclick=e=>{
    const b=e.target.closest("[data-remove]");if(!b)return;
    records.splice(Number(b.dataset.remove),1);
    status.textContent="Removed.";persist();render();select(token);
  };
  form.onsubmit=e=>{
    e.preventDefault();
    if(!selected)return;
    const value=alertTarget(target.value);
    if(!value){status.textContent="Enter a positive decimal price.";return;}
    const {id,base,quote}=selected;
    const a={id,base,quote,target:value,currency:currency.value,direction:direction.value,
      created:Date.now(),hit:null,observed:null};
    if(!parseAlerts(JSON.stringify([a])).length){status.textContent="Check the selected market and unit.";return;}
    if(records.some(x=>identity(x)===identity(a))){status.textContent="This alert already exists. Remove it to start over.";return;}
    if(records.length>=maxAlerts){status.textContent="Remove an alert to make room for another.";return;}
    records.unshift(a);status.textContent="Saved. Checks start with the next price update.";
    target.value="";persist();render();select(token);
  };
  async function tick({fresh=false}={}){
    if(document.visibilityState==="hidden")return;
    const active=records.filter(a=>a.hit===null);
    if(!active.length)return;
    const run=++nonce,started=Date.now();
    const ext=active.some(a=>a.id===METEORA_POOL);
    const quotes=[...new Set(active.filter(a=>a.currency==="USD"&&a.id!==METEORA_POOL).map(a=>a.quote))];
    const [external]=await Promise.all([
      ext?service.externalSpot(manual).catch(()=>null):null,
      quotes.length?prices(quotes).catch(()=>{}):null
    ]);
    if(run!==nonce||document.visibilityState==="hidden")return;
    const index=new Map(pools().map(p=>[String(p.address),p]));
    samples=active.map(a=>{
      if(a.id===METEORA_POOL)return external;
      const pool=index.get(a.id);
      if(!pool||pool.version!==2&&!fresh)return null;
      return service.pair(pool,a.base);
    }).filter(Boolean);
    observedAt=Date.now();
    const {records:next,hits}=evaluateAlerts(records,samples,started);
    if(hits.length){records=next;persist();notify(hits);}
    render();select(token);
  }
  refresh.onclick=async()=>{
    if(!refreshMarkets)return;
    refresh.disabled=manual=true;status.textContent="Checking current prices…";
    try {await refreshMarkets();status.textContent="Market refresh requested.";}
    catch{status.textContent="Refresh unavailable. Please try again.";}
    finally{refresh.disabled=manual=false;}
  };
  window.addEventListener("storage",e=>{
    if(e.key!==storageKey)return;
    records=parseAlerts(e.newValue||"[]");render();select(token);
  });
  buttons();select(null);
  return {select,tick};
}
