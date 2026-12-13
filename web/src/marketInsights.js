// Display-only readings. Never use a holder ranking as a list of beneficial owners.
import {PublicKey,SYSVAR_CLOCK_PUBKEY} from "@solana/web3.js";
import {Buffer} from "buffer";
import {WSOL,TOKEN_2022} from "./amm.js";
import {V2_GENESIS} from "./v2deployment.js";
import {readMint} from "./v2accounts.js";
import {short,label,isAddress} from "./tokens.js";

export const escapeText=value=>String(value).replace(/[&<>"']/g,c=>({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"}[c]));
const verify=ok=>{if(!ok)throw Error("Incomplete snapshot");};
const key=x=>new PublicKey(x);
const percent=(n,total)=>{
  if(total<=0n||n<0n||n>total)return "—";
  const bps=n*10000n/total;
  return n&&!bps?"&lt;0.01%":Number(bps)/100+"%";
};
const units=(n,d)=>{
  const scale=10n**BigInt(d);
  const part=(n%scale).toString().padStart(d,"0").replace(/0+$/,"");
  return (n/scale).toLocaleString("en-US")+(part?"."+part:"");
};
const link=(id,text)=>`<a target="_blank" rel="noopener noreferrer" href="https://explorer.solana.com/address/${id}" title="${id}">${escapeText(text)} ↗</a>`;

// The ranking is a hint. Re-read mint supply, Clock and all selected accounts
// together, at or after the ranking slot. Never sum floating-point UI amounts.
export async function readHolders(reader,mint) {
  const id=key(mint);
  verify(!id.equals(WSOL));
  const [cluster,largest]=await Promise.all([reader.getGenesisHash(),reader.getTokenLargestAccounts(id,"finalized")]);
  const slot=largest?.context?.slot,items=largest?.value;
  verify(cluster===V2_GENESIS&&Number.isSafeInteger(slot)&&slot>0&&Array.isArray(items)&&items.length&&items.length<=20);
  const keys=items.map(a=>key(a.address));
  verify(new Set(keys.map(String)).size===keys.length);
  const batch=await reader.getMultipleAccountsInfo([id,SYSVAR_CLOCK_PUBKEY,...keys],{commitment:"finalized",minContextSlot:slot});
  verify(batch.length===keys.length+2);
  const [raw,time,...accounts]=batch;
  verify(time?.executable===false&&String(time.owner)==="Sysvar1111111111111111111111111111111111111"&&time.data.length===40);
  const clock=Buffer.from(time.data),at=clock.readBigUInt64LE(0);
  verify(at>=BigInt(slot)&&at-BigInt(slot)<=150n&&Math.abs(Number(clock.readBigInt64LE(32))-Date.now()/1000)<180);
  verify(raw?.executable===false);
  const token=readMint(id,raw,clock.readBigUInt64LE(16),true);
  verify(token.supply>0n);
  const rows=accounts.map((a,i)=>{
    verify(a?.executable===false&&a.owner.equals(token.program));
    const b=Buffer.from(a.data);
    verify((b.length===165||b.length>=166&&a.owner.equals(TOKEN_2022)&&b[165]===2)&&
      key(b.subarray(0,32)).equals(id)&&[1,2].includes(b[108]));
    return {id:String(keys[i]),owner:String(key(b.subarray(32,64))),balance:b.readBigUInt64LE(64)};
  }).filter(x=>x.balance>0n).sort((a,b)=>a.balance>b.balance?-1:a.balance<b.balance?1:0);
  const sum=rows.reduce((n,r)=>n+r.balance,0n);
  verify(sum>0n&&sum<=token.supply);
  return {rows,sum,slot:at,supply:token.supply,decimals:token.decimals};
}

// A comparable denominator even if the tokens in the quote legs differ.
// Only real reserves of this mint are counted. No virtual inventory or fees.
export function reserveSplit(pools,mint) {
  const seen=new Set(),rows=[];
  let skipped=0;
  for(const p of pools){
    const which=String(p.mintA)===mint?"A":String(p.mintB)===mint?"B":null;
    if(!which||seen.has(String(p.address)))continue;
    const id=String(p.address),balance=p["res"+which],other=String(p[which==="A"?"mintB":"mintA"]);
    if(!isAddress(id)||!isAddress(other)||other===mint||p.impaired||typeof balance!=="bigint"||balance<0n){skipped++;continue;}
    seen.add(id);
    if(balance)rows.push({id,balance,other,version:p.version===2?"V2":"V1",vault:String(p["vault"+which])});
  }
  rows.sort((a,b)=>a.balance>b.balance?-1:a.balance<b.balance?1:0);
  return {rows,skipped,sum:rows.reduce((n,r)=>n+r.balance,0n)};
}

function bar(head,balance,total,tail="") {
  return `<div class="mi-item"><div>${head}</div><b>${percent(balance,total)}</b>
    <progress max="10000" value="${balance*10000n/total}" aria-label="Share"></progress>${tail}</div>`;
}
function holdersHTML(data,pools,mint) {
  const {rows,sum,supply,decimals,slot}=data;
  const vaults=new Set(pools.map(p=>String(String(p.mintA)===mint?p.vaultA:String(p.mintB)===mint?p.vaultB:"")));
  return `<p><b>${percent(sum,supply)}</b> of supply across ${rows.length} sampled account${rows.length===1?"":"s"} · finalized slot ${slot}</p>
    <div class="mi-lines">${rows.map((r,i)=>bar(`<span>${i+1}. ${link(r.id,short(r.id))}${vaults.has(r.id)?" · Lean vault":""}</span>`,r.balance,supply,
    `<small>${units(r.balance,decimals)} units · Owner ${link(r.owner,short(r.owner))}</small>`)).join("")}</div>
    <p>The reader lists up to 20 large token accounts. We recheck their balances together. A person can have multiple accounts. Vaults, exchanges and programs can hold for others. This sample does not establish a holder count.</p>`;
}
function splitHTML(data,mint,selected) {
  if(!data.rows.length)return "<p>No real reserves to compare in the available Lean pools.</p>";
  const {sum,rows,skipped}=data;
  const top=rows.slice(0,5),rest=sum-top.reduce((n,p)=>n+p.balance,0n);
  return `<p><b>${percent(rows[0].balance,sum)}</b> of observed ${escapeText(label(mint))} reserves sit in the largest pool.</p>
    <div class="mi-lines">${top.map(r=>bar(`<a href="?t=${mint}&amp;market=${r.id}#token">${r.version} · ${escapeText(label(r.other))} · ${short(r.id)}${selected===r.id?" · Selected":""} ↗</a>`,r.balance,sum)).join("")}
    ${rest?bar("Other Lean pools",rest,sum):""}</div>
    <p>Share of this token’s real reserves across ${rows.length} loaded Lean pool${rows.length===1?"":"s"}. Excludes virtual reserves, other venues and impaired pools${skipped?" ("+skipped+" skipped)":""}. This measures concentration, not usable swap depth.</p>`;
}

export function setupInsights(anchor,connection) {
  const root=document.createElement("section");
  root.className="card mi-card";root.hidden=true;
  root.innerHTML=`<div class="mi-head"><h3>Distribution</h3><button type="button" hidden>Refresh</button></div>
    <div class="mi-columns">
      <details><summary>Large token accounts <b>View</b></summary><div class="mi-content" role="status"></div></details>
      <details><summary>Liquidity by pool <b></b></summary><div class="mi-content"></div></details>
    </div>`;
  anchor.after(root);
  const [holders,liquidity]=root.querySelectorAll("details"),button=root.querySelector("button");
  const content=e=>e.querySelector(".mi-content"),summary=e=>e.querySelector("b");
  let current=null,serial=0,pending=false,loaded=0;
  async function read(force=false) {
    if(!current||pending||!holders.open||!force&&Date.now()-loaded<90000)return;
    const {mint,reader}=current;
    if(mint===String(WSOL))return;
    const run=++serial;
    pending=button.disabled=true;
    summary(holders).textContent="Checking";
    content(holders).textContent="Reading large accounts and current supply…";
    let timer;
    try{
      const timeout=new Promise((_,reject)=>{timer=setTimeout(reject,15000);});
      const result=await Promise.race([readHolders(reader,mint),timeout]);
      if(run!==serial||reader!==connection())return;
      summary(holders).innerHTML=percent(result.sum,result.supply);
      content(holders).innerHTML=holdersHTML(result,current.pools,mint);
    }catch{
      if(run!==serial)return;
      summary(holders).textContent="Unavailable";
      content(holders).innerHTML=`<p>The current reader could not confirm the largest accounts. ${link(mint,"Inspect the mint")}</p>`;
    }finally{
      clearTimeout(timer);
      if(run===serial){loaded=Date.now();pending=button.disabled=false;}
    }
  }
  holders.ontoggle=()=>{button.hidden=!holders.open||current?.mint===String(WSOL);void read();};
  button.onclick=()=>void read(true);
  return (mint,pools,id)=>{
    if(!mint){serial++;current=null;root.hidden=true;return;}
    const reader=connection();
    if(current?.mint!==mint||current.reader!==reader){
      serial++;loaded=0;
      pending=button.disabled=false;
      summary(holders).textContent=mint===String(WSOL)?"Wrapped SOL":"View";
      content(holders).textContent=mint===String(WSOL)?"Wrapped SOL accounts do not represent the total supply of SOL.":"";
    }
    current={mint,pools,reader};root.hidden=false;
    button.hidden=!holders.open||mint===String(WSOL);
    const split=reserveSplit(pools,mint),html=splitHTML(split,mint,id);
    summary(liquidity).textContent=split.rows.length?split.rows.length+" pool"+(split.rows.length===1?"":"s"):"Unavailable";
    if(content(liquidity)._view!==html){content(liquidity).innerHTML=html;content(liquidity)._view=html;}
    void read();
  };
}
