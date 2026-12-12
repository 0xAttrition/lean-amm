// Unsigned v2 swap instructions assembled from local fixture pools.
import assert from "node:assert/strict";
import { Buffer } from "buffer";
import { ComputeBudgetProgram, PublicKey, Transaction, TransactionInstruction, SystemProgram } from "@solana/web3.js";
import { address, owner } from "./accounts.mjs";
import { TOKEN, WSOL, ATA, authority, createAtaIx, ataOf } from "../src/amm.js";
import { viaPoolsV2, buildPoolsV2 } from "../src/routes.js";
import { V2_PROGRAM } from "../src/v2deployment.js";
import { quoteSwap, swapTx } from "../src/v2client.js";
const program = new PublicKey(V2_PROGRAM);
const from = address(11), via = address(12), to = address(13);
const key = k => k.toBase58();

function pool(index, mintA, mintB) {
  const id = address(index), [auth,bump] = authority(program,id);
  const make = (mint,i) => ({mint,program:TOKEN,authorities:{},reserve:10000000000n,virtual:0n,
    owed:0n,protocol:0n,vault:address(index+i),decimals:6});
  const a = make(mintA,1), b = make(mintB,2);
  return {
    version:2,program,address:id,auth,bump,a,b,mintA,mintB,vaultA:a.vault,vaultB:b.vault,
    progA:TOKEN,progB:TOKEN,resA:a.reserve,resB:b.reserve,virtA:a.virtual,virtB:b.virtual,
    decA:6,decB:6,infoA:a,infoB:b,clock:{slot:5n,unixTime:1234n},active:true,
    liquidity:1000000000n,compound:0,mode:0,activation:0n,cliff:3000000n,
  };
}

let pools = [pool(21,via,from),pool(31,via,to)];
function direct(x,y,n) {
  const list = [];
  for (const p of pools) {
    const aToB = key(p.mintA) === x;
    if (key(aToB?p.mintB:p.mintA) !== y || key(aToB?p.mintA:p.mintB) !== x) continue;
    const q=n?quoteSwap(p,aToB,n):null;
    if (n && !q) continue;
    list.push({kind:"v2",p,aToB,q,out:q?.received || 0n,progIn:TOKEN,progOut:TOKEN,decIn:6,decOut:6});
  }
  return list;
}
const amount = 50000000n, slip = 50;
const routes = n=>viaPoolsV2(key(from),key(to),n,slip,pools,direct);
assert.equal(routes(null).length,1);
const [best] = routes(amount);
assert.equal(best.kind,"hopV2");
assert.equal(best.via,key(via));
assert.equal(best.mid,best.midOut-best.midOut*25n/10000n);
assert.equal(best.midOut,quoteSwap(pools[0],false,amount).received);
assert.equal(best.out,quoteSwap(pools[1],true,best.mid).received);
const full = quoteSwap(pools[1],true,best.midOut).received;
assert.equal(best.min,full-full*50n/10000n);
assert(best.min <= best.out && best.out <= full);
assert(best.impact > best.firstImpact && best.impact > best.lastImpact);
const q = {best,amount,min:best.min};
const swap = async (_,user,r,priority)=>swapTx(program,r.best.p,user,r.best.aToB,r.amount,r.min,priority);
const build = (quote,fn=swap)=>buildPoolsV2(null,owner,quote,20000,fn);
const built = await build(q);
assert(built.size<=1232 && !built.signers.length);
const legs = built.tx.instructions.filter(ix=>ix.programId.equals(program));
assert.equal(legs.length,2);
assert.equal(legs[0].data.readBigUInt64LE(2),amount);
assert.equal(legs[0].data.readBigUInt64LE(10),best.mid);
assert.equal(legs[1].data.readBigUInt64LE(2),best.mid);
assert.equal(legs[1].data.readBigUInt64LE(10),best.min);
assert(legs[0].keys[8].pubkey.equals(legs[1].keys[7].pubkey));
await assert.rejects(build({...q,min:q.min-1n}));
await assert.rejects(build(q,async (...args)=>{
  const r=await swap(...args);
  r.tx.instructions.at(-1).data.writeBigUInt64LE(1n,10);
  return r;
}));
await assert.rejects(build(q,async (...args)=>{
  const r=await swap(...args);
  if(args[2].best===best.first) r.tx.instructions.at(-1).keys[8].pubkey=address(70);
  return r;
}));
for (const change of [{hooks:true},{impaired:true},{blocked:"reason"},{active:false},{liquidity:0n}]) {
  pools[0]={...pool(21,via,from),...change};
  assert.equal(routes(amount).length,0);
}

// Reuse one temporary WSOL account between two legs. Model the v2 client
// instruction shapes with public addresses only. No generated signers.
pools = [pool(21,WSOL,from),pool(31,WSOL,to)];
const [native] = routes(amount);
const pubA = address(75), pubB = address(76);
const fixture = async (_,user,r) => {
  const first=r.best===native.first, p=r.best.p, temp=first?pubA:pubB;
  const tx = new Transaction();
  const meta=(pubkey,isSigner=false)=>({pubkey,isSigner,isWritable:true});
  const token=(op,keys)=>new TransactionInstruction({programId:TOKEN,data:Buffer.from([op]),keys});
  tx.add(ComputeBudgetProgram.setComputeUnitLimit({units:300000}),
    SystemProgram.createAccount({fromPubkey:user,newAccountPubkey:temp,space:165,programId:TOKEN,lamports:2039280}),
    token(18,[meta(temp)]));
  if (!first) tx.add(SystemProgram.transfer({fromPubkey:user,toPubkey:temp,lamports:r.amount}),
    token(17,[meta(temp)]),createAtaIx(user,user,to,TOKEN));
  const data=Buffer.alloc(20);
  data[0]=3; data[1]=first ? 1 : 0;
  data.writeBigUInt64LE(r.amount,2); data.writeBigUInt64LE(r.min,10);
  const keys=[user,p.address,p.auth,first?from:WSOL,first?WSOL:to,p.vaultA,p.vaultB,
    first?ataOf(user,from,TOKEN):temp,first?temp:ataOf(user,to,TOKEN),TOKEN,TOKEN].map(k=>meta(k,k.equals(user)));
  tx.add(new TransactionInstruction({programId:program,data,keys}),token(9,[meta(temp),meta(user),meta(user,true)]));
  return {tx,signers:[{publicKey:temp}]};
};
const joined = await build({best:native,amount,min:native.min},fixture);
assert.equal(joined.signers.length,1);
assert(joined.signers[0].publicKey.equals(pubA));
assert(!joined.tx.instructions.flatMap(ix=>ix.keys).some(k=>k.pubkey.equals(pubB)));
assert.equal(joined.tx.instructions.filter(ix=>ix.programId.equals(SystemProgram.programId)).length,1);
assert(joined.tx.instructions.at(-2).keys[7].pubkey.equals(pubA));
assert.equal(joined.tx.instructions.at(-1).data[0],9);
// Use the actual v2 builder for every ordering. The live launch path
// has SOL on side B of both pools. No packet is signed or submitted.
for(const firstSolA of [true,false])for(const secondSolA of [true,false]){
  pools=[pool(21,...(firstSolA?[WSOL,from]:[from,WSOL])),pool(31,...(secondSolA?[WSOL,to]:[to,WSOL]))];
  for(const p of pools)p.nativeRent=754475;
  const [r]=routes(amount);
  const quote={best:r,amount,min:r.min};
  const packet=await build(quote);
  const swaps=packet.tx.instructions.filter(ix=>ix.programId.equals(program));
  assert.equal(swaps.length,2);
  assert.equal(packet.signers.length,1);
  assert(packet.size<=1232);
  assert(swaps[0].keys[8].pubkey.equals(swaps[1].keys[7].pubkey));
  assert(swaps[1].keys[8].pubkey.equals(ataOf(owner,to,TOKEN)));
  assert.equal(packet.tx.instructions.filter(ix=>ix.programId.equals(ATA)).length,1);
  assert.equal(packet.tx.instructions.filter(ix=>ix.programId.equals(SystemProgram.programId)).length,1);
  await assert.rejects(build(quote,async (...args)=>{
    const built=await swap(...args);
    const create=built.tx.instructions.find(ix=>ix.programId.equals(ATA));
    if(create)create.keys[2].pubkey=address(93);
    return built;
  }));
}
console.log("Atomic v2 routing, total slippage, both exact inputs and native intermediate handling passed.");
