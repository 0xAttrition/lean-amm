// Run with node --test test/performance.mjs. The activity API supplies newest
// trades first, in token atoms. All accounts and amounts below are synthetic.
import assert from "node:assert/strict";
import test from "node:test";
import { PublicKey } from "@solana/web3.js";
import { WSOL } from "../src/amm.js";
import { tradingResults } from "../src/performance.js";

const key=n=>new PublicKey(Buffer.alloc(32,n));
const now=1_730_000_000, owner=String(key(2)), base=String(key(3)), quote=String(WSOL);
function market(inverted=false,n=10) {
  return {version:2,address:key(n),auth:key(n+1),vaultA:key(n+2),vaultB:key(n+3),
    mintA:inverted?WSOL:key(3),mintB:inverted?key(3):WSOL,decA:inverted?9:6,decB:inverted?6:9,
    resA:10_000_000n,resB:10_000_000n,virtA:0n,virtB:0n,liquidity:1_000_000n};
}
const pool=market(),id=String(pool.address);
function swap(n,side,size,value,p=pool) {
  const buy=side==="buy", bToA=buy===(String(p.mintA)===base);
  return {sig:"A".repeat(84)+n,user:owner,t:now-100+n,pool:String(p.address),auth:String(p.auth),
    side:bToA?"buy":"sell",in:String(buy?value:size),out:String(buy?size:value),
    mi:buy?quote:base,mo:buy?base:quote,vi:String(bToA?p.vaultB:p.vaultA),vo:String(bToA?p.vaultA:p.vaultB),
    decIn:buy?9:6,decOut:buy?6:9};
}
const buy=swap(1,"buy",3n,12n);
function run(trades=[buy],qty=3n,{feed={},pools=[pool],balance={},issues=[],sell}={}) {
  const balances=new Map(qty===null ? [] : [[base,{amount:qty,decimals:6,frozen:0n,...balance}]]);
  return tradingResults({now,owner,pools,held:{balances,issues},sell,
    feed:{from:0,through:now,gaps:0,opened:[],trades:[...trades].reverse(),...feed}});
}
function unknown(entry) {
  assert.equal(entry.missing,true);
  for(const field of ["cost","qty","realized","unrealized"]) assert.equal(entry[field],null,field);
}

for(const inverted of [false,true]) test("average cost in atoms with "+(inverted?"inverted":"ordinary")+" pool orientation",()=>{
  const p=market(inverted);
  // Both purchases exceed Number.MAX_SAFE_INTEGER. Rounding the per-unit
  // basis before multiplying by the sold quantity is off by two atoms.
  const first=swap(1,"buy",3n,9_007_199_254_740_993n,p);
  const second=swap(2,"buy",4n,9_007_199_254_741_002n,p);
  const exit=swap(3,"sell",3n,7_720_456_504_063_717n,p);
  const trades=[first,second,exit],cost=10_293_942_005_418_283n;
  const quotes=[];
  const sell=(pool,aToB,size)=>{quotes.push([pool,aToB,size]);return {received:cost-2n};};
  const ledger=run(trades,4n,{pools:[p],sell});
  assert.deepEqual(quotes,[[p,!inverted,4n]]);
  assert.equal(ledger.partial,false);
  assert.deepEqual(ledger.results,[{base,quote,id,bd:6,qd:9,count:3,qty:4n,cost,realized:5n,unrealized:-2n,missing:false}]);
  assert.deepEqual(ledger.recent.map(t=>[t.sig,t.side,t.size,t.value]),[
    [exit.sig,"sell",3n,7_720_456_504_063_717n],[second.sig,"buy",4n,9_007_199_254_741_002n],
    [first.sig,"buy",3n,9_007_199_254_740_993n]]);
  // A complete disposal consumes all rounding residue without a sell quote.
  const closed=run([...trades,swap(4,"sell",4n,cost-9n,p)],null,{pools:[p],sell});
  assert.deepEqual(closed.results,[{...ledger.results[0],count:4,qty:0n,cost:0n,realized:-4n,unrealized:null}]);
  assert.equal(quotes.length,1);
});

test("other wallets never affect inventory or recent trades",()=>{
  const foreign={...swap(2,"sell",3n,60n),user:String(key(27))};
  assert.deepEqual(run([foreign],null).results,[]);
  assert.deepEqual(run([buy,foreign]),run([buy]));
});

test("stale, future, unresolved and clipped history cannot imply complete basis",()=>{
  const old={...buy,t:now-400};
  for(const feed of [{through:now-301},{through:now+31},{from:now-500},{from:now-500,gaps:1},
    {from:now-500,opened:[{pool:id,time:now-501}]},
    {from:now-500,opened:[{pool:id,time:old.t+1}]},
    {from:now-500,opened:[{pool:String(key(9)),time:old.t-1}]}]) {
    const ledger=run([old],3n,{feed});
    assert.equal(ledger.partial,true);
    assert.equal(ledger.recent.length,1);
    unknown(ledger.results[0]);
  }
  assert.equal(run([old],3n,{feed:{through:now-300}}).results[0].cost,12n);
  // /v2/activity advances "from" past clipped rows and the last gap.
  // A pool opened inside that contiguous tail has complete local coverage.
  for(const gaps of [0,2]) {
    const ledger=run([old],3n,{feed:{from:now-500,gaps,opened:[{pool:id,time:now-500}]}});
    assert.equal(ledger.partial,true);
    assert.equal(ledger.results[0].cost,12n);
  }
});

test("malformed coverage fails closed",()=>{
  for(const feed of [{through:1.1},{gaps:-1},{from:-1},{from:now+1},{trades:null},{opened:null}])
    assert.equal(run([buy],3n,{feed}),null);
});

test("mismatched holdings, missing balances, unmatched sales and shared-base pools suppress estimates",()=>{
  const calls=[],sell=()=>{calls.push(true);return {received:500n};};
  for(const [amount,options] of [[2n,{}],[null,{}],[3n,{balance:{decimals:8}}],[3n,{issues:["SPL balances"]}]])
    unknown(run([buy],amount,{...options,sell}).results[0]);
  unknown(run([buy,swap(2,"sell",4n,17n)],3n,{sell}).results[0]);
  const other=market(true,20);
  const ledger=run([buy,swap(2,"buy",3n,18n,other)],3n,{pools:[pool,other],sell});
  assert.equal(ledger.results.length,2);
  ledger.results.forEach(unknown);
  assert.equal(calls.length,0);
});

test("forged metadata, duplicates and invalid atom counts never add cost or proceeds",()=>{
  const bad=String(key(28)), valid=swap(2,"buy",1n,5n);
  for(const override of [{mi:bad},{mo:bad},{vi:bad},{vo:bad},{auth:bad},{pool:bad},{decIn:6},
    {decOut:9},{side:"unknown"},{in:"0"},{out:"01"},{in:"18446744073709551616"},{sig:"broken"},{t:now+1}]) {
    const ledger=run([buy,{...valid,...override}]);
    assert.equal(ledger.partial,true);
    assert.deepEqual(ledger.recent.map(t=>t.sig),[buy.sig]);
    unknown(ledger.results[0]);
  }
  const duplicate=run([buy,{...buy}]);
  assert.equal(duplicate.partial,true);
  assert.equal(duplicate.recent.length,1);
  unknown(duplicate.results[0]);
  assert.equal(run([buy],3n,{pools:[{...pool,version:1}]}).results.length,0);
});

test("missing sell quote or frozen inventory leaves open P&L unknown while preserving basis",()=>{
  const trades=[buy,swap(2,"sell",1n,7n)];
  for(const sell of [undefined,()=>null,()=>({received:0n}),()=>({received:99}),()=>{throw Error("quote unavailable");}]) {
    const [entry]=run(trades,2n,{sell}).results;
    assert.deepEqual([entry.qty,entry.cost,entry.realized,entry.unrealized,entry.missing],[2n,8n,3n,null,false]);
  }
  const frozen=run(trades,2n,{balance:{frozen:1n},sell:()=>({received:99n})});
  assert.equal(frozen.results[0].unrealized,null);
  assert.equal(frozen.results[0].cost,8n);
});
