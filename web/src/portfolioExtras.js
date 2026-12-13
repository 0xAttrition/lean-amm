import * as tokens from "./tokens.js";
import {readPresales,payment} from "./presaleReceipts.js";

const client = globalThis.document?.documentElement?.hasAttribute("data-client");
const launches=client?"/presales":"https://launch.leanclient.app", proofs=client?"":"https://proofs.leanclient.app";
const explorer="https://explorer.solana.com/tx/";
const proofMarket="AE7m5Xh5aSFEBLsxV2Jukm87yswsC7QnNAt8iSvLkJEj";
const stages={claim:"Launched",cancelled:"Reclaimed",refund:"Refunds open",upcoming:"Upcoming",filled:"Full · waiting for the scheduled close",open:"Open",finalize:"Ready to finalize"};
const sig=s=>typeof s==="string"&&/^[1-9A-HJ-NP-Za-km-z]{64,88}$/.test(s);
const amount=(raw,dp=9)=> {
  const scale=10n**BigInt(dp);
  const tail=(raw%scale).toString().padStart(dp,"0").replace(/0+$/,"");
  return (raw/scale).toLocaleString("en-US")+(tail?"."+tail:"");
};
function el(tag,cls,text) {
  const e=document.createElement(tag);
  if(cls)e.className=cls;
  if(text!=null)e.textContent=text;
  return e;
}
function link(url,text,cls="pf-action"){
  const a=el("a",cls,text);
  a.href=url;
  return a;
}
function note(text,url,label){
  const d=el("div","pf-empty",text+" ");
  if(url)d.append(link(url,label));
  return d;
}
function clean(v) {
  return String(v||"").replace(/[\p{Cc}\p{Cf}]/gu," ").trim().slice(0,84);
}
function line(title,subtitle,action){
  const d=el("div","pf-line pf-extra-line"),text=el("div");
  text.append(title,el("small",null,subtitle));
  d.append(text,action);
  return d;
}
export function proofTotals(data,wallet) {
  if(data?.market!==proofMarket||data.cluster!=="mainnet-beta"||typeof data.partial!=="boolean"||
    !Array.isArray(data.items)||data.items.length>1000)throw Error();
  const seen=new Set(),payments=new Set(),paid=new Set(),rows=[];
  let sum=0n;
  for(const r of data.items){
    if(!(r?.prover===wallet||r?.payout?.to===wallet))continue;
    const free=r.kind==="free", key=r.id+"/"+r.index;
    if(seen.has(key))continue;
    if(!(free?typeof r.id==="string"&&/^[a-f0-9]{64}$/.test(r.id)&&r.status==="accepted"&&!r.payout:
        r.kind==="vault"&&typeof r.id==="string"&&tokens.isAddress(r.id)&&Number.isSafeInteger(r.index)&&r.index>=0))throw Error();
    seen.add(key);
    const p=r.payout;
    if(p?.to===wallet){
      if(free||r.status!=="paid"||!sig(p.signature)||typeof p.lamports!=="string"||!/^\d{1,20}$/.test(p.lamports)||
          paid.has(r.id)||payments.has(p.signature))throw Error();
      paid.add(r.id);payments.add(p.signature);sum+=BigInt(p.lamports);
    }
    rows.push({...r,payout:p?.to===wallet?p:null});
  }
  return {sum,rows,partial:data.partial};
}
async function proofList({owner,proofs:root,signal}) {
  const res=await fetch(proofs+"/api/proof-activity",{credentials:"omit",redirect:"error",
    signal:AbortSignal.any([signal,AbortSignal.timeout(14000)])});
  if(!res.ok)throw Error();
  const {sum,rows,partial}=proofTotals(await res.json(),String(owner));
  if(signal.aborted)return;
  const summary=el("div","pf-note");
  summary.append(el("strong",null,(partial?"At least ":"")+amount(sum)+" SOL"),
    el("small",null,"Net payouts in the public bounty index. Voluntary transfers are separate."));
  const entries=rows.map(r=>{
    const free=r.kind==="free", paid=r.payout;
    const status=paid?"Paid "+amount(BigInt(paid.lamports))+" SOL":free?"Accepted free proof":
      (r.status==="paid"?"Paid to another wallet":"Bounty · "+clean(r.status).replace(/_/g," "));
    const href=proofs+(free?"/proofs/":"/bounties/")+r.id;
    return line(link(href,clean(r.title)||tokens.short(r.id),"pf-item-link"),status,
      link(paid?explorer+paid.signature:href,paid?"Payment ↗":"Receipt ↗"));
  });
  root.replaceChildren();
  if(partial)root.append(note("The proof index is incomplete. Some receipts may be missing.",proofs+"/bounties/mine","Review"));
  if(entries.length)root.append(summary,...entries);
  else if(!partial)root.append(note("No public bounty submissions or accepted free proofs for this wallet.",proofs+"/bounties","Find a bounty ↗"));
  root.append(el("small","pf-explainer","Only public submissions appear here. Keep your receipt link while a free proof is pending."));
}

async function saleList(ctx) {
  const {owner,connection,presales:root,signal,run,refresh,current}=ctx;
  const {rows,incomplete}=await readPresales(connection,owner,signal);
  if(signal.aborted)return;
  const ready=r=>!!r.receipt&&["claim","cancelled","refund"].includes(r.phase);
  const rank=r=>ready(r)?0:r.receipt?1:2;
  rows.sort((a,b)=>rank(a)-rank(b));
  const labels=[];
  const entries=rows.map(r=>{
    const sale=launches+"/"+r.sale, title=link(sale,"","pf-item-link");
    title.title="Mint "+r.mint;
    const tokensLabel=()=>{title.textContent=(r.receipt?"":"Created · ")+clean(tokens.label(r.mint))};
    labels.push(tokensLabel);tokensLabel();
    const quote=value=>amount(value,r.usdc?6:9)+(r.usdc?" USDC":" SOL");
    const memo=(r.receipt?quote(r.amount)+" contributed":quote(r.raised)+" raised") +
      (r.capBps?" · "+r.capBps/100+"% wallet limit · "+quote(r.limit)+" now":"")+
      (r.customToken?" · Custom token controls":"");
    const destination=link(sale,ready(r)?"Review ↗":"View ↗");
    if(!ready(r))return line(title,memo+" · "+stages[r.phase],destination);
    const claim=r.phase==="claim";
    if(claim && r.customToken) return line(title,"Custom token · review transfer rules before claiming",link(sale,"Review claim ↗"));
    const action=claim?"Claim":"Refund";
    const details=claim?amount(r.tokens,r.decimals)+" tokens"+(r.back?" + "+quote(r.back):""):quote(r.back);
    const button=el("button","pf-action pf-collect",action);
    button.dataset.collect=claim?"claim":"refund";
    button.type="button";button.setAttribute("aria-label",action+" "+details+" for "+tokens.short(r.mint));
    const d=line(title,details+" · Receipt "+tokens.short(r.receipt),button);
    const caption=d.firstChild;
    caption.append(el("small",null,claim?"To your wallet. A new token account may need SOL for rent.":"To your wallet. Network fees apply."),destination);
    button.onclick=async()=>{
      const active=()=>current()&&!signal.aborted&&button.isConnected;
      if(!active())return;
      const success=await run(button,action+" "+details,()=>payment(connection,owner,r,active));
      if(success&&active())refresh();
    };
    return d;
  });
  root.replaceChildren();
  if(incomplete)root.append(note("Some Launch accounts were unavailable. Your list may be incomplete.",launches+"/mine","Review on Launch ↗"));
  if(entries.length)root.append(...entries);
  else if(!incomplete)root.append(note("No open receipts or created Fair Launches for this wallet.",launches+(client?"":"/"),"Browse Fair Launches ↗"));
  root.append(el("small","pf-explainer","Completed claims and refunds close their receipts. Open a Fair Launch to see its full terms."));
  ctx.onReceipts?.();
  if(rows.length){
    await tokens.lookup([...new Set(rows.map(r=>String(r.mint)))].slice(0,50)).catch(()=>{});
    if(!signal.aborted)labels.forEach(update=>update());
  }
}

export async function portfolioExtras(ctx) {
  const load=async (load,root,where,label)=>{
    root.replaceChildren(note("Reading mainnet…"));
    try {await load(ctx);}
    catch {if(!ctx.signal.aborted)root.replaceChildren(note("Couldn’t load this section.",where,label+" ↗"));}
  };
  await Promise.all([load(saleList,ctx.presales,launches+"/mine","My Fair Launches"),load(proofList,ctx.proofs,proofs+"/bounties/mine","My bounties")]);
}
