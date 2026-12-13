// Local JSON-RPC fixtures only. No network, signer or serialized transaction.
import assert from "node:assert/strict";
import {POPULAR, SOL, dailyChange} from "../src/dayPrices.js";
import handler, { activity } from "../api/market.js";
import { V2_PROGRAM, V2_BUILD_SHA256 } from "../src/v2deployment.js";
import { TOKEN, TOKEN_2022 } from "../src/amm.js";

function encode(bytes) {
  const chars = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
  let n = 0n, zeros = 0, out = "";
  for (const b of bytes) {
    if (b === 0 && !n) zeros++;
    n = n*256n + BigInt(b);
  }
  while (n) { out = chars[Number(n%58n)] + out; n /= 58n; }
  return "1".repeat(zeros) + out;
}
const keys = Array.from({ length:9 }, (_,i) => encode(Buffer.alloc(32,i+1)));
const row = { signature:encode(Buffer.alloc(64,5)), slot:480486435, blockTime:1797057100, err:null };
function fixture(entry, token = String(TOKEN)) {
  const swap = Buffer.alloc(20);
  swap[0] = 3;
  swap.writeBigUInt64LE(100n,2);
  swap.writeBigUInt64LE(190n,10);
  const transfer = (accounts, amount, dec) => {
    const data = Buffer.alloc(10);
    data[0] = 12; data.writeBigUInt64LE(BigInt(amount),1); data[9] = dec;
    return { accounts, data:encode(data), stackHeight:2, programIdIndex:9 };
  };
  const info = (accountIndex, amount) => ({ accountIndex, mint:keys[3], programId:token,
    uiTokenAmount:{ amount:String(amount), decimals:6 } });
  return {
    slot:entry.slot, blockTime:entry.blockTime,
    transaction:{ signatures:[entry.signature], message:{
      accountKeys:[...keys, token, V2_PROGRAM],
      instructions:[{ programIdIndex:10, accounts:[0,1,2,3,4,5,6,7,8,9,9], data:encode(swap) }],
    } },
    meta:{ err:null, innerInstructions:[{ index:0, instructions:[
      transfer([7,3,5,0],100,6), transfer([6,4,8,2],200,9),
    ] }], preTokenBalances:[info(7,100),info(5,0)], postTokenBalances:[info(7,0),info(5,97)] },
  };
}
const sample = fixture(row);
const [trade] = activity(sample,row).trades;
assert.equal(trade.in,"100");
assert.equal(trade.out,"200");
assert.equal(trade.decIn,6);
assert.equal(trade.decOut,9);
assert.equal(trade.side,"sell");
assert.equal(trade.pool, keys[1]);
assert.equal(trade.sig,row.signature);
const loaded = fixture(row);
loaded.meta.loadedAddresses = { writable:[], readonly:[loaded.transaction.message.accountKeys.pop()] };
assert.deepEqual(activity(loaded,row).trades,[trade]);
for (const alter of [
  x => { x.meta.err = {}; },
  x => { x.slot++; },
  x => { x.meta.innerInstructions[0].instructions.reverse(); },
  x => { x.meta.innerInstructions[0].instructions[0].stackHeight = 3; },
  x => { x.meta.innerInstructions[0].instructions[1].accounts[2] = 1; },
  x => { x.meta.innerInstructions[0].instructions.pop(); },
  x => { x.transaction.message.instructions[0].accounts[1] = 0; },
  x => { x.transaction.message.instructions[0].data = "#"; },
  x => { x.transaction.signatures[0] = "different"; },
]) {
  const bad = fixture(row);
  alter(bad);
  assert.throws(() => activity(bad,row));
}
const extended = fixture(row,String(TOKEN_2022));
assert.throws(() => activity(extended,row), "no assumed Token-2022 output without settlement evidence");
for (const [list,src,dst] of [[extended.meta.preTokenBalances,200,0],[extended.meta.postTokenBalances,0,195]]) {
  for (const [accountIndex,n] of [[6,src],[8,dst]]) list.push({ accountIndex, mint:keys[4],
    programId:String(TOKEN_2022), uiTokenAmount:{ amount:String(n), decimals:9 } });
}
assert.equal(activity(extended,row).trades[0].out,"195");
extended.transaction.message.instructions.push({ programIdIndex:9, accounts:[8], data:"1" });
assert.throws(() => activity(extended,row), "do not attribute unrelated balance movement");

async function request(query, method="GET") {
  const headers = {};
  let answer;
  const res = { setHeader(k,v){ headers[k] = v; }, status(code){ this.code = code; return this; },
    json(body){ answer = { body, status:this.code, headers }; } };
  await handler({ method, query },res);
  return answer;
}

const originalFetch = globalThis.fetch, originalTime = Date.now;
const calls = [], rows = Array.from({length:12}, (_,i) => ({
  ...row, signature:encode(Buffer.alloc(64,10+i)), slot:row.slot-i, blockTime:row.blockTime-i,
}));
rows.push({ ...row, slot:480486410, blockTime:row.blockTime-12 });
let now = originalTime(), reject = false, index, requests=0;
Date.now = () => now;
globalThis.fetch = async (url, init) => {
  if (url === "https://lean-amm-api-production.up.railway.app/v2/activity") {
    requests++;
    assert.equal(init.method,"GET");
    assert.equal(init.redirect,"error");
    return index ? Response.json(index) : new Response("",{status:503});
  }
  assert.equal(url,"https://api.mainnet-beta.solana.com");
  const {method,params} = JSON.parse(init.body);
  calls.push(method);
  if (reject) return new Response("unavailable",{status:429,headers:{"retry-after":"60"}});
  if (method === "getSignaturesForAddress") {
    assert.equal(params[0],V2_PROGRAM);
    assert.equal(params[1].commitment,"finalized");
    return Response.json({id:1,result:rows});
  }
  assert.equal(method,"getTransaction");
  const target = rows.find(x => x.signature === params[0]);
  assert.equal(params[1].commitment,"finalized");
  return Response.json({id:1,result:fixture(target)});
};
try {
  for (const query of [{}, {feed:"other"}, {feed:["v2"]}, {feed:"v2", address:keys[2]}])
    assert.equal((await request(query)).status,400);
  assert.equal((await request({feed:"v2"},"POST")).status,405);
  assert.equal(calls.length,0);
  const [a,b] = await Promise.all([request({feed:"v2"}),request({feed:"v2"})]);
  assert.equal(a.status,200);
  assert.deepEqual(a.body,b.body);
  assert.match(a.headers["Cache-Control"],/s-maxage=/);
  assert.equal(a.headers["Access-Control-Allow-Origin"],undefined);
  assert.equal(calls.length,9,"one shared read of at most eight transactions");
  assert.equal(a.body.trades.length,8);
  assert.equal(a.body.gaps,4);
  assert.ok(a.body.from > 0);
  now += 22000;
  const warm = await request({feed:"v2"});
  assert.equal(calls.length,14,"reuses decoded finalized rows");
  assert.equal(warm.body.gaps,0);
  assert.equal(warm.body.from,0);
  assert.equal(warm.body.trades.length,12);
  assert.equal(warm.body.trades[0].sig, rows[0].signature);
  now += 22000;
  reject = true;
  assert.equal((await request({feed:"v2"})).status,503);
  now += 22000;
  assert.equal((await request({feed:"v2"})).status,503);
  assert.equal(calls.length,15,"honor retry-after");
  assert.equal(requests,4);
  now+=65000;
  index={version:2,program:V2_PROGRAM,sha256:V2_BUILD_SHA256,deployedSlot:480486410,verifiedSlot:481002234,
    through:Math.floor(now/1000),updated:now,from:0,gaps:0,opened:[],trades:[]};
  assert.equal((await request({feed:"v2"})).body.source,"index");
  assert.equal(calls.length,15);
  for (const invalid of [{program:"bad"},{sha256:"0".repeat(64)},{gaps:1},{updated:1},{trades:[{}]}]) {
    const saved=index;
    now+=24000;
    index={...saved,...invalid};
    assert.equal((await request({feed:"v2"})).status,503);
    index=saved;
  }
  // No wallet-specific query. Only validated rows in the fixed mint set
  // may be served and a cold cache miss must coalesce concurrent reads.
  let dailyReads=0;
  const rowPrice={blockId:50000,decimals:9,priceChange24h:2.7,usdPrice:150};
  const daily={
    [SOL]:rowPrice, [POPULAR[1]]:{...rowPrice,priceChange24h:0,decimals:6},
    [POPULAR[2]]:{...rowPrice,priceChange24h:"4"},[POPULAR[3]]:{...rowPrice,blockId:41000},
    [POPULAR[4]]:{...rowPrice,priceChange24h:-104},[POPULAR[5]]:{...rowPrice,usdPrice:0},
    [POPULAR[6]]:{...rowPrice,blockId:70100}, [keys[2]]:rowPrice,
  };
  globalThis.fetch=async (url,init)=>{
    dailyReads++;
    assert.equal(url,"https://lite-api.jup.ag/price/v3?ids="+POPULAR.join(","));
    assert.equal(init.method,"GET");
    assert.equal(init.redirect,"error");
    return Response.json(daily);
  };
  assert.equal((await request({feed:"prices",wallet:keys[2]})).status,400);
  assert.equal((await request({feed:"prices",ids:keys[2]})).status,400);
  assert.equal(dailyReads,0);
  const [first,second]=await Promise.all([request({feed:"prices"}),request({feed:"prices"})]);
  assert.equal(first.status,200);assert.deepEqual(first.body,second.body);
  assert.equal(first.headers["Access-Control-Allow-Origin"],"*");
  assert.equal(first.headers["Access-Control-Allow-Credentials"],undefined);
  assert.equal(dailyReads,1);
  const {body}=first;
  assert.deepEqual(Object.keys(body.quotes),[SOL,POPULAR[1]]);
  const saved={mint:SOL,decimals:9,usd:149.8};
  assert.equal(dailyChange(body,saved),2.7);
  assert.equal(dailyChange(body,{...saved,mint:POPULAR[1],decimals:6}),0);
  for(const asset of [{decimals:8},{mint:keys[2]},{usd:120},{usd:null},{usd:Infinity}])
    assert.equal(dailyChange(body,{...saved,...asset}),null);
  for(const timestamp of [now-30001,now+180001])assert.equal(dailyChange(body,saved,timestamp),null);
  now+=61000;
  delete daily[SOL];
  assert.equal((await request({feed:"prices"})).status,503);
  assert.equal(dailyReads,2);
} finally {
  Date.now = originalTime;
  globalThis.fetch = originalFetch;
}
console.log("Read-only market feed checks passed");
