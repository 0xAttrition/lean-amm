import {PublicKey, SYSVAR_CLOCK_PUBKEY as clock, VersionedTransaction} from "@solana/web3.js";
import {USDC, spl, releases, saleAuthority, ownToken, receiptMessage} from "./presaleWire.js";

const loader=new PublicKey("BPFLoaderUpgradeab1e11111111111111111111111");
const mainnet="5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d";
const check=ok=>{if(!ok)throw Error("This presale or receipt changed. Refresh the portfolio and review it again.");};
const pk=(d,i)=>new PublicKey(d.subarray(i,i+32));
const word=(d,i)=>d.readBigUInt64LE(i);
const now=a=>{
  check(a?.data.length===40&&String(a.owner)==="Sysvar1111111111111111111111111111111111111");
  const t=a.data.readBigInt64LE(32);
  check(Math.abs(Number(t)-Date.now()/1000)<180);
  return t;
};
const data=(a,program,size,magic)=>{
  check(a?.owner.equals(program)&&!a.executable&&a.data.length===size&&word(a.data,0)===magic);
  return a.data;
};
function contribution(account,program,owner){
  const d=data(account,program,80,0x3130545043524c4cn);
  check(pk(d,40).equals(owner)&&word(d,72)>0n);
  return {sale:pk(d,8),amount:word(d,72)};
}
export function presale(account,program,sale,time) {
  const release=releases.get(String(program));
  const d=data(account,program,744,0x3148434e55414c4cn);
  const [authority,bump]=saleAuthority(sale,program);
  const stored=BigInt(d.readUInt32LE(356))+(BigInt(d.readUInt32LE(372))<<32n);
  const usdc=d[9]===1;
  const quoteVault=usdc?ownToken(authority,USDC,spl):null;
  check(!usdc||release?.scheduled&&pk(d,80).equals(quoteVault));
  check(release&&release.venue===d[10]&&release.capped===!!stored&&bump===d[8]&&d[9]<=1&&
        [1,2,3].includes(d[11])&&d[13]===(usdc?6:9)&&d[12]<=18&&d[600]<=1);
  const start=word(d,184),end=word(d,192),deadline=word(d,200),soft=word(d,208),hard=word(d,216);
  const sold=word(d,224),raised=word(d,256),used=word(d,272);
  check(end>start&&deadline>=end&&hard>=soft&&soft>0n&&sold>0n);
  const capBps=release.creator ? d.readUInt16LE(14) : 0;
  if(capBps) check(capBps<=10000 && stored>0n && stored===soft*BigInt(capBps)/10000n);
  const limit=capBps ? (raised>soft?raised:soft)*BigInt(capBps)/10000n : stored;
  const customToken=release.creator && d[465]===1;
  if(release.creator) check(d[465]<=1 && d[464]<=2 && (d[464]!==2 || customToken));
  if(d[11]===2)check(raised>=soft&&used===(raised>hard?hard:raised));
  const phase=d[11]===2?"claim":d[11]===3?"cancelled":time<start?"upcoming":
    time<end&&!(d[600]&&raised>=hard)?"open":time<end&&release.scheduled?"filled":(time>=end&&raised<soft)||time>=deadline?"refund":"finalize";
  return {sale,program,authority,owner:pk(d,112),mint:pk(d,16),vault:pk(d,48),decimals:d[12],
    phase,limit,capBps,customToken,sold,raised,used,usdc,quoteVault};
}
export async function position(account,receipt,row,owner) {
  const {amount,sale}=contribution(account,row.program,owner);
  check(row.sale.equals(sale)&&amount<=row.raised);
  if(row.limit){
    const seed=String.fromCharCode(...sale.toBytes().map(x=>48+(x&63)));
    check(amount<=row.limit&&receipt.equals(await PublicKey.createWithSeed(owner,seed,row.program)));
  }
  const claim=row.phase==="claim";
  return {...row,receipt,amount,tokens:claim?amount*row.sold/row.raised:0n,
    back:claim?amount*(row.raised-row.used)/row.raised:
      ["cancelled","refund"].includes(row.phase)?amount:0n};
}

// Scan only the two account layouts for this wallet. Each result must match
// the discriminator, release, authority, exact wallet and funding record.
export async function readPresales(c,owner,signal) {
  check(await c.getGenesisHash()===mainnet);
  const rows=[],created=[],receipts=[];
  let incomplete=false;
  const scans=Array.from(releases.keys(),p=>new PublicKey(p)).flatMap(program=>[[80,40],[744,112]].map(([size,offset])=>async()=>{
    signal.throwIfAborted();
    try{
      const items=await c.getProgramAccounts(program,{commitment:"finalized",filters:[{dataSize:size},{memcmp:{offset,bytes:String(owner)}}]});
      for(const {pubkey,account} of items){
        try{
          if(size===80)receipts.push({program,pubkey,account,...contribution(account,program,owner)});
          else created.push({account,program,pubkey});
        }catch{incomplete=true;}
      }
    }catch{incomplete=true;}
  }));
  const worker=async()=>{while(scans.length)await scans.shift()();};
  await Promise.all([worker(),worker(),worker()]);
  signal.throwIfAborted();
  const time=now(await c.getAccountInfo(clock,"finalized"));
  for(let i=0;i<receipts.length;i+=80){
    signal.throwIfAborted();
    const batch=receipts.slice(i,i+80);
    try{
      const sales=await c.getMultipleAccountsInfo(batch.map(r=>r.sale),"finalized");
      for(const [j,r] of batch.entries())try{
        rows.push(await position(r.account,r.pubkey,presale(sales[j],r.program,r.sale,time),owner));
      }catch{incomplete=true;}
    }catch{incomplete=true;}
  }
  for(const x of created)try{
    const r=presale(x.account,x.program,x.pubkey,time);
    check(r.owner.equals(owner));
    rows.push(r);
  }catch{incomplete=true;}
  return {rows,incomplete};
}
const hash=async data=>Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256",data)),x=>x.toString(16).padStart(2,"0")).join("");
async function checkRelease(program,programData,executable,storage) {
  const pin=releases.get(String(program)),d=storage?.data;
  check(pin&&executable?.owner.equals(loader)&&executable.executable&&executable.data.length===36&&
    executable.data.readUInt32LE()===2&&pk(executable.data,4).equals(programData)&&
    storage?.owner.equals(loader)&&!storage.executable&&d.length>=45+pin.size&&d.readUInt32LE()===3&&d[12]===0&&
    !d.subarray(45+pin.size).some(Boolean)&&await hash(d.subarray(45,45+pin.size))===pin.hash);
}
export async function payment(c,owner,r,current) {
  check(current()&&r.receipt&&["claim","refund","cancelled"].includes(r.phase)&&await c.getGenesisHash()===mainnet);
  const {sale,receipt,program,mint,vault}=r;
  const [pd]=PublicKey.findProgramAddressSync([program.toBytes()],loader);
  const [p,d,s,a,ma,va,time]=await c.getMultipleAccountsInfo([program,pd,sale,receipt,mint,vault,clock],"finalized");
  await checkRelease(program,pd,p,d);
  const fresh=await position(a,receipt,presale(s,program,sale,now(time)),owner);
  check(current()&&fresh.mint.equals(mint)&&fresh.vault.equals(vault)&&fresh.phase===r.phase&&fresh.usdc===r.usdc&&fresh.amount===r.amount&&
    fresh.tokens===r.tokens&&fresh.back===r.back&&fresh.decimals===r.decimals);
  // Custom mints may require hook accounts and deduct a transfer tax.
  // Their full launch page checks both before asking the wallet to sign.
  if(fresh.customToken && fresh.phase==="claim") throw Error("Review token controls and claim from the Fair Launch page.");
  const kind=r.phase==="claim"?"claim":"refund",token=ma?.owner;
  let create=false;
  if(kind==="claim"){
    check(ma&&!ma.executable&&ma.data.length>=82&&ma.data[44]===r.decimals&&ma.data[45]===1&&
      va&&!va.executable&&va.owner.equals(token)&&va.data.length>=165&&pk(va.data,0).equals(mint)&&
      pk(va.data,32).equals(fresh.authority)&&word(va.data,64)>=fresh.tokens);
    const to=await c.getAccountInfo(ownToken(owner,mint,token),"finalized");
    create=to===null;
    if(!create)check(to.owner.equals(token)&&!to.executable&&to.data.length>=165&&pk(to.data,0).equals(mint)&&pk(to.data,32).equals(owner));
  }
  if(fresh.usdc){
    const [source,to]=await c.getMultipleAccountsInfo([fresh.quoteVault,ownToken(owner,USDC,spl)],"finalized");
    const valid=(a,wallet)=>a&&!a.executable&&a.owner.equals(spl)&&a.data.length===165&&
      a.data[108]===1&&pk(a.data,0).equals(USDC)&&pk(a.data,32).equals(wallet);
    check(valid(source,fresh.authority)&&word(source.data,64)>=fresh.back&&(to===null||valid(to,owner)));
  }
  const {blockhash}=await c.getLatestBlockhash("confirmed");
  const tx=new VersionedTransaction(receiptMessage({owner,sale,receipt,program,kind,token,mint,vault,create,usdc:fresh.usdc},blockhash));
  const {value}=await c.simulateTransaction(tx,{commitment:"confirmed",sigVerify:false,replaceRecentBlockhash:true});
  check(current()&&value?.err===null);
  const ensureCurrent=()=>check(current());
  return {tx,signers:[],beforeSign:ensureCurrent,ensureCurrent};
}
