// A check is scoped to one selected market. Account bytes, the Clock and
// the upgrade authority all come from one finalized read. The market feed
// only suggests addresses. Never pass a wallet or a signer into this module.
import {Buffer} from "buffer";
import {PublicKey,SYSVAR_CLOCK_PUBKEY} from "@solana/web3.js";
import {TOKEN_2022,WSOL,parsePool} from "./amm.js";
import * as tokens from "./tokens.js";
import {readPosition,positionState} from "./v2.js";
import {readMint,inspectPoolSnapshot} from "./v2accounts.js";
import {V2_ENABLED,V2_GENESIS,V2_PROGRAM,V2_BUILD_SHA256} from "./v2deployment.js";
import {readDeployment} from "./v2verify.js";

const loader=new PublicKey("BPFLoaderUpgradeab1e11111111111111111111111");
const clockOwner="Sysvar1111111111111111111111111111111111111";
const programData=p=>PublicKey.findProgramAddressSync([p.toBuffer()],loader)[0];
const key=value=>new PublicKey(value);
const requireValid=x=>{if(!x)throw Error("Unconfirmed account");};
const optional=f=>{try{return f();}catch{return null;}};
const amount=n=>n.toLocaleString("en-US");
const esc=x=>String(x).replace(/[&<>"']/g,c=>({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"}[c]));
const clean=s=>typeof s==="string"?s.normalize("NFKC").replace(/[\p{Cc}\p{Cf}\u2028\u2029]/gu,"").trim().slice(0,100):"";
const short=x=>tokens.short(String(x));
const dataLink=x=>"https://explorer.solana.com/address/"+x;
const directory=globalThis.document?.documentElement?.hasAttribute("data-client")?"":"https://proofs.leanclient.app";
const link=(href,text)=>`<a href="${esc(href)}" target="_blank" rel="noopener noreferrer">${esc(text)} ↗</a>`;
const address=(x,label="")=>`<span class="vc-address">${esc(label)} ${link(dataLink(x),x)}</span>`;
const proof=(id,label)=>link(directory+"/amm-v2?property="+id,label);
const normalized=s=>clean(s).replace(/\s+/g," ").toLowerCase();

// A match is a reason to compare addresses, never proof of impersonation.
// Compare only familiar tokens and other loaded markets, without a search API.
export function nameCollisions(mint,pools=[],info=tokens.info) {
  const candidates=new Set([...tokens.POPULAR,...pools.flatMap(p=>[String(p.mintA),String(p.mintB)])]);
  candidates.delete(String(mint));
  const {symbol,name}=info(String(mint)), found=[];
  for(const other of candidates){
    if(!tokens.isAddress(other))continue;
    const token=info(other);
    const ticker=normalized(symbol);
    const isSymbol=ticker&&[token.symbol,tokens.TRUSTED[other]].some(s=>normalized(s)===ticker);
    const isName=normalized(name)&&normalized(name)===normalized(token.name);
    if(isSymbol||isName)found.push({other,match:isSymbol?"ticker":"name",value:clean(isSymbol?symbol:name)});
    if(found.length===3)break;
  }
  return found;
}

// Round down so that a partial lock can never appear as a full one.
export function lockedShare(n,total) {
  if(typeof n!=="bigint"||typeof total!=="bigint"||total<=0n||n<0n||n>total)return null;
  const bps=n*10000n/total;
  if(n>0n&&!bps)return "<0.01%";
  return Number(bps)/100+"%";
}

function programStatus(program,account,data,slot) {
  requireValid(account?.executable===true);
  if(!account.owner.equals(loader)){
    requireValid(["BPFLoader2111111111111111111111111111111111","BPFLoader1111111111111111111111111111111111"].includes(String(account.owner)));
    requireValid(Buffer.from(account.data).readUInt32LE(0)===0x464c457f);
    return {frozen:true,authority:null};
  }
  const ref=Buffer.from(account.data),id=programData(program);
  requireValid(ref.length===36&&ref.readUInt32LE()===2&&key(ref.subarray(4)).equals(id));
  requireValid(data?.executable===false&&data.owner.equals(loader));
  const d=Buffer.from(data.data);
  requireValid(d.length>=49&&d.readUInt32LE()===3&&d[12]<=1&&d.readUInt32LE(45)===0x464c457f);
  const deployed=d.readBigUInt64LE(4);
  requireValid(deployed>0n&&deployed<=slot);
  return {frozen:d[12]===0,authority:d[12]===0?null:key(d.subarray(13,45)),deployed,id};
}

function tokenIds({pool,mint}) {
  const mints=pool?[pool.mintA,pool.mintB].map(String):[];
  if(mint){
    requireValid(!pool||mints.includes(String(mint)));
    return [String(mint),...mints.filter(x=>x!==String(mint))];
  }
  requireValid(mints.length===2&&mints[0]!==mints[1]);
  return mints;
}
function verifyLegacy(pool,program,raw) {
  requireValid(raw?.executable===false&&raw.owner.equals(program));
  const p=parsePool(pool.address,raw.data);
  requireValid(p&&p.mintA.equals(pool.mintA)&&p.mintB.equals(pool.mintB)&&!p.mintA.equals(p.mintB));
  const auth=PublicKey.createProgramAddressSync([Buffer.from("auth"),p.address.toBuffer(),Buffer.from([p.bump])],program);
  requireValid(p.auth.equals(auth));
  return p;
}
export async function readChecks({connection,pool,mint,legacyProgram,position}) {
  const ids=tokenIds({pool,mint}),v2=pool?.version===2;
  const program=pool?key(v2?V2_PROGRAM:legacyProgram):null;
  const keys=[SYSVAR_CLOCK_PUBKEY,...ids.map(key)];
  if(pool)keys.push(pool.address,program,programData(program));
  if(v2)keys.push(pool.vaultA,pool.vaultB);
  if(v2&&position)keys.push(position.address);
  requireValid(new Set(keys.map(String)).size===keys.length);
  const reader=connection();
  const [genesis,raw]=await Promise.all([reader.getGenesisHash(),reader.getMultipleAccountsInfo(keys,"finalized")]);
  requireValid(genesis===V2_GENESIS&&Array.isArray(raw)&&raw.length===keys.length);
  const entries=new Map(keys.map((k,i)=>[String(k),raw[i]])),get=k=>entries.get(String(k));
  const clock=raw[0];
  requireValid(clock?.executable===false&&String(clock.owner)===clockOwner&&clock.data.length===40);
  const bytes=Buffer.from(clock.data), slot=bytes.readBigUInt64LE(),time=Number(bytes.readBigInt64LE(32));
  requireValid(slot>0n&&slot<=BigInt(Number.MAX_SAFE_INTEGER)&&Math.abs(time-Date.now()/1000)<180);
  const result={slot,time,mints:ids.map(id=>optional(()=>{
    requireValid(get(id)?.executable===false);
    return readMint(key(id),get(id),bytes.readBigUInt64LE(16),true);
  }))};
  if(!pool)return result;
  const programInfo=optional(()=>programStatus(program,get(program),get(programData(program)),slot));
  const checked=optional(()=>{
    if(!v2)return verifyLegacy(pool,program,get(pool.address));
    requireValid(V2_ENABLED&&pool.program.equals(program));
    const data=[pool.address,pool.mintA,pool.mintB,pool.vaultA,pool.vaultB,SYSVAR_CLOCK_PUBKEY].map(get);
    requireValid(data.every(a=>a?.executable===false));
    return inspectPoolSnapshot(pool,data);
  });
  if(!checked)return result;
  result.program=programInfo;
  result.pool=checked;
  if(!v2)return result;
  if(position)result.position=optional(()=>{
    const raw=get(position.address);
    requireValid(raw?.executable===false&&raw.owner.equals(program));
    const pos=readPosition(raw.data,key);
    requireValid(pos.pool.equals(pool.address)&&pos.nft.equals(position.nft)&&pos.permanent<=checked.permanent);
    return positionState(checked,pos);
  });
  if(programInfo){
    try{
      // Reuse the wallet's release policy with the very same account bytes.
      // No second bank, speculative upgrade assumption or additional RPC.
      const deployment=await readDeployment({getGenesisHash:async()=>genesis,
        getMultipleAccountsInfo:async keys=>keys.map(get)});
      result.matched=deployment.sha256===V2_BUILD_SHA256;
    }catch{result.matched=false;}
  }
  return result;
}

// Raw account and proof details are behind disclosures. There is deliberately
// no composite safety rating. Each row explains what its own evidence means.
function row(id,label,value,kind,body) {
  return `<details class="vc-row" data-check="${id}">
    <summary><span>${esc(label)}</span><b class="vc-${kind}">${esc(value)}</b></summary>
    <div class="vc-data">${body}</div></details>`;
}
function tokenRow(id,token) {
  const title=clean(tokens.info(id).symbol)||short(id);
  const account=address(id,"Mint");
  const readError=row(id,title,"Unknown","muted",account+"<p>Mint and freeze settings could not be read.</p>");
  if(!token)return readError;
  const {mintAuthority:mint,authorities:{freeze}}=token;
  const wrapped=id===String(WSOL);
  const flags=token.program.equals(TOKEN_2022);
  const warnings=flags?token.warnings.filter(w=>!w.endsWith("can mint more tokens.")&&!w.endsWith("can freeze token accounts.")):[];
  const value=mint&&freeze?"Mint & freeze on":mint?"Minting on":freeze?"Freeze on":warnings.length?"Review controls":"Mint & freeze off";
  return row(id,title,value,mint||freeze||warnings.length?"watch":"good",
    account+
    `<p><strong>New supply.</strong> ${mint?"An authority can issue more tokens.":wrapped?"Wrapped SOL reflects SOL deposited into token accounts.":"The mint has no authority to issue more tokens."}</p>
    ${mint?address(mint,"Mint authority"):""}
    <p><strong>Account freezes.</strong> ${freeze?"An authority can freeze individual accounts.":"There is no freeze authority. This does not guarantee transfers will succeed."}</p>
    ${freeze?address(freeze,"Freeze authority"):""}
    ${flags?`<p><strong>Token-2022.</strong> Additional controls can affect transfers.</p>${warnings.map(w=>`<p class="vc-watch">${esc(w)}</p>`).join("")}`:""}`);
}
function poolRows(ctx,result) {
  const {pool,legacyProgram,position}=ctx;
  if(!pool)return ctx.external?`<p class="vc-note">The chart uses an external pool. Lean AMM proofs and lock data do not apply. ${link(dataLink(ctx.external),"Inspect this pool")}</p>`:
    '<p class="vc-note">No matching pool selected. Only the token can be checked.</p>';
  const v2=pool.version===2,program=v2?V2_PROGRAM:String(legacyProgram);
  const status=result?.program,checked=result?.pool;
  const programLabel=v2?"Lean v2 code":"Lean v1 code";
  const controls=(!status?"Could not confirm the deployed program and its upgrade authority.":
    status.frozen?"The loader has no upgrade authority. This concerns the pool code only.":
    "The upgrade authority can replace the code. Recheck before relying on these results.");
  const details=address(pool.address,"Pool")+address(program,"Expected program")+
    (status?.authority?address(status.authority,"Upgrade authority"):"")+
    (status?.id?address(status.id,"Program data"):"")+
    (status?.deployed?`<p>Deployed at slot ${amount(status.deployed)}.</p>`:"")+
    (v2?`<p>${result?.matched?"Matches the reviewed executable.":"The reviewed build could not be confirmed."} Expected SHA-256</p><code>${V2_BUILD_SHA256}</code>`:"")+
    link(directory+"/p/"+program,"Check this program independently");
  const rows=[row("code",programLabel,!status?"Unknown":status.frozen?"Immutable":"Upgradeable",
    !status?"muted":status.frozen?"good":"watch","<p>"+controls+"</p>"+details)];
  const p=v2?checked:null;
  const percent=p&&lockedShare(p.permanent,p.liquidity);
  const label=!p?"Unknown":!p.liquidity?"Empty":percent+" permanent";
  let note=!v2?"V1 uses LP tokens. A holder’s balance alone cannot establish which tokens are locked.":
    !p?"Could not verify this pool’s mints and vaults.":
    !p.liquidity?"There are no outstanding liquidity units.":
    amount(p.permanent)+" of "+amount(p.liquidity)+" total liquidity units are recorded as permanently locked. Other units may still be vesting. This does not lock the token price or guarantee withdrawals.";
  if(p?.adjustable)note+=" This pool allows its sole position holder to adjust reserves when all liquidity is unlocked.";
  if(p&&!status?.frozen)note+=" The lock depends on the current pool code.";
  rows.push(row("locks","Pool liquidity",label,!p?.liquidity?"muted":p.permanent===p.liquidity?"plain":"watch",
    "<p>"+esc(note)+"</p>"+address(pool.address,"Pool")));
  if(position&&v2){
    const pos=result?.position;
    rows.push(row("position","Selected position",!pos?"Unknown":pos.locked||pos.permanent?"Lock recorded":"No lock",pos?"plain":"muted",
      (pos?`<p>${amount(pos.available)} units available, ${amount(pos.locked)} still vesting and ${amount(pos.permanent)} permanently locked at this slot.</p>`:
        "<p>Could not match this position to the selected pool and NFT.</p>")+
      "<p>These are position units. Current NFT ownership and token transfers are separate checks.</p>"+address(position.address,"Position")));
  }
  if(!v2)return rows.join("")+'<p class="vc-note">V2 proofs do not cover this V1 pool.</p>';
  rows.push(row("balance","Vault balances",!p?"Unknown":p.impaired?"Shortfall":"Cover ledger",
    !p?"muted":p.impaired?"danger":"plain",
    (!p?"<p>Could not confirm both token vaults.</p>":`<p>Each vault should hold at least its real reserve plus outstanding LP and protocol fees. Values below are in raw token units.</p>
    ${[p.a,p.b].map(side=>`<p><strong>${esc(tokens.label(side.mint))}</strong> · ${amount(side.balance)} held, ${amount(side.reserve+side.owed+side.protocol)} required.</p>${address(side.vault,"Vault")}`).join("")}
    <p>This snapshot cannot guarantee a trade or payout. ${esc(p.blocked||"")}</p>`)));
  const verified=result?.matched;
  rows.push(row("proof","Proof coverage",verified?"Selected rules":"Build unconfirmed",verified?"plain":"muted",
    (verified?"<p>These proofs concern the reviewed AMM build. They do not verify this token or guarantee the value of your position.</p>":
      "<p>The deployed build could not be matched. The links below are references only.</p>")+
    `<p><strong>Withdrawals · source.</strong> Splitting a withdrawal cannot increase the gross payout if no other reserve change occurs. Token transfer fees and separate fee claims are excluded. ${proof("source-split-cap","Check the bound")}</p>
     <p><strong>LP fees · source.</strong> In the accounting model, settled and outstanding earnings stay within fee credits. Position weights must add up and checkpoints must be current when liquidity changes. ${proof("source-conservation","Review assumptions")}</p>
     <p><strong>Swaps · compiled code.</strong> Selected checks on successful swaps rely on a model of execution and nested calls. This is partial coverage. ${proof("compiled-swap-covered","Inspect the claim")}</p>
     ${link(directory+"/amm-v2#replay","Replay the proofs")}`));
  return rows.join("");
}
export function renderChecks(ctx,result) {
  const ids=tokenIds(ctx);
  return ids.map((id,i)=>tokenRow(id,result?.mints?.[i])).join("")+poolRows(ctx,result);
}
function identityNote(ctx) {
  return tokenIds(ctx).map(id=>{
    const matches=nameCollisions(id,ctx.pools);
    if(!matches.length)return "";
    const {value,match}=matches[0];
    return `<div class="vc-conflict"><strong>Same ${match}, different mint</strong>
      <div>Another token uses “${esc(value)}”. Compare the full addresses before trading.</div>
      ${address(id,"Selected")}${matches.map(x=>address(x.other,"Other mint")).join("")}</div>`;
  }).join("");
}

// Keep native disclosures, focus and in-flight checks across periodic rerenders.
// Never reuse an observation from another reader, market or position.
const mounted=new WeakMap();
const contextKey=ctx=>[ctx.mint,ctx.pool?.address,ctx.external,ctx.pool?.version,
  ctx.pool?.mintA,ctx.pool?.mintB,ctx.pool?.vaultA,ctx.pool?.vaultB,ctx.position?.address,
  ctx.position?.nft,ctx.legacyProgram].join("|");
function makePanel(ctx,mode) {
  const el=document.createElement("section");
  el.className="vc-panel vc-"+mode;
  el.innerHTML=`<div class="vc-notices"></div>
    <details class="vc-wrap"><summary><svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" aria-hidden="true">
      <circle cx="10.5" cy="10.5" r="7.5"/><path d="m16 16 5 5M7 10h7m-7 3h4"/></svg>
      <span>${mode==="token"?"Token & pool checks":"Pool checks"}</span></summary>
      <div class="vc-toolbar"><span role="status" aria-live="polite"></span><button type="button">Recheck</button></div>
      <div class="vc-rows"></div>
      <p class="vc-note">One mainnet reader. Settings can change. ${mode==="token"?"A swap may use a different route.":""}</p>
    </details>`;
  const wrap=el.querySelector(".vc-wrap"),button=el.querySelector("button");
  const rows=el.querySelector(".vc-rows"),status=el.querySelector("[role=status]");
  const panel={ctx,el,reader:ctx.connection(),id:contextKey(ctx),updated:0};
  const update=async force=>{
    if(!el.isConnected||el.closest("[hidden],dialog:not([open])")||!wrap.open||button.disabled||
        (!force&&Date.now()-panel.updated<60000))return;
    const {ctx,reader}=panel;
    if(ctx.connection()!==reader)return;
    button.disabled=true;
    status.textContent="Checking mainnet…";
    const open=new Set([...rows.querySelectorAll("details[open]")].map(d=>d.dataset.check));
    rows.replaceChildren();
    let timer,result=null;
    try {
      const timeout=new Promise((_,reject)=>{timer=setTimeout(reject,15000);});
      result=await Promise.race([readChecks(ctx),timeout]);
    }catch{}finally{clearTimeout(timer);}
    if(ctx.connection()!==reader)result=null;
    rows.innerHTML=renderChecks(panel.ctx,result);
    for(const detail of rows.querySelectorAll("details"))if(open.has(detail.dataset.check))detail.open=true;
    status.textContent=result?`Finalized · ${new Date(result.time*1000).toISOString().slice(11,19)} UTC`:"Read unavailable";
    status.title=result?"Slot "+amount(result.slot):"Use Recheck to try again.";
    if(result)status.innerHTML+=`<a href="https://explorer.solana.com/block/${result.slot}" target="_blank" rel="noopener noreferrer">Slot ${amount(result.slot)} ↗</a>`;
    panel.updated=Date.now();
    button.disabled=false;
  };
  panel.sync=next=>{
    panel.ctx=next;
    const note=identityNote(next),notices=el.querySelector(".vc-notices");
    if(panel.note!==note){notices.innerHTML=note;panel.note=note;}
    void update(false);
  };
  button.onclick=()=>void update(true);
  wrap.ontoggle=()=>void update(false);
  wrap.open=mode!=="manage";
  return panel;
}

export function mountChecks(anchor,ctx,mode="manage") {
  let panel=mounted.get(anchor);
  if(!panel||panel.id!==contextKey(ctx)||panel.reader!==ctx.connection()){
    const wasOpen=panel?.el.querySelector(".vc-wrap").open;
    panel?.el.remove();
    panel=makePanel(ctx,mode);
    mounted.set(anchor,panel);
    if(wasOpen!==undefined)panel.el.querySelector(".vc-wrap").open=wasOpen;
  }
  const {el}=panel;
  if(mode==="token"){
    if(anchor.previousElementSibling!==el)anchor.before(el);
  }else if(anchor.nextElementSibling!==el)anchor.after(el);
  panel.sync(ctx);
}

export const poolButton=id=>`<button class="vc-button" type="button" data-check-pool="${esc(id)}" aria-expanded="false">Checks</button>`;
// On a large list, render controls only. A single selected row owns a panel.
const activeList=new WeakMap();
export function bindPoolChecks(list,rows,ctx) {
  const buttons=[...list.querySelectorAll("[data-check-pool]")];
  const select=button=>{
    const current=activeList.get(list),id=button?.dataset.checkPool;
    const pool=id&&rows.find(p=>String(p.address)===id);
    const same=current&&current.id===id;
    current?.button.setAttribute("aria-expanded","false");
    current?.host.remove();
    activeList.delete(list);
    if(!pool)return;
    const host=same?current.host:document.createElement("div");
    if(!same)host.innerHTML="<span hidden></span>";
    host.className="vc-inline";
    button.setAttribute("aria-expanded","true");
    button.closest(".prow").append(host);
    activeList.set(list,{id,host,button});
    mountChecks(host.firstElementChild,{...ctx,pool},"list");
  };
  const previous=activeList.get(list);
  if(previous)select(buttons.find(b=>b.dataset.checkPool===previous.id));
  for(const button of buttons)button.onclick=()=>select(button.getAttribute("aria-expanded")==="true"?null:button);
}
