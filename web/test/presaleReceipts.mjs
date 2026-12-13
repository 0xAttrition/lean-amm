import assert from "node:assert/strict";
import test from "node:test";
import {readFileSync} from "node:fs";
import {PublicKey,VersionedTransaction} from "@solana/web3.js";
import {USDC,releases,receiptPacket,receiptMessage,receiptScan,receiptSimulation,saleAuthority,ownToken} from "../src/presaleWire.js";
import {payment,presale,position,readPresales} from "../src/presaleReceipts.js";
import {proofTotals} from "../src/portfolioExtras.js";
import {TOKEN,TOKEN_2022} from "../src/amm.js";

const key=n=>new PublicKey(Buffer.alloc(32,n));
const owner=key(3),sale=key(4),mint=key(5),vault=key(6),receipt=key(7);
const blockhash=String(key(15)), genesis="5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d";
const now=BigInt(Math.floor(Date.now()/1000));
const account=(owner,data,executable=false)=>({owner,data,executable});
const clock=account(new PublicKey("Sysvar1111111111111111111111111111111111111"),Buffer.alloc(40));
clock.data.writeBigInt64LE(now,32);
async function fixture(address,state=2) {
  const program=new PublicKey(address),pin=releases.get(address);
  const [auth,bump]=saleAuthority(sale,program);
  const launch=Buffer.alloc(744),rc=Buffer.alloc(80);
  launch.write("LLAUNCH1");launch.set([bump,0,pin.venue,state,6,9],8);
  launch.set(mint.toBytes(),16);launch.set(vault.toBytes(),48);launch.set(owner.toBytes(),112);
  for (const [i,w] of [[184,now-100n],[192,now-20n],[200,now+300n],[208,10n],[216,40n],
    [224,800n],[256,state===2?50n:8n],[272,state===2?40n:0n]]) launch.writeBigUInt64LE(w,i);
  rc.write("LLRCPT01");rc.set(sale.toBytes(),8);rc.set(owner.toBytes(),40);rc.writeBigUInt64LE(5n,72);
  let id=receipt;
  if(pin.capped){
    launch.writeUInt32LE(20,356);
    const seed=String.fromCharCode(...sale.toBytes().map(x=>48+(x&63)));
    id=await PublicKey.createWithSeed(owner,seed,program);
  }
  return {program,auth,id,la:account(program,launch),rc:account(program,rc)};
}

test("only fixed mainnet programs and wallet account filters",()=>{
  assert.equal(releases.size,16);
  assert.equal([...releases.values()].filter(r=>r.venue===4&&r.scheduled).length,4);
  assert.equal([...releases.values()].filter(r=>r.creator).length,2);
  for(const address of releases.keys()){
    const params=[address,{encoding:"base64",commitment:"finalized",filters:[{dataSize:80},{memcmp:{offset:40,bytes:String(owner),encoding:"base58"}}]}];
    assert(receiptScan(params));assert(!receiptScan([String(key(2)),params[1]]));
    assert(!receiptScan([address,{...params[1],filters:[]}]));
    assert(!receiptScan([address,{...params[1],commitment:"processed"}]));
    params[1].filters[1].memcmp.offset=112;assert(!receiptScan(params));
    params[1].filters[0].dataSize=744;assert(receiptScan(params));
  }
});
test("claim, refund and optional ATA only, preserving fee payer and recipient",()=>{
  for(const address of releases.keys())for(const token of [TOKEN,TOKEN_2022])for(const kind of ["claim","refund"])for(const create of [false,true]){
    const program=new PublicKey(address);
    const m=receiptMessage({program,owner,mint,vault,receipt,sale,token,kind,create},blockhash);
    const encode=()=>Buffer.from(new VersionedTransaction(m).serialize()).toString("base64");
    const packet=encode();
    assert(receiptPacket(packet));
    const cfg={commitment:"confirmed",encoding:"base64",sigVerify:false,replaceRecentBlockhash:true};
    assert(receiptSimulation([packet,cfg]));
    assert(!receiptSimulation([packet,{...cfg,accounts:{}}]));
    assert(!receiptPacket(packet+"x"));
    const tail=m.compiledInstructions.at(-1);
    assert.equal(tail.data[0],kind==="claim"?5:7);
    const prev=tail.accountKeyIndexes[2];
    tail.accountKeyIndexes[2]=tail.accountKeyIndexes[1];
    assert(!receiptPacket(encode()));
    tail.accountKeyIndexes[2]=prev;
    if(kind==="claim"){
      assert(m.staticAccountKeys[tail.accountKeyIndexes[3]].equals(ownToken(owner,mint,token)));
      const idx=tail.accountKeyIndexes[3];
      const prior=m.staticAccountKeys[idx];
      m.staticAccountKeys[idx]=key(32);assert(!receiptPacket(encode()));m.staticAccountKeys[idx]=prior;
    }
    tail.data[0]=2;assert(!receiptPacket(encode()));
  }
});
test("claim and refund amounts use integer floors and a wallet-bound receipt",async()=>{
  for(const address of releases.keys())for(const state of [1,2,3]){
    const {la,rc,id,program}=await fixture(address,state);
    const launch=presale(la,program,sale,now);
    const p=await position(rc,id,launch,owner);
    assert.equal(p.phase,["","refund","claim","cancelled"][state]);
    assert.equal(p.back,state===2?1n:5n);assert.equal(p.tokens,state===2?80n:0n);
    await assert.rejects(position(rc,id,launch,key(40)));
    if(launch.limit)await assert.rejects(position(rc,key(41),launch,owner));
    la.data[9]=1;assert.throws(()=>presale(la,program,sale,now));
  }
});
test("creator receipts use the current wallet allowance and identify custom mints",async()=>{
  const address=[...releases].find(([,r])=>r.creator&&r.capped)[0];
  const {la,rc,id,program}=await fixture(address);
  la.data.writeUInt16LE(2000,14);
  la.data.writeUInt32LE(2,356);
  la.data[464]=2;
  la.data[465]=1;
  const read=()=>presale(la,program,sale,now);
  const row=await position(rc,id,read(),owner);
  assert.equal(row.limit,10n);
  assert.equal(row.capBps,2000);
  assert(row.customToken);
  la.data[465]=0;
  assert.throws(read);
  la.data[465]=1;
  la.data.writeUInt32LE(1,356);
  assert.throws(read);
});

test("a wallet read preserves partial results without mixing sales and receipts",async()=>{
  const address=Array.from(releases.keys())[3], {la,rc,id,program}=await fixture(address);
  const c={getGenesisHash:()=>genesis,getAccountInfo:()=>clock,getMultipleAccountsInfo:()=>[la],
    getProgramAccounts:p=>{if(!p.equals(program))throw Error();return [{pubkey:id,account:rc}]}};
  const {rows,incomplete}=await readPresales(c,owner,new AbortController().signal);
  assert(incomplete);assert.equal(rows.length,1);assert.equal(rows[0].tokens,80n);
  await assert.rejects(readPresales({...c,getGenesisHash:()=>"wrong"},owner,new AbortController().signal));
});
test("only a frozen, byte-identical release can simulate a receipt, with no signing", {skip:!process.env.LEAN_LAUNCH_BUILDS},async()=>{
  for(const [address,pin] of releases)for(const state of [1,2])for(const usdc of pin.scheduled?[false,true]:[false]){
    const {program,la,rc,id,auth}=await fixture(address,state);
    const filename="lean_launch_"+(pin.creator?"creator":["","amm","cpmm","damm","amm_v2"][pin.venue])+(pin.scheduled&&pin.venue!==4?"_scheduled":"")+(pin.capped?"_capped":"")+".so";
    const image=readFileSync(process.env.LEAN_LAUNCH_BUILDS+"/"+filename);
    const loader=new PublicKey("BPFLoaderUpgradeab1e11111111111111111111111");
    const p=account(loader,Buffer.alloc(36),true),d=account(loader,Buffer.alloc(45+2*pin.size));
    p.data.writeUInt32LE(2);p.data.set(PublicKey.findProgramAddressSync([program.toBytes()],loader)[0].toBytes(),4);
    d.data.writeUInt32LE(3);d.data.set(image,45);
    const ma=account(TOKEN,Buffer.alloc(82)),va=account(TOKEN,Buffer.alloc(165));
    ma.data.set([6,1],44);va.data.set(mint.toBytes());va.data.set(auth.toBytes(),32);va.data.writeBigUInt64LE(800n,64);
    const qa=account(TOKEN,Buffer.alloc(165));
    if(usdc){
      la.data[9]=1;la.data[13]=6;la.data.set(ownToken(auth,USDC,TOKEN).toBytes(),80);
      qa.data.set(USDC.toBytes(),0);qa.data.set(auth.toBytes(),32);qa.data[108]=1;
      qa.data.writeBigUInt64LE(50n,64);
    }
    let simulations=0;
    const c={getGenesisHash:()=>genesis,getMultipleAccountsInfo:keys=>keys.length===2?[qa,null]:[p,d,la,rc,ma,va,clock],
      getAccountInfo:()=>null,getLatestBlockhash:()=>({blockhash}),simulateTransaction(tx,cfg){
        simulations++;assert(receiptSimulation([Buffer.from(tx.serialize()).toString("base64"),{...cfg,encoding:"base64"}]));
        return {value:{err:null}};
      }};
    const r=await position(rc,id,presale(la,program,sale,now),owner);
    let active=true;
    const prepare=()=>payment(c,owner,r,()=>active);
    const tx=await prepare();
    if(usdc){
      assert.equal(tx.tx.message.compiledInstructions.at(-1).data[0],state===1?8:6);
      qa.data[108]=2;await assert.rejects(prepare());qa.data[108]=1;
      const destination=ownToken(owner,USDC,TOKEN);
      const keys=tx.tx.message.staticAccountKeys;
      const i=keys.findIndex(p=>p.equals(destination));
      assert(i>=0);keys[i]=key(77);
      assert(!receiptPacket(Buffer.from(tx.tx.serialize()).toString("base64")));
    }
    active=false;assert.throws(()=>tx.beforeSign());await assert.rejects(prepare());active=true;
    for(const [buf,offset] of [[rc.data,72],[d.data,12],[d.data,53],[d.data,d.data.length-1],[p.data,4]]){
      buf[offset]^=1;await assert.rejects(prepare());buf[offset]^=1;
    }
    assert.equal(simulations,1);
  }
});
test("only indexed net payments count once",()=>{
  const data={market:"AE7m5Xh5aSFEBLsxV2Jukm87yswsC7QnNAt8iSvLkJEj",cluster:"mainnet-beta",partial:false,
    items:[{prover:String(owner),kind:"vault",id:String(sale),index:0,status:"paid",
      payout:{signature:"B".repeat(86),to:String(owner),lamports:"950000000"}},
      {prover:String(owner),kind:"free",id:"0".repeat(64),status:"accepted"},
      {prover:String(owner),kind:"vault",id:String(sale),index:1,status:"accepted"}]};
  data.items.push(data.items[0]);
  const x=proofTotals(data,String(owner));assert.equal(x.sum,950000000n);assert.equal(x.rows.length,3);
  assert.equal(proofTotals(data,String(receipt)).sum,0n);
  assert.throws(()=>proofTotals({...data,cluster:"devnet"},String(owner)));
});

test("only scheduled sales wait at full capacity, with exact currency validation",async()=>{
  for(const [address,pin] of releases){
    const {program,la,auth}=await fixture(address,1);
    la.data.writeBigUInt64LE(now+1n,192);
    la.data.writeBigUInt64LE(40n,256);
    la.data[600]=1;
    const view=()=>presale(la,program,sale,now);
    assert.equal(view().phase,pin.scheduled?"filled":"finalize");
    la.data[9]=1;la.data[13]=6;
    assert.throws(view);
    la.data.set(ownToken(auth,USDC,TOKEN).toBytes(),80);
    if(!pin.scheduled)assert.throws(view);
    else {
      assert(view().usdc);
      assert.equal(presale(la,program,sale,now+1n).phase,"finalize");
    }
  }
});
