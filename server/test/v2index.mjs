// Offline only. No server, environment settings or production gate changes.
// The in-memory ESM graph enables the gate against synthetic loader data.
// The accounts are a public LiteSVM capture shared with the browser tests.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { snapshot } from "../../web/test/v2-fixture.mjs";
import { createV2Index, V2_HISTORY_ENABLED } from "../v2index.mjs";
import { createTokenCache } from "../tokenCache.mjs";
import { decode, encode, TOKEN, TOKEN_2022 } from "../v2state.mjs";
import { V2_ENABLED, V2_PROGRAM, V2_GENESIS, V2_BUILD_SIZE, V2_UPGRADE_AUTHORITY, V2_BUILD_SHA256,
  POSITION_MAGIC, POOL_MAGIC } from "../v2deployment.mjs";
import { readPool, readPosition } from "../../web/src/v2.js";

assert.equal(typeof V2_ENABLED,"boolean");
assert.equal(V2_HISTORY_ENABLED,true);
assert.equal(createV2Index({ upstream:assert.fail, prices:assert.fail, enabled:false }),null);
assert.equal(encode(Buffer.from("LEANAMM2")),POOL_MAGIC);
assert.equal(encode(Buffer.from("LEANPOS2")),POSITION_MAGIC);

const digest = (raw, algo="sha256") => createHash(algo).update(raw).digest();
const key = label => encode(digest(label));
const signature = label => encode(digest(label,"sha512"));
const bytes = Buffer.alloc(V2_BUILD_SIZE, 0x41);
const source = file => readFileSync(new URL("../"+file, import.meta.url),"utf8");
const asModule = js => "data:text/javascript;base64," + Buffer.from(js).toString("base64");
const testPolicy = asModule(source("v2deployment.mjs").replace("V2_ENABLED = false","V2_ENABLED = true")
  .replace(V2_BUILD_SHA256,digest(bytes).toString("hex")));
const stateURI = asModule(source("v2state.mjs").replace("./v2deployment.mjs",testPolicy));
const historyURI = asModule(source("v2history.mjs").replace("./v2deployment.mjs",testPolicy).replace("./v2state.mjs",stateURI));
const testIndex = await import(asModule(source("v2index.mjs").replace("./v2deployment.mjs",testPolicy)
  .replace("./v2state.mjs",stateURI).replace("./v2history.mjs",historyURI)));

const loader = "BPFLoaderUpgradeab1e11111111111111111111111";
const pda = (seeds,owner) => encode(digest(Buffer.concat([...seeds,decode(owner),Buffer.from("ProgramDerivedAddress")])));
const programData = pda([decode(V2_PROGRAM), Buffer.of(255)],loader);
const program = Buffer.alloc(36);
program.writeUInt32LE(2); decode(programData).copy(program,4);
function loaderBytes(double = false) {
  const b = Buffer.alloc(45 + V2_BUILD_SIZE * (double ? 2 : 1));
  b.writeUInt32LE(3); b.writeBigUInt64LE(100n,4); b[12] = 1;
  decode(V2_UPGRADE_AUTHORITY).copy(b,13); bytes.copy(b,45);
  return b;
}
const account = (owner, data, executable = false) => ({owner,executable,data:[data.toString("base64"),"base64"]});
const rows = new Map(snapshot.accounts.map(r => {
  const d = Buffer.alloc(r.length); Buffer.from(r.data,"base64").copy(d);
  return [r.name,{ address:r.pubkey, owner:r.owner, data:d }];
}));
const addr = k => rows.get(k).address;
const pool = addr("pool"), position = addr("position"), mintA = addr("mintA"), mintB = addr("mintB");
const auth = pda([Buffer.from("auth"),decode(pool),Buffer.of(246)],V2_PROGRAM);
assert.equal(auth,"GeEpLCnSmhcguXmadTC1zumTa2g92CHnkN3B3yfzJ2F4");
rows.get("pool").data[8] = 246;
decode(auth).copy(rows.get("pool").data,144);
for (const k of ["vaultA","vaultB"]) decode(auth).copy(rows.get(k).data,32);
for (const k of ["pool","position"]) rows.get(k).owner = V2_PROGRAM;
const poolState = readPool(rows.get("pool").data,encode);
const positionState = readPosition(rows.get("position").data,encode);
const nft = positionState.nft;
const trader = key("trader");
const destination = key("output");
const sourceAccount = key("input");

function tx({forward=true, slot=160, t=2102, spent=1000000n, sent=3000000n, lookup=false}={}) {
  const id = signature("sample"+slot);
  const [mi,mo,vi,vo,pi,po] = forward
    ? [mintA,mintB,addr("vaultA"),addr("vaultB"),TOKEN_2022,TOKEN]
    : [mintB,mintA,addr("vaultB"),addr("vaultA"),TOKEN,TOKEN_2022];
  const keys = [trader,pool,auth,mi,mo,vi,vo,sourceAccount,destination,pi,po,V2_PROGRAM];
  const data = Buffer.alloc(20);
  data[0] = 3; data[1] = forward ? 0 : 1; data.writeBigUInt64LE(spent,2); data.writeBigUInt64LE(1n,10);
  const transfer = (i,accounts,n) => {
    const b = Buffer.alloc(10); b[0] = 12; b[9] = 6; b.writeBigUInt64LE(n,1);
    return {programIdIndex:i, accounts, data:encode(b), stackHeight:2};
  };
  const balance = (i,mint,programId,n) => ({accountIndex:i,mint,programId,uiTokenAmount:{amount:String(n),decimals:6}});
  const before = 1n << 62n;
  const afterIn = forward ? spent - (spent/100n) : spent, afterOut = forward ? sent : sent - (sent/100n);
  const balances = post => [
    balance(7,mi,pi,post ? before-spent : before), balance(5,mi,pi,post ? before+afterIn : before),
    balance(6,mo,po,post ? before-sent : before), balance(8,mo,po,post ? before+afterOut : before),
  ];
  return {slot,blockTime:t,transaction:{signatures:[id],message:{
    accountKeys:lookup ? keys.slice(0,9) : keys,
    instructions:[{programIdIndex:11,accounts:[0,1,2,3,4,5,6,7,8,9,10],data:encode(data)}]}},
    meta:{err:null,preTokenBalances:balances(false),postTokenBalances:balances(true),
      loadedAddresses:lookup ? {writable:[],readonly:keys.slice(9)} : undefined,
      innerInstructions:[{index:0,instructions:[transfer(9,[7,3,5,0],spent),transfer(10,[6,4,8,2],sent)]}]}
  };
}
const reverse = () => tx({forward:false,slot:172,t:2110,spent:3000000n,sent:1200000n,lookup:true});
const priceMap = {
  [mintA]:{verified:true,usd:2,decimals:6}, [mintB]:{verified:true,usd:1,decimals:6},
};
function make({change=()=>{}, transactions=[reverse(),tx()], prices=async()=>priceMap, doubled=false, alter=()=>{}}={}) {
  const db = new Map(Array.from(rows.values(),r=>[r.address,account(r.owner,r.data)]));
  db.set(V2_PROGRAM,account(loader,program,true)); db.set(programData,account(loader,loaderBytes(doubled)));
  const edit = (address, fn) => {
    const a = db.get(address), b = Buffer.from(a.data[0],"base64");
    fn(b,a); a.data[0] = b.toString("base64");
  };
  change(edit,db);
  const reads = [];
  const clock = {now:1000000};
  const transport = {
    genesis:V2_GENESIS, unavailable:false, historyDown:false,
    async upstream(method,args,id,cap) {
      reads.push(method);
      if (transport.unavailable) throw Error("hidden provider body");
      assert.equal(id,1); assert(cap>0);
      let result;
      const [target,options] = args;
      if (method === "getGenesisHash") result = transport.genesis;
      else if (method === "getMultipleAccounts") {
        assert.equal(options.commitment,"finalized"); assert(target.length <= 100);
        result = {context:{slot:target[0]===V2_PROGRAM ? 200 : 203},value:target.map(k=>db.get(k))};
      } else if (method === "getProgramAccounts") {
        assert.equal(target,V2_PROGRAM); assert.equal(options.commitment,"finalized"); assert.equal(options.withContext,true);
        assert.equal(options.encoding,"base64"); assert.equal(options.filters.length,2);
        const which = options.filters[0].dataSize === 1024 ? pool : position;
        assert.equal(options.filters[1].memcmp.bytes,which===pool ? POOL_MAGIC : POSITION_MAGIC);
        result = {context:{slot:which===pool ? 201 : 202},value:[{pubkey:which,account:db.get(which)}]};
      } else if (method === "getBlockTime") result = target===100 ? 1800 : 2200;
      else if (method === "getSignaturesForAddress") {
        if (transport.historyDown) throw Error("hidden history body");
        assert.equal(target,V2_PROGRAM); assert.equal(options.commitment,"finalized");
        result = transactions.map(x=>({signature:x.transaction.signatures[0],err:x.meta.err,slot:x.slot,blockTime:x.blockTime}));
        result.push({signature:signature("deployed"),err:null,slot:100,blockTime:1800});
      } else if (method === "getTransaction") {
        assert.equal(options.maxSupportedTransactionVersion,1);
        assert.equal(options.commitment,"finalized"); assert.equal(options.encoding,"json");
        result = transactions.find(x=>x.transaction.signatures[0]===target);
      } else throw Error("Unexpected request");
      const output = {jsonrpc:"2.0",id,result:structuredClone(result)};
      alter(method,output,options);
      return {status:200,body:Buffer.from(JSON.stringify(output))};
    }
  };
  const index = testIndex.createV2Index({upstream:transport.upstream,prices,now:()=>clock.now});
  function read(path, status=200) {
    const response = index.get(new URL(path, "http://offline.invalid"));
    assert.equal(response.status,status,path);
    assert(!response.body.includes("hidden"));
    return JSON.parse(response.body);
  }
  return {index,read,reads,transport,clock};
}

const f = make(), volumeURL = "/v2/volume?start=2100&end=2160";
f.read("/v2/pools",503);
f.read("/pools",404);
assert.equal(f.reads.length,0);
const work = f.index.refresh();
assert.equal(f.index.refresh(),work);
await work;
const state = f.read("/v2/pools");
const feed = f.read("/v2/activity");
assert.equal(feed.from,0); assert.equal(feed.gaps,0);
assert.deepEqual(feed.trades.map(x=>x.side),["buy","sell"]);
assert.equal(feed.trades[0].pool,pool);
assert.equal(feed.trades[1].decIn,state.pools[0].a.decimals);
assert.equal(feed.trades[0].vo,state.pools[0].a.vault);
f.read("/v2/activity?interval=1",400);
assert.equal(state.version,2); assert.equal(state.program,V2_PROGRAM);
assert.equal(state.poolScanSlot,201); assert.equal(state.verifiedSlot,200);
assert.equal(state.total,1); assert.equal(state.count,1);
const p = state.pools[0];
assert.equal(p.slot,203); assert.equal(p.impaired,false);
assert.equal(p.address,pool); assert.equal(p.auth,auth);
for (const side of ["a","b"]) {
  const expected = poolState[side];
  for (const prop of ["mint","vault","reserve","virtual","owed","protocol"]) {
    assert.equal(p[side][prop],String(expected[prop]));
  }
  assert.equal(p[side].book,String(expected.reserve+expected.owed+expected.protocol));
  assert.equal(p[side].balance,p[side].book);
}
assert.equal(p.b.owed,"297190"); assert.equal(p.b.protocol,"198127");
assert.equal(p.tvlUsd,Number(poolState.a.reserve)/1e6*2+Number(poolState.b.reserve)/1e6);
assert.equal(f.read("/v2/pools?mint="+mintB).total,1);
assert.equal(f.read("/v2/pools?after="+pool).count,0);
assert.equal(f.read("/v2/pools?pool="+key("other")).total,0);
const positions = f.read("/v2/positions?pool="+pool+"&nft="+nft);
assert.equal(positions.positionScanSlot,202); assert.equal(positions.total,1);
const q = positions.positions[0]; assert.equal(q.address,position);
for (const [k,v] of Object.entries(positionState)) assert.equal(q[k],String(v));
assert.equal(q.liquidity,p.liquidity);

const tradesURL = "/v2/trades?pool="+pool, chartURL = "/v2/chart?pool="+pool+"&interval=60";
const trades = f.read(tradesURL);
assert.deepEqual(trades.trades.map(t=>t.side),["buy","sell"]);
const [buy,sell] = trades.trades;
assert.equal(sell.in,"1000000"); assert.equal(sell.vaultIn,"990000");
assert.equal(sell.inputTransferFee,"10000"); assert.equal(sell.outputTransferFee,"0");
assert.equal(sell.out,"3000000"); assert.equal(sell.price,3);
assert.equal(buy.in,"3000000"); assert.equal(buy.vaultOut,"1200000"); assert.equal(buy.out,"1188000");
assert.equal(buy.outputTransferFee,"12000");
assert.equal(buy.price,3000000/1188000);
assert.equal(trades.coverage.unresolved,0);
assert.equal(trades.coverage.indexedFrom,1801); assert.equal(trades.coverage.indexedThrough,2200);
assert.equal(f.read(tradesURL+"&limit=1").trades.length,1);
const report = f.read(volumeURL);
assert.equal(report.swaps,2); assert.equal(report.ammFees,null);
assert.deepEqual(report.volume,{[mintA]:"1000000",[mintB]:"3000000"});
assert.deepEqual(report.vaultIn,{[mintA]:"990000",[mintB]:"3000000"});
assert.deepEqual(report.vaultOut,{[mintA]:"1200000",[mintB]:"3000000"});
assert.deepEqual(report.received,{[mintA]:"1188000",[mintB]:"3000000"});
assert.equal(report.inputTransferFees[mintA],"10000"); assert.equal(report.outputTransferFees[mintA],"12000");
assert.equal(f.read("/v2/volume?start=2102&end=2110").swaps,1);
assert.equal(f.read("/v2/volume?start=2110&end=2111").swaps,1);
assert.equal(f.read("/v2/volume?start=2111&end=2150").swaps,0);
const graph = f.read(chartURL);
assert.deepEqual(graph.candles,[{time:2100,open:3,high:3,low:buy.price,close:buy.price,trades:2}]);
assert.equal(f.read(chartURL+"&since=2103").candles[0].trades,1);
for (const path of ["/v2/volume?start=2100&end=2201","/v2/volume?start=1700&end=2200",chartURL+"&since=1700"]) {
  f.read(path,503);
}
for (const path of ["/v2/pools?limit=0","/v2/positions?limit=101","/v2/pools?mint=xxx","/v2/volume",
  "/v2/chart","/v2/trades?pool=bad","/v2/pools?limit=1&limit=1","/v2/positions?owner=x",
  "/v2/volume?start=1&end=1",chartURL+"&since=1.1",tradesURL+"&limit=1e5"]) f.read(path,400);
f.read("/v2/trades?pool="+key("other"),404);
f.read("/v2/unknown",404);
const before = f.reads.length;
for (let i=0;i<4;i++) { f.read("/v2/pools"); f.read(chartURL); f.read(volumeURL); }
assert.equal(f.reads.length,before);
await f.index.refresh();
assert.equal(f.reads.filter(s=>s==="getTransaction").length,2); // Finalized records reused.
f.clock.now += 180001;
f.read("/v2/pools",503); f.read(volumeURL,503);
await f.index.refresh(); f.read("/v2/pools");
f.transport.historyDown = true;
await f.index.refresh(); f.read("/v2/pools"); f.read(volumeURL,503);
f.transport.historyDown = false;
f.transport.genesis = "different-network";
await f.index.refresh(); f.read("/v2/pools",503); f.read(tradesURL,503);
f.transport.genesis = V2_GENESIS;
await f.index.refresh(); f.read("/v2/pools"); f.read(volumeURL);
f.transport.unavailable = true;
await f.index.refresh(); f.read("/v2/pools",503);

async function ready(options) {
  const f = make(options);
  await f.index.refresh();
  return f;
}
const doubled = await ready({doubled:true});
assert.equal(doubled.read("/v2/pools").programFrozen,false);
assert.equal(doubled.read("/v2/pools").upgradeAuthority,V2_UPGRADE_AUTHORITY);
for (const clear of [false,true]) {
  const frozen = await ready({doubled:!clear, change:edit=>edit(programData,b=>{
    b[12]=0;
    if (clear) b.fill(0,13,45);
  })});
  for (const route of ["/v2/pools","/v2/positions","/v2/activity"]) {
    const v = frozen.read(route);
    assert.equal(v.programFrozen,true);
    assert.equal(v.upgradeAuthority,null);
    assert.equal(v.sha256,digest(bytes).toString("hex"));
  }
}
for (const change of [
  edit=>edit(programData,b=>{ b[45]^=1; }), edit=>edit(programData,b=>{ b[12]=2; }),
  edit=>edit(programData,b=>{ b[12]=0; b[45]^=1; }),
  edit=>edit(programData,b=>{ b[12]=0; b[b.length-1]=1; }),
  edit=>edit(programData,b=>{ b[12]=0; b[0]=2; }),
  edit=>edit(programData,b=>{ b[12]=0; b.writeBigUInt64LE(0n,4); }),
  edit=>edit(programData,b=>{ b[13]^=1; }), edit=>edit(programData,b=>{ b[b.length-1]=1; }),
  edit=>edit(V2_PROGRAM,b=>{ b[4]^=1; }), edit=>edit(V2_PROGRAM,(b,a)=>{ a.executable=false; }),
  edit=>edit(pool,b=>{ b[7]=49; }), edit=>edit(pool,(b,a)=>{ a.owner=key("v1"); }),
  edit=>edit(pool,b=>{ b[8]^=1; }), edit=>edit(pool,b=>{ b[12]=3; }),
  edit=>edit(position,b=>{ b[7]=49; }), edit=>edit(position,b=>{ b[8]^=1; }),
  edit=>edit(position,(b,a)=>{ a.executable=true; }),
  edit=>edit(pool,b=>b.writeBigUInt64LE(2n,384)),
  edit=>edit(mintA,b=>{ b[44]++; }), edit=>edit(mintB,b=>{ b[45]=0; }),
  edit=>edit(addr("vaultA"),b=>{ b[32]^=1; }), edit=>edit(addr("vaultB"),b=>{ b[72]=1; }),
]) {
  const bad = await ready({change,doubled:true});
  bad.read("/v2/pools",503); bad.read("/v2/positions",503);
}
const stale = await ready({alter(method,j,opts){
  if (method==="getMultipleAccounts" && opts.minContextSlot) j.result.context.slot=199;
}});
stale.read("/v2/pools",503);
const short = await ready({change:edit=>edit(addr("vaultB"),b=>b.writeBigUInt64LE(poolState.b.reserve,64))});
const damaged = short.read("/v2/pools").pools[0];
assert(damaged.impaired && damaged.b.impaired);
assert.equal(damaged.tvlUsd,null); // Covers reserves but not the fee claims.
const excess = await ready({change:edit=>{
  edit(addr("vaultB"),b=>b.writeBigUInt64LE(9999999999n,64));
  edit(pool,b=>b.writeBigUInt64LE(888888888n,192));
}});
const donated = excess.read("/v2/pools").pools[0];
assert.equal(donated.tvlUsd,p.tvlUsd);
assert.equal(donated.a.virtual,"888888888");
assert.equal(donated.b.balance,"9999999999");
assert.equal(excess.read(chartURL).candles[0].close,graph.candles[0].close);
const noPrices = await ready({prices:async()=>{ throw Error("hidden pricing body"); }});
assert.equal(noPrices.read("/v2/pools").pools[0].tvlUsd,null);
const unverified = await ready({prices:async()=>({...priceMap,[mintB]:{...priceMap[mintB],verified:false}})});
assert.equal(unverified.read("/v2/pools").pools[0].tvlUsd,null);

// Updating finalized state during a pricing outage must not renew an old USD value.
for (const outage of ["omitted", "failed"]) {
  let time = 1000000, mode = "ok", calls = 0;
  const quote = mint => ({mint, name:"token "+mint, ...priceMap[mint]});
  const { tokenInfo, remember } = createTokenCache(async mints => {
    calls++;
    if (mode === "failed") throw Error("hidden pricing body");
    return mints.filter(m => mode !== "omitted" || m !== mintB).map(quote);
  }, () => time);
  const cached = await ready({prices:mints => tokenInfo(mints,false)});
  const tvl = () => cached.read("/v2/pools").pools[0].tvlUsd;
  assert.equal(tvl(),p.tvlUsd);
  mode = outage;
  time += 59999;
  await cached.index.refresh();
  assert.equal(tvl(),p.tvlUsd);
  assert.equal(calls,1);
  time++;
  await cached.index.refresh();
  assert.equal(calls,2);
  assert.equal(tvl(),null);
  const info = await tokenInfo([mintA,mintB]);
  assert.equal(info[mintB].name,quote(mintB).name);
  assert.equal(info[mintB].usd,null);
  assert.equal(info[mintA].usd,mode === "omitted" ? 2 : null);
  if (mode === "omitted") {
    assert.equal(calls,2);
    remember(quote(mintB)); // A subsequent token search returned the mint.
  }
  mode = "ok";
  await cached.index.refresh();
  assert.equal(tvl(),p.tvlUsd);
}

// No invented fills for ambiguous or unavailable history.
for (const alter of [
  x=>{ x.meta.innerInstructions=null; },
  x=>{ x.meta.innerInstructions[0].instructions.pop(); },
  x=>{ x.meta.innerInstructions[0].instructions[1].stackHeight=3; },
  x=>{ x.meta.innerInstructions[0].instructions[1].accounts[2]=3; },
  x=>{ x.meta.innerInstructions[0].instructions[0].data="bad"; },
  x=>{ x.meta.postTokenBalances[0].uiTokenAmount.amount="not-an-integer"; },
  x=>{ x.meta.postTokenBalances[1].uiTokenAmount.amount="0"; },
  x=>{ x.meta.preTokenBalances.shift(); },
  x=>{ x.transaction.message.instructions[0].accounts[5]=4; },
  x=>{ x.transaction.message.instructions.push({programIdIndex:10,accounts:[5,8],data:"1"}); },
  x=>{ const ix=x.transaction.message.instructions[0], b=decode(ix.data); b[18]=1; ix.accounts.push(4); ix.data=encode(b); },
]) {
  const broken = tx(); alter(broken);
  const bad = await ready({transactions:[reverse(),broken]});
  const t = bad.read(tradesURL); assert.equal(t.trades.length,1);
  assert.equal(t.coverage.unresolved,1);
  bad.read(chartURL,503); bad.read(volumeURL,503);
  assert.equal(bad.read("/v2/volume?start=2110&end=2111").swaps,1);
}
const unavailable = await ready({alter(method,j){if(method==="getTransaction") j.result=null;}});
assert.equal(unavailable.read(tradesURL).coverage.unresolved,2);
unavailable.read(volumeURL,503);
const failed = tx(); failed.meta.err={InstructionError:[0,"failed"]};
const failures = await ready({transactions:[reverse(),failed]});
assert.equal(failures.read(volumeURL).swaps,1);
assert.equal(failures.read(tradesURL).coverage.unresolved,0);
const limited = await ready({alter(method,j){if(method==="getSignaturesForAddress") j.result.pop();}});
assert.equal(limited.read(tradesURL).coverage.indexedFrom,2103);
limited.read(volumeURL,503);
assert.equal(limited.read("/v2/volume?start=2103&end=2160").swaps,1);
console.log("v2 index passed: rollout, pins, accounting, positions, history, observed transfers and coverage limits.");
