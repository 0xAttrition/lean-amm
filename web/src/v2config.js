import { PublicKey } from "@solana/web3.js";
import { readLaunchQuote, quoteFingerprint, LSOL, WSOL, USDC, USDT, DECIMALS, launchTerms } from "./v2launch.js";
import { launchCurve, targetCurve, previewShare, previewBuy, CURVE_PRESETS } from "./v2curve.js";
import { parseUnits, plain } from "./trade.js";
import { pct, reason } from "./v2bridge.js";
import { usdRate, poolValue, warmLaunchPrices } from "./launchValuation.js";
import { mountLaunchGuide } from "./v2launchGuide.js";
import * as tokens from "./tokens.js";

const $=id=>document.getElementById(id);
const show=(id,on)=>{ $(id).hidden=!on; };
const text=(id,value)=>{ $(id).textContent=value; };
const check=(ok,why)=>{ if(!ok) throw Error(why); };
const pinned={lSOL:LSOL,SOL:WSOL,USDC,USDT};
export const quoteName=address=>Object.keys(pinned).find(n=>pinned[n].equals(address)) || tokens.short(address);
const numeric=(id,dec)=>parseUnits($(id).value,dec);
const showUnits=(n,dec,digits=7)=>shorten(plain(n,dec),digits);
function shorten(exact,digits=7) {
  // The editable values, transaction review and instruction data stay exact.
  const n=Number(exact);
  if (!n && !/^0(?:\.0*)?$/.test(exact)) return exact;
  if (!Number.isFinite(n)) return exact;
  return (n && (n<1e-11 || n>=1e14)) ? n.toExponential(4) :
    n.toLocaleString("en-US",{maximumSignificantDigits:digits});
}
const rateFor=quote=>{
  const usd=tokens.info(quote).usd;
  return Number.isFinite(usd) && usd>0 ? usd : 0;
};
function priceMap(c,x) {
  // Continuous marginal price, relative to the starting ratio. Quotes below
  // the graph use the program's integer settlement and fee arithmetic.
  const a=Number(c.virtualA+c.supply);
  return (a/(a-Number(c.supply)*x))**2;
}
function graph(c,share) {
  const top=priceMap(c,.9), y=n=>116-108*n/top;
  const line=Array.from({length:91},(_,i)=>`${(i*6).toFixed(1)},${y(priceMap(c,i/100)).toFixed(3)}`).join(" ");
  const marker=share*6,my=y(priceMap(c,share/100));
  const stops=[.25,.50,.75,1].map(n=>`<path d="M0 ${116-108*n}H540"/>`).join("");
  return `<svg viewBox="0 0 540 120" preserveAspectRatio="none" aria-hidden="true">
    <defs><linearGradient id="lcTint" x2="0" y2="1"><stop stop-color="currentColor" stop-opacity=".3"/><stop offset="1" stop-color="currentColor" stop-opacity=".01"/></linearGradient></defs>
    <g stroke="var(--paper-3)" fill="none">${stops}</g>
    <polygon points="0,116 ${line} 540,116" fill="url(#lcTint)"/>
    <polyline points="${line}" stroke="currentColor" stroke-width="2.8" vector-effect="non-scaling-stroke" fill="none"/>
    <path d="M${marker} 116V${my}H0" stroke="currentColor" stroke-dasharray="4 3" fill="none" stroke-width="1.5" vector-effect="non-scaling-stroke"/>
    </svg>
    <i style="left:${marker/5.4}%;top:${my/1.2}%"></i>
    <span>${shorten(top,4)}×</span>`;
}
function feeTerms() {
  const schedule=Number($("lDecay").checked), end=numeric("lFee",7);
  check(end && end>=500000n && end<=890000000n,"Set the swap fee from 0.05% to 89%.");
  const cliff=schedule?numeric("lStartFee",7):end;
  const periods=schedule?numeric("lSteps",0):0n, frequency=schedule?numeric("lInterval",0):0n;
  let reduction=0n;
  if(schedule) {
    check(cliff && cliff>end && cliff<=890000000n,"Set the opening fee above the final fee, up to 89%.");
    check(periods && periods<=65535n && frequency,"Enter 1 to 65,535 steps and a whole number of seconds per step.");
    check((cliff-end)%periods===0n,"Choose a step count that splits the fee decrease evenly. Try 10 steps.");
    reduction=(cliff-end)/periods;
    const seconds=frequency*periods;
    const length=seconds%3600n===0n?(seconds/3600n)+" h":seconds%60n===0n?(seconds/60n)+" min":seconds+" s";
    text("lScheduleText",`${pct(cliff)} → ${pct(end)} over ${length}. Each step takes off ${plain(reduction,7)} percentage points.`);
  }
  let activation=0n;
  if($("lLater").checked){
    const date=new Date($("lStartTime").value), diff=date.getTime()-Date.now();
    check(diff>0 && diff<=31*86400000,"Choose a future opening within 31 days.");
    activation=BigInt(Math.floor(date.getTime()/1000));
  }
  return {schedule,activation,cliff,periods,frequency,reduction};
}

export function launchSettings(io,render) {
  const clearGuide=mountLaunchGuide(io);
  const progress=$("lProgress");
  let sliderChoice=progress.value;
  function clearTrial() {
    $("lTrial").value="";
    progress.value=sliderChoice;
  }
  let selection="lSOL", preset="classic", reader=null, wanted=null, info=null, problem="", revision=0;
  let automatic=true, autoPaid=true, autoVirtual=true, pendingRead=false;
  const quote=()=>pinned[selection]||($("lQuoteMint").value.trim());
  const custom=()=>preset==="custom", target=()=>custom() && $("lShapeMode").value==="target";
  const filled=(value)=>{ $("lFdv").value=value;automatic=false; };
  function clearQuote(){
    revision++;
    reader=null;wanted=null;info=null;problem="";pendingRead=false;
    $("lValuePicks").replaceChildren();
  }
  function inspect() {
    const mint=String(quote()),r=io.connection;
    if (mint===wanted && reader===r) return;
    clearQuote();
    wanted=mint; reader=r;
    if (!tokens.isAddress(mint)) {problem="Paste a valid classic SPL quote mint.";return;}
    const rev=revision;
    pendingRead=true;
    readLaunchQuote(r,new PublicKey(mint)).then(data=>{
      if(rev===revision)info=data;
    }).catch(e=>{ if(rev===revision)problem=reason(e); })
    .finally(()=>{ if(rev===revision){pendingRead=false;render();} });
  }
  function dollarValue(amount) {
    if (!info || selection==="custom") return null;
    if(selection==="lSOL" && io.reserve()) return io.reserve()*BigInt(amount)/5000n;
    const usd=rateFor(info.mint);
    if (!usd) return ["USDC","USDT"].includes(selection)?BigInt(amount)*1000000n:null;
    const n=Math.round(amount*10**info.decimals/usd);
    return Number.isSafeInteger(n) && n>0?BigInt(n):null;
  }
  function reference(quote,dec) {
    return usdRate(String(quote),dec,quote.equals(LSOL)?io.launchStakeRate(quote):null);
  }
  function valuation(t) {
    const rate=reference(t.quote,t.dec);
    return {usd:poolValue(t,rate),rate};
  }
  function defaults(){
    const {decimals:dec}=info;
    const estimate=dollarValue(5000);
    if (automatic && estimate && document.activeElement!==$("lFdv")) {
      filled(plain(estimate,dec));
    }
    const picks=$("lValuePicks");
    const ref=reference(info.mint,dec);
    if (!estimate) picks.replaceChildren();
    else for (const [i,amount] of [5000,10000,50000].entries()) {
      const n=dollarValue(amount);
      if (!n) break;
      const b=picks.children[i]||document.createElement("button");
      b.type="button";
      b.textContent=ref?"≈$"+shorten(Number(n)/10**dec*ref.usd,3):
        showUnits(n,dec,4)+" "+quoteName(info.mint);
      b.onclick=()=>{filled(plain(n,dec));render();};
      if (!b.parentNode) picks.append(b);
    }
    text("lValueHelp","Opening price × full supply. You deposit zero "+quoteName(info.mint)+".");
  }
  function layout(){
    const item=CURVE_PRESETS.find(p=>p.id===preset);
    for (const b of document.querySelectorAll("[data-shape]")) b.setAttribute("aria-pressed",String(b.dataset.shape===preset));
    for (const b of document.querySelectorAll("[data-lquote]")) b.setAttribute("aria-pressed",String(b.dataset.lquote===selection));
    for (const b of document.querySelectorAll("[data-quote-name]")) b.textContent=info?quoteName(info.mint):selection==="custom"?"Quote":selection;
    show("lOtherQuote",selection==="custom");
    show("lQuoteRetry",!!problem && tokens.isAddress(wanted||""));
    show("lCustomShape",custom());show("lTarget",target());show("lRaw",custom()&&!target());
    show("lSchedule",$("lDecay").checked); show("lWhen",$("lLater").checked);
    text("lFeeLabel",$("lDecay").checked?"Final swap fee, %":"Swap fee, %");
    text("lScheduleText","");text("lTargetNote","");
    text("lShapeTag",item?.label||"Custom");
    text("lShapeNote",item?.description||"Set the slope using a target purchase or the virtual token balance.");
    if (!info) {
      text("lQuoteStatus",pendingRead?"Reading quote mint…":problem);
      text("lValueHelp","Enter the starting valuation in the selected quote token.");
      return;
    }
    const key=info.mint.toBase58();
    const quoteIntro=info.mint.equals(WSOL)?"SOL wraps in the pool. ":info.mint.equals(LSOL)?"Lean Staked SOL. ":"";
    const warnings=info.authorities.freeze?" The issuer can freeze accounts.":"";
    $("lQuoteStatus").innerHTML=`${quoteIntro}<a target="_blank" rel="noopener" href="${io.account(key)}">${tokens.short(key)} ↗</a> · ${info.decimals} decimals.${warnings}`+
      (selection==="custom"?`<p>Check the full mint address. Symbols can be copied.${info.mintAuthority?" The issuer can mint more tokens.":""}</p>`:"");
    defaults();
  }
  function preview(c,t) {
    const name=quoteName(t.quote),unit=n=>showUnits(n,t.dec)+" "+name;
    const percent=Number(sliderChoice);
    const trial=$("lTrial").value.trim();
    const r=trial ? previewBuy(c,numeric("lTrial",t.dec)) : previewShare(c,percent*100);
    const share=r ? 100*Number(r.sold)/Number(c.supply) : percent;
    show("lTrialReset",!!trial);
    text("lStartPrice",shorten(c.startPrice)+" "+name);
    const {usd,rate}=valuation(t);
    const source=usd?rate.via+" · "+rate.asOf:"USD quote unavailable";
    text("lStartValue",usd || unit(c.actualFdv));
    text("lStartReference",usd?unit(c.actualFdv):source);
    $("lStartReference").title=source;
    text("lValueHelp",(usd?usd+" at the current reference price. ":"")+"Opening price × full supply. You deposit zero "+name+".");
    const shareLabel=share>=99.9995?">99.99":shorten(share,5);
    text("lAt",r ? shareLabel+"% of supply" : "Unavailable");
    text("lMultiple",r ? shorten(r.multiple,5)+"×" : "—");
    progress.value=trial && r ? String(Math.min(90,Math.round(share))) : sliderChoice;
    progress.setAttribute("aria-valuetext",trial && r ? shareLabel+"% of supply bought by spend" : percent+"% of supply bought");
    $("lGraph").innerHTML=graph(c,Math.min(share,90));
    $("lGraph").classList.toggle("lc-outside",!r || share>90);
    const {fact}=io;
    $("lOutline").innerHTML=fact("Initial LP",showUnits(t.supply,DECIMALS)+" tokens + 0 "+name)+
      fact("Opening price",shorten(c.startPrice)+" "+name)+
      fact("Swap fee at open",pct(c.cliff))+
      fact("LP withdrawal",$("lLock").checked?"Permanently locked":"Position NFT holder");
    show("lOutline",true);
    $("lExample").innerHTML=r?
      fact("Buyer pays",unit(r.paid))+fact("Buyer receives",showUnits(r.sold,DECIMALS)+" tokens")+
      fact("Fee included",unit(r.fee))+fact("Real quote reserve",unit(r.net))+
      fact("Price after buy",shorten(r.price)+" "+name)+fact("Market cap after¹",unit(r.fdv)):
      '<p class="lc-help">This size is unavailable. Try a smaller share or a positive spend within the quote token’s precision.</p>';
    text("lCurveCaption",(r && share>90?"This buy goes beyond the chart. ":"")+
      "One buy at the "+pct(c.cliff)+" opening fee. Later trades and fees can change the result.");
    $("lTechnical").innerHTML=(r ? fact("LP fee on this buy",unit(r.lpFee))+fact("Protocol fee",unit(r.protocolFee)) : "")+
      fact("Real quote at launch","0 "+name)+
      fact("Virtual tokens",plain(t.virtualA,DECIMALS))+fact("Virtual quote",plain(t.virtualB,t.dec)+" "+name)+
      fact("Price at the curve limit",c.ceiling?shorten(c.ceiling.multiple,6)+"× opening price":"No finite limit")+
      fact("Protocol at open",pct(c.protocolRate)+" of trade");
    text("lCurveWarning",c.warning.replace("The opening FDV rounds up by less than one quote base unit.","The opening valuation rounds up by less than one quote base unit."));show("lCurveWarning",!!c.warning);
    if (c.target) text("lTargetNote","One opening buy of "+unit(c.target.paid)+" receives "+showUnits(c.target.sold,DECIMALS,10)+" tokens. This sets the curve. It does not execute a buy.");
    if (custom()&&!target()) text("lTargetNote","More virtual tokens flatten the curve. The supply stays fixed and the virtual quote adjusts to preserve the opening price.");
  }
  function compute() {
    check(info && !pendingRead,problem||"Reading the quote mint…");
    const quote=info.mint,dec=info.decimals,supply=numeric("lSupply",DECIMALS),fdv=numeric("lFdv",dec);
    check(supply && supply>1n,"Enter a valid supply with up to six decimals.");
    check(fdv,"Set a positive starting valuation in "+quoteName(quote)+".");
    const options=feeTerms();
    const base={supply,fdv,quoteDecimals:dec,cliff:options.cliff};
    let c;
    if (target()) {
      const soldBps=Number(numeric("lSold",2)||0n);
      if (autoPaid && document.activeElement!==$("lPaid")) {
        const example=previewShare(launchCurve({...base,preset:"balanced"}),soldBps);
        $("lPaid").value=example?plain(example.paid,dec):"";
      }
      c=targetCurve({...base,soldBps,paid:numeric("lPaid",dec)});
    } else if (custom()) {
      if (autoVirtual && document.activeElement!==$("lVirtualA")) $("lVirtualA").value=plain(supply,DECIMALS);
      c=launchCurve({...base,virtualA:numeric("lVirtualA",DECIMALS)});
    } else c=launchCurve({...base,preset});
    const {virtualA,virtualB}=c;
    launchTerms(virtualB,options.cliff,virtualA,supply,options);
    const t={quote,dec,supply,virtualA,virtualB,...options,expectedQuote:quoteFingerprint(info),
      quoteWarnings:[...info.warnings],startPrice:c.startPrice,fdv:c.actualFdv};
    preview(c,t);
    return t;
  }
  function terms(){
    warmLaunchPrices(render);
    inspect();
    layout();
    try {
      const t=compute();
      show("lModel",true);show("lCurveIssue",false);
      return t;
    } catch(e) {
      show("lOutline",false);show("lModel",false);show("lCurveIssue",true);text("lCurveIssue",reason(e));
      throw e;
    }
  }
  function replaceQuote() {
    clearQuote();
    clearTrial();
    automatic=autoPaid=true;
    $("lFdv").value=$("lPaid").value="";
    render();
  }
  for(const b of document.querySelectorAll("[data-lquote]")) b.onclick=()=>{
    if(selection===b.dataset.lquote)return;
    selection=b.dataset.lquote;
    replaceQuote();
    if(selection==="custom") $("lQuoteMint").focus();
  };
  for (const b of document.querySelectorAll("[data-supply]")) b.onclick=()=>{$("lSupply").value=b.dataset.supply;render();};
  for (const b of document.querySelectorAll("[data-shape]")) b.onclick=()=>{preset=b.dataset.shape;render();};
  $("lQuoteMint").oninput=replaceQuote;
  $("lQuoteRetry").onclick=()=>{clearQuote();render();};
  $("lFdv").oninput=()=>{automatic=false;render();};
  $("lVirtualA").oninput=()=>{autoVirtual=false;render();};
  $("lPaid").oninput=()=>{autoPaid=false;render();};
  for(const id of ["lSupply","lSold","lShapeMode","lFee","lDecay","lStartFee","lSteps","lInterval","lLater","lStartTime","lTrial"])
    $(id).oninput=render;
  progress.oninput=()=>{
    sliderChoice=progress.value;
    clearTrial();
    render();
  };
  $("lTrialReset").onclick=()=>{clearTrial();render();progress.focus();};
  $("lGraph").onclick=e=>{
    const {left,width}=$("lGraph").getBoundingClientRect();
    if(!width) return;
    progress.value=String(Math.round(90*(e.clientX-left)/width));
    progress.oninput();
  };
  function reset(){
    clearGuide();
    sliderChoice=progress.defaultValue;
    clearTrial();
    clearQuote();
    selection="lSOL";preset="classic";automatic=autoPaid=autoVirtual=true;
    for(const id of ["lQuoteMint","lFdv","lPaid","lVirtualA","lStartTime"]) $(id).value="";
    $("lShapeMode").value="target";$("lDecay").checked=$("lLater").checked=false;
    for(const id of ["lSupply","lSold","lFee","lStartFee","lSteps","lInterval","lProgress"])$(id).value=$(id).defaultValue;
  }
  return {terms,reset,valuation};
}
