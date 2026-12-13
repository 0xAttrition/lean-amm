// Execute the production relay filters in isolated JS contexts. Never start
// the server or call a provider. Exercise both release settings in memory
// without changing the actual web or server configuration.
import { receiptPacket, receiptSimulation, receiptScan } from "../src/presaleWire.js";
import { existsSync, readFileSync } from "node:fs";
import vm from "node:vm";
import { createHash, verify as verifySignature } from "node:crypto";
import { buildV1, inspectV1, stampV1, partialSignV1, verifyV1, base64V1 } from "../src/v2wire.js";
import { verifyLaunchSimulation } from "../src/v2simulation.js";
import { hookChain } from "./v2-hook-fixture.mjs";
import { launchMintTx, launchPoolTx, atomicLaunchTx, LSOL, USDC, WSOL } from "../src/v2launch.js";
import assert from "node:assert/strict";
import { PublicKey, Transaction, TransactionInstruction, TransactionMessage, VersionedTransaction } from "@solana/web3.js";
import { authority, ataOf, TOKEN, TOKEN_2022 } from "../src/amm.js";
import { V2_ENABLED, V2_PROGRAM, V2_BUILD_SIZE, V2_BUILD_SHA256 } from "../src/v2deployment.js";
import { snapshot } from "./v2-fixture.mjs";
import * as V from "../src/v2client.js";

const source = file => readFileSync(new URL(file, import.meta.url),"utf8");
const policy = source("../src/v2deployment.js");
// The history index and wallet verify the same release. Only the web relay
// accepts v2 writes. Keep the legacy relay and v1 cache isolated from v2.
const withServer=existsSync(new URL("../../server/v2deployment.mjs",import.meta.url));
if (withServer) {
  const web = await import("../src/v2deployment.js");
  const server = await import("../../server/v2deployment.mjs");
  for (const key of ["V2_ENABLED","V2_PROGRAM","V2_BUILD_SIZE","V2_BUILD_SHA256","V2_UPGRADE_AUTHORITY",
    "V2_GENESIS","POOL_SIZE","POSITION_SIZE","POOL_MAGIC","POSITION_MAGIC"]) {
    assert.notEqual(web[key],undefined);
    assert.equal(server[key],web[key],"Release pins differ for "+key);
  }
}
assert(policy.includes("export const V2_ENABLED = "+V2_ENABLED+";"));
assert.equal(V2_PROGRAM,"E7t84KhzNoYonT5UmzYKPVvW3WJKazj2Q34A1fhiCDJs");
assert.equal(V2_BUILD_SIZE,44616);
assert.match(V2_BUILD_SHA256,/^[a-f0-9]{64}$/);
const v1 = new PublicKey("AMXwyCL9aEBrbEWdMEi1ro89VCwPhNrQPdeRkGCf9n8E");
const v2 = new PublicKey(V2_PROGRAM);
const server = withServer ? source("../../server/index.mjs") : null, api = source("../api/rpc.js");
const section = (text, begin, end) => {
  const start = text.indexOf(begin), finish = end ? text.indexOf(end,start) : text.length;
  assert(start >= 0 && finish > start, "Find the real relay source");
  return text.slice(start,finish);
};

// Evaluate only the upstream selection expression with inert test values.
// No provider is contacted and no endpoint is emitted by assertions.
const selection=section(api,"const UPSTREAM =", "\n");
for (const [env,expected] of [
  [{HELIUS_RPC_URL:"first",MAINNET_RPC_URL:"second",RPC_URL:"third"},"first"],
  [{MAINNET_RPC_URL:"second",RPC_URL:"third"},"second"],
  [{RPC_URL:"third"},"third"],
]) assert(vm.runInNewContext(selection+"\nUPSTREAM",{process:{env}})===expected);

function loadRelay(railway,gate) {
  const requests = [];
  const context = vm.createContext({
    Buffer, PublicKey, createHash, verifySignature, receiptPacket, receiptSimulation, receiptScan, gate, process: {env:{LEAN_AMM_PROGRAM:railway?v1.toBase58():V2_PROGRAM}},
    UPSTREAM: "local-fixture", AbortSignal: { timeout:()=>undefined },
    upstream: async(method,params) => { requests.push({method,params}); return {status:200,body:Buffer.alloc(0)}; },
    fetch: async (destination, options) => {
      assert.equal(destination,"local-fixture");
      const request=JSON.parse(options.body);
      requests.push(request);
      const envelope=request.method==="getSlot" ? {error:{code:404,message:"provider-only-message"}} : {result:null};
      return {status:request.method==="getBalance"?503:200,body:[Buffer.from(JSON.stringify(envelope))]};
    },
  }, { codeGeneration:{strings:false,wasm:false} });
  const selectable = policy.replace("const V2_ENABLED = "+V2_ENABLED,"const V2_ENABLED = gate").replace(/^export /gm,"");
  const code = railway ?
    section(server,"const PROGRAM =","const ORIGINS") +
    section(server,"const TOKEN =","const TRUSTED") +
    section(server,"const B58 =","function clientIp(") +
    section(server,"const recent =","/** Asks the RPC node") +
    section(server,"async function rpc(","// ---") +
    section(server,"const isKey =","const searchCache") :
    section(api,"const V1_PROGRAM").replace("export default async function handler","async function handler");
  vm.runInContext(railway ? code : selectable + "\n" + code, context);
  return async (method,params) => {
    requests.length = 0;
    const body = {jsonrpc:"2.0",id:1,method,params:structuredClone(params)};
    const ip = "fixture-"+(loadRelay.n=(loadRelay.n||0)+1);
    if (railway) await context.rpc({},body,ip);
    else {
      let answer;
      const response = { status(){return this;}, setHeader(){}, json(data){answer=data;}, send(data){answer=data;} };
      await context.handler({method:"POST",headers:{"content-type":"application/json","x-real-ip":ip},body},response);
      if (method==="getSlot" || method==="getBalance") {
        assert(answer?.error);
        assert(!JSON.stringify(answer).includes("provider-only-message"));
      }
    }
    assert(requests.length <= 1);
    return requests[0] || null;
  };
}

// Use the same recorded public state with the pinned program ID and
// that ID's derived pool authority. No key material or live signatures.
const rows = new Map(snapshot.accounts.map(x => {
  const data = Buffer.alloc(x.length);
  Buffer.from(x.data,"base64").copy(data);
  return [x.name,{pubkey:new PublicKey(x.pubkey),account:{data,owner:new PublicKey(x.owner)}}];
}));
const address = k => rows.get(k).pubkey;
const account = k => rows.get(k).account;
const get = pk => [...rows.values()].find(x=>x.pubkey.equals(pk))?.account ?? null;
const wallet = new PublicKey(account("nftAccount").data.subarray(32,64));
const [auth,bump] = authority(v2,address("pool"));
account("pool").data[8] = bump;
account("pool").owner = account("position").owner = v2;
auth.toBuffer().copy(account("pool").data,144);
for (const side of ["vaultA","vaultB"]) auth.toBuffer().copy(account(side).data,32);
const scans = [];
const chain = {
  getMinimumBalanceForRentExemption:async n=>snapshot.rent[n],
  getAccountInfo:async k=>get(k), getMultipleAccountsInfo:async keys=>keys.map(get),
  getTokenAccountsByOwner:async()=>({value:[rows.get("nftAccount")]}),
  async getProgramAccounts(id,options) {
    // web3.js selects base64 and defaults memcmp encodings to base58.
    scans.push([id.toBase58(),{encoding:"base64",...options}]);
    return [rows.get(options.filters[0].dataSize===1024?"pool":"position")];
  },
};
const [p] = await V.fetchPools(chain,v2);
const [pos] = await V.fetchPositions(chain,v2,wallet,[p]);
const pair = await V.inspectPair(chain,p.mintA,p.mintB);
const created = await V.openPoolTx(chain,v2,wallet,p.mintA,p.mintB,
  {sendA:1000000000n,sendB:4000000000n,cliff:10000000n},20000,pair);
const swap = V.swapTx(v2,p,wallet,true,1000000n,3900000n,500);
const packets = [created,swap];
for (const action of [
  {type:"new"},{type:"add",sendA:1000000n,sendB:4100000n,minLiquidity:1950000n},
  {type:"remove",liquidity:1000000n,minA:490000n,minB:2000000n},
  {type:"claim"},{type:"lock",permanent:100n},
]) packets.push(await V.positionTx(chain,v2,p,wallet,pos,action));
// The two launch packets are checked independently. No supply exists in
// the temporary creator ATA at the time the atomic second packet is built.
const setupFields = {name:"Local fixture",symbol:"LOCAL",uri:"https://example.invalid/"+ "a".repeat(149)};
const setup = await launchMintTx(chain,wallet,setupFields,20000);
const basicSetup = await launchMintTx(chain,wallet,setupFields);
const mintData = Buffer.alloc(82);
mintData[0]=1;
wallet.toBuffer().copy(mintData,4);
mintData[44]=6;
mintData[45]=1;
const lsolData = Buffer.alloc(82);
lsolData[44]=9;
lsolData[45]=1;
const empty = Buffer.alloc(165);
empty[108]=1;
setup.mint.toBuffer().copy(empty);
wallet.toBuffer().copy(empty,32);
for (const [key,pubkey,data] of [
  ["launch",setup.mint,mintData],["lsol",LSOL,lsolData],["creator",ataOf(wallet,setup.mint,TOKEN),empty],
]) rows.set(key,{pubkey,account:{data,owner:TOKEN,executable:false}});
const launchTerms={mint:setup.mint,virtualB:10000000000n,cliff:3000000n};
const released=await launchPoolTx(chain,v2,wallet,{...launchTerms,lock:false},20000);
const locked=await launchPoolTx(chain,v2,wallet,{...launchTerms,lock:true},0);
assert.equal(released.size,1215);
assert.equal(locked.size,1219);
packets.push(setup,basicSetup,released,locked);
// A real disposable WebCrypto payer signs only in memory. The relay also
// verifies all four signatures and decodes all 15 or 16 instructions.
const payerKeys=await crypto.subtle.generateKey("Ed25519",true,["sign","verify"]);
const payer=new PublicKey(new Uint8Array(await crypto.subtle.exportKey("raw",payerKeys.publicKey)));
const single=[];
const custom={supply:375000000000n,virtualA:750000000000n,virtualB:15000000000n,
  activation:0n,cliff:12000000n,schedule:1,periods:10n,frequency:90n,reduction:900000n};
for (const [name,pubkey,decimals] of [["stable",USDC,6],["native",WSOL,9]]) {
  const data=Buffer.from(lsolData);
  data[44]=decimals;
  data.writeBigUInt64LE(name==="native"?0n:12345000000n,36);
  rows.set(name,{pubkey,account:{data,owner:TOKEN,executable:false}});
}
packets.push(await launchMintTx(chain,wallet,{...setupFields,quote:USDC},20000));
packets.push(await launchPoolTx(chain,v2,wallet,{...launchTerms,...custom,quote:USDC,lock:true},0));
for (const options of [{lock:false},{lock:true},{...custom,quote:USDC,lock:true},{...custom,quote:WSOL,lock:false}]) {
  const draft=await atomicLaunchTx(chain,v2,payer,{...setupFields,...launchTerms,...options},20000);
  const partial=await partialSignV1(stampV1(draft.wire,p.mintA.toBase58()),draft.signers);
  const {message}=inspectV1(partial);
  const signed=Uint8Array.from(partial);
  signed.set(new Uint8Array(await crypto.subtle.sign("Ed25519",payerKeys.privateKey,message)),message.length);
  const checked=Buffer.from(await verifyV1(partial,signed));
  let sim;
  await assert.rejects(()=>verifyLaunchSimulation({simulateTransaction:async(packet,config)=>{
    sim=[base64V1(packet.serialize()),{encoding:"base64",...config}];
    return {value:{err:"offline"}};
  }},draft,payer),/simulate/);
  assert(sim);
  single.push({checked,sim});
}
const hook=hookChain(v2);
const pool=await V.fetchPool(hook.connection,v2,hook.pool);
const hooks=[];
for (const dir of [true,false]) {
  const draft=await V.refreshSwapTx(hook.connection,v2,pool,hook.wallet,dir,10000000n,1n,500);
  hooks.push(draft);
}
const altered=(built,modify)=>{
  const instructions=built.tx.instructions.map(ix=>new TransactionInstruction({
    programId:ix.programId,keys:ix.keys.map(k=>({...k})),data:Buffer.from(ix.data),
  }));
  modify(instructions);
  return txBytes(instructions);
};
const txBytes = (instructions,versioned=false,payer=wallet) => {
  const recentBlockhash=PublicKey.default.toBase58();
  if (!versioned) return new Transaction({feePayer:payer,recentBlockhash}).add(...instructions)
    .serialize({requireAllSignatures:false,verifySignatures:false});
  const message = new TransactionMessage({payerKey:payer,recentBlockhash,instructions}).compileToV0Message();
  return Buffer.from(new VersionedTransaction(message).serialize());
};
const swapIx = swap.tx.instructions.find(i=>i.programId.equals(v2));
const plain = programId => new TransactionInstruction({programId,keys:swapIx.keys,data:Buffer.from(swapIx.data)});
const v1Call = plain(v1);
v1Call.data[0]=2;
v1Call.data=v1Call.data.subarray(0,18);
const options={encoding:"base64",skipPreflight:true,maxRetries:100};
for (const railway of withServer?[false,true]:[false]) for (const gate of railway?[false]:[false,true]) {
  const relay=loadRelay(railway,gate);
  const passes = async (params,expected) => assert.equal(!!await relay("getProgramAccounts",params),expected);
  const sends = async (bytes,expected) => {
    const request=await relay("sendTransaction",[bytes.toString("base64"),options]);
    assert.equal(!!request,expected,"Unexpected relay result for "+bytes.length+" bytes");
    if (request) {
      assert.equal(request.params[1].skipPreflight,false);
      assert.equal(request.params[1].preflightCommitment,"confirmed");
      assert.equal(request.params[1].maxRetries,5);
    }
  };
  if (!railway) {
    assert(await relay("getSlot",[]));
    assert(await relay("getBalance",[wallet.toBase58()]));
    // The finalized-only MCP policy must not alter the browser RPC contract.
    assert(await relay("getTokenAccountsByOwner",[wallet.toBase58(),{programId:TOKEN.toBase58()},
      {encoding:"base64",commitment:"confirmed"}]));
  }
  await passes([v1.toBase58(),{encoding:"base64"}],true);
  for (const scan of scans) await passes(scan,gate);
  const scan = structuredClone(scans[1]);
  scan[1].filters.pop();
  await passes(scan,gate);
  for (const invalid of [
    [V2_PROGRAM,{}], [V2_PROGRAM,{...scan[1],encoding:"jsonParsed"}],
    [V2_PROGRAM,{...scan[1],dataSlice:{offset:0,length:64}}],
    [V2_PROGRAM,{...scan[1],filters:[{dataSize:1024},scan[1].filters[1]]}],
    [V2_PROGRAM,{...scan[1],filters:[...scan[1].filters,{memcmp:{offset:40,bytes:"bad"}}]}],
    [TOKEN.toBase58(),scans[0][1]],
  ]) await passes(invalid,false);
  assert(!await relay("getMultipleAccounts",[Array(101).fill(wallet.toBase58())]));
  assert(!await relay("notSupported",[]));
  const largest = mint=>[mint,{commitment:"finalized"}];
  assert.equal(!!await relay("getTokenLargestAccounts",largest(WSOL.toString())),!railway);
  for(const args of [largest("bad"),[WSOL.toString()],[WSOL.toString(),{commitment:"processed"}],
    [WSOL.toString(),{commitment:"finalized",encoding:"base64"}],[...largest(WSOL.toString()),1]])
    assert(!await relay("getTokenLargestAccounts",args));
  assert.equal(!!await relay("getGenesisHash",[]),gate);
  assert(!await relay("getGenesisHash",["mainnet-beta"]));
  await sends(txBytes([v1Call]),true);
  await sends(txBytes([plain(TOKEN)]),false);
  await sends(txBytes([plain(TOKEN_2022)]),false);
  await sends(txBytes([plain(p.mintA)]),false);
  await sends(txBytes([v1Call,plain(p.mintA)]),false);
  for (const built of packets) await sends(txBytes(built.tx.instructions),gate);
  for (const {checked,sim} of single) {
    await sends(checked,gate);
    assert.equal(!!await relay("simulateTransaction",sim),gate,"Only gated v1 launch simulations are allowed");
    for (const offset of [0,1,3,4,40,41,42,618,626,630,checked.length-1]) {
      const bad=Buffer.from(checked);
      bad[offset]^=1;
      await sends(bad,false);
    }
    const [raw,c]=sim;
    await sends(Buffer.from(raw,"base64"),false);
    for (const change of [
      {sigVerify:true},{encoding:"base58"},{commitment:"processed"},{replaceRecentBlockhash:false},
      {accounts:{encoding:"base64",addresses:c.accounts.addresses.slice(0,8)}},
      {accounts:{encoding:"base64",addresses:[...c.accounts.addresses].reverse()}},
      {minContextSlot:1},{innerInstructions:true},
    ]) assert(!await relay("simulateTransaction",[raw,{...c,...change}]));
    assert(!await relay("simulateTransaction",[checked.toString("base64"),c]));
    // Rebuild an unsigned packet with a changed instruction or privilege.
    const {instructions}=inspectV1(Buffer.from(raw,"base64"));
    for (const change of [
      a=>a[0].data[12]++,
      a=>a[1].data[1]++,
      a=>a[2].data[a[2].data.length-2]=1,
      a=>a[3].keys[2].pubkey=p.mintA,
      a=>a[4].keys[3].pubkey=p.mintA,
      a=>a[5].data[2]++,
      a=>a[6].data[2]=1,
      a=>a[7].data[12]++,
      a=>a[8].keys[1].pubkey=p.vaultA,
      a=>a[9].data[44]++,
      a=>a[10].data[34]=1,
      a=>a[11].keys[2].pubkey=p.mintA,
      a=>a[12].keys[1].pubkey=p.vaultA,
      a=>a[13].keys[2].pubkey=p.mintB,
      a=>a[14].data[2]=3,
      a=>a[14].data[64]++,
      a=>a[14].data.writeBigUInt64LE((1n<<64n)-1n,48),
      a=>a[14].data.writeBigUInt64LE(0n,56),
      a=>a[14].data.writeBigUInt64LE(1n,72),
      a=>a[14].data.writeBigUInt64LE(65536n,16),
      a=>a[14].data.writeBigUInt64LE((1n<<64n)-1n,32),
      a=>a[14].data[4]=2,
      a=>a[14].data[5]=1,
      a=>{a[5].data.writeBigUInt64LE(0n,1);a[14].data.writeBigUInt64LE(0n,64);},
      ...(instructions.length===16?[a=>a[15].data[2]++]:[]),
      a=>a.at(-1).data[1]++,
      a=>a.push(plain(TOKEN)),
    ]) {
      const candidate=instructions.map(ix=>new TransactionInstruction({
        programId:ix.programId,keys:ix.keys.map(k=>({...k})),data:Buffer.from(ix.data),
      }));
      change(candidate);
      const altered=base64V1(buildV1(payer,candidate,20000,600000));
      assert(altered!==raw,String(change));
      assert(!await relay("simulateTransaction",[altered,c]),"Reject unrelated v1 launch packets "+String(change));
    }
  }
  for (const draft of hooks) {
    for (const versioned of [false,true]) {
      await sends(txBytes(draft.tx.instructions,versioned,hook.wallet),gate);
    }
  }
  for (const params of hook.simulations) {
    const sim=p=>relay("simulateTransaction",p);
    assert.equal(!!await sim(params),gate,"Only gated unsigned hook simulations are allowed");
    const [raw,config]=params;
    for (const change of [
      {replaceRecentBlockhash:false},{sigVerify:true},{accounts:{...config.accounts,addresses:[]}},
      {minContextSlot:-1},{commitment:"processed"},{encoding:"base58"},{innerInstructions:true},
      {accounts:{...config.accounts,addresses:[...config.accounts.addresses].reverse()}},
    ]) assert(!await sim([raw,{...config,...change}]));
    const signed=Buffer.from(raw,"base64");
    signed[33]=1;
    assert(!await sim([signed.toString("base64"),config]));
    for (const built of [swap,setup,locked]) {
      assert(!await sim([txBytes(built.tx.instructions).toString("base64"),config]));
    }
  }
  // Carefully preserve the page shape while varying each sensitive field.
  for (const change of [
    list=>list.at(-5).data.writeBigUInt64LE(165n,12),
    list=>list.at(-4).data[1]=9,
    list=>list.at(-4).data[34]=1,
    list=>list.at(-3).data[list.at(-3).data.length-2]=1,
    list=>list.at(-3).data.writeUInt32LE(999,1),
    list=>list.at(-3).keys[0].pubkey=p.vaultA,
    list=>list.at(-2).keys[1].pubkey=p.vaultA,
    list=>list.at(-1).keys[3].pubkey=p.mintA,
    list=>list.push(plain(TOKEN)),
  ]) await sends(altered(setup,change),false);
  for (const change of [
    list=>list[0].data[1]++,
    list=>list[1].data[2]=1,
    list=>list[2].data[12]++,
    list=>list[4].data[44]++,
    list=>list[5].data[34]=1,
    list=>list[8].keys[1].pubkey=list[7].keys[1].pubkey,
    list=>list.at(-2).data[2]=3,
    list=>list.at(-2).data[64]++,
    list=>list.at(-1).data[1]++,
    list=>list.at(-1).keys[3].pubkey=list[7].keys[1].pubkey,
    list=>list.shift(),
    list=>list.splice(1,1),
  ]) await sends(altered(locked,change),false);
  const hookIx=hooks[0].tx.instructions.at(-1);
  for (const change of [
    ix=>ix.data[18]=1,
    ix=>ix.data[18]=9,
    ix=>ix.keys[11]=ix.keys[0],
    ix=>ix.keys[11]=ix.keys[7],
    ix=>ix.keys[11].isSigner=true,
    ix=>ix.keys[12].isWritable=true,
    ix=>ix.keys[13].pubkey=p.vaultA,
    ix=>ix.keys[13].isWritable=true,
    ix=>ix.keys[14].pubkey=ix.keys[11].pubkey,
  ]) {
    const other=new TransactionInstruction({programId:v2,keys:hookIx.keys.map(k=>({...k})),data:Buffer.from(hookIx.data)});
    change(other);
    await sends(txBytes([...hooks[0].tx.instructions.slice(0,-1),other],false,hook.wallet),false);
  }
  await sends(txBytes([...hooks[0].tx.instructions,plain(TOKEN)],false,hook.wallet),false);
  await sends(txBytes(swap.tx.instructions,true),gate);
  const malformed = plain(v2);
  malformed.data[0]=6; // protocol collection is not a page instruction
  await sends(txBytes([malformed]),false);
  await sends(txBytes([malformed,v1Call]),false);
  malformed.data[0]=3;
  malformed.data[18]=1;
  await sends(txBytes([malformed]),false);
  const raw=txBytes(swap.tx.instructions);
  await sends(raw.subarray(0,raw.length-1),false);
  await sends(Buffer.concat([raw,Buffer.from([0])]),false);
}
if (withServer) {
  // The original v1 cache cannot parse or count a v2 account as a launch curve.
  const index=vm.createContext({Buffer,PROGRAM:v1.toBase58()});
  vm.runInContext(section(server,"const POOL_SIZE =","let pools =")+
    section(server,"function parsePool(","const LSOL_MINT")+
    section(server,"function swapsOf(","function decode58Any"),index);
  assert.equal(index.parsePool(address("pool").toBase58(),account("pool").data),null);
  for (const op of [2,3]) {
    assert.equal(index.swapsOf({transaction:{message:{accountKeys:[V2_PROGRAM],
      instructions:[{programIdIndex:0,data:op}]}}},new Map()).length,0);
  }
  console.log("Both RPC allowlists and the v1 pool index passed offline checks");
} else console.log("Web RPC allowlist passed offline checks");
