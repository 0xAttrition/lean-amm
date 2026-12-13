// Offline fixtures only (one fixed test keypair). No real wallet, RPC, or Jupiter service.
import assert from "node:assert/strict";
import { AddressLookupTableProgram, Keypair, VersionedTransaction, PublicKey, SystemProgram, TransactionMessage, Transaction, TransactionInstruction, ComputeBudgetProgram } from "@solana/web3.js";
import { address } from "./accounts.mjs";
import { TOKEN, TOKEN_2022, WSOL, ataOf, createAtaIx } from "../src/amm.js";
import { jupiterRoute, buildJupiter, verifyJupiter, createJupiter, viaStakeV2, buildStakeV2 } from "../src/routes.js";
import { packet, PLACEHOLDER, JUPITER, decodeRoute, readTables } from "../src/routePacket.js";
import { jupiterPacket } from "../src/routeRelay.js";
import { V2_GENESIS, V2_PROGRAM } from "../src/v2deployment.js";
import * as sp from "../src/stakepool.js";
import handler from "../api/jupiter.js";

const key = k => k.toBase58();
const wallet = Keypair.fromSeed(Uint8Array.from({length:32},(_,i)=>i+1));
const input = WSOL, output = address(26), payer = wallet.publicKey;
const from = key(input), to = key(output);
const amount = 100000000n, out = 7424625108n, slip = 50;
const min = 7387501983n;
const pair = {decIn:9,decOut:6,progIn:TOKEN,progOut:TOKEN_2022};
const DAMM = "cpamdpZCGKUy5JxQXB4dcpGPiikHawvSWAd6mEn1sGG";
const src = ataOf(PLACEHOLDER,input,TOKEN), dest = ataOf(PLACEHOLDER,output,TOKEN_2022);
const pool = address(28);
const keys = [PLACEHOLDER,src,dest,input,output,TOKEN,TOKEN_2022,JUPITER,
  "D8cy77BBepLMngZx6ZukaTff5hCt1HrWyKk3Hnd9oitf", JUPITER,
  DAMM,address(27),pool,src,dest,address(29),address(30),output,input,PLACEHOLDER,
  TOKEN_2022,TOKEN,DAMM,address(31),DAMM,JUPITER];
const raw = {
  inputMint:from,outputMint:to,inAmount:String(amount),outAmount:String(out),
  otherAmountThreshold:String(min),slippageBps:slip,priceImpactPct:"0.03712",tables:[],
  routePlan:[{bps:10000,swapInfo:{ammKey:key(pool),label:"Meteora DAMM v2",inputMint:from,outputMint:to,
    inAmount:String(amount),outAmount:String(out)}}],
  swapInstruction:{
    programId:key(JUPITER),
    data:Buffer.from("bb64facc31c4af1400e1f50500000000d4c98aba01000000320000000000010000006c10270001","hex").toString("base64"),
    accounts:keys.map((k,i)=>({pubkey:String(k),isSigner:i===0,isWritable:[1,2,12,13,14,15,16].includes(i)})),
  }
};
const request = {from,to,amount,slip};
const parse = (v,started=Date.now()) => jupiterRoute(v,request,pair,started);
const best = parse(raw);
assert.equal(best.min,min);
assert.equal(best.impact,.03712);
assert.equal(best.label,"Meteora DAMM v2");
assert.equal(best.via,null);
for (const change of [
  r => r.inputMint=to, r=>r.outputMint=from, r=>r.slippageBps++,
  r => r.inAmount="0", r=>r.outAmount="18446744073709551616", r=>r.otherAmountThreshold=String(min-1n),
  r => r.priceImpactPct="NaN", r=>r.swapInstruction.programId=key(TOKEN),
  r => r.routePlan[0].swapInfo.label="Something else",r=>r.routePlan[0].swapInfo.inAmount="1",
  r => r.routePlan[0].bps--,r=>r.swapInstruction.accounts[14].pubkey=key(payer),
  r => r.swapInstruction.accounts[12].isSigner=true,r=>r.swapInstruction.accounts[2].pubkey=key(payer),
  r => r.swapInstruction.accounts[10].pubkey=key(payer), r=>r.swapInstruction.accounts[9].pubkey=key(TOKEN),
  r => r.tables=[from,to,from,to,from],
  ...[0,8,16,24,26,28,30,34,35,38].map(i=>r=>{
    const d = Buffer.from(r.swapInstruction.data,"base64"); d[i] ^= 1;
    r.swapInstruction.data = d.toString("base64");
  }),
]) {
  const changed = structuredClone(raw);
  change(changed);
  assert.throws(()=>parse(changed));
}

const mint = (program,decimals) => {
  const data = Buffer.alloc(82);
  data[44]=decimals; data[45]=1;
  return {data,owner:program,executable:false};
};
const tokenAccount = (n) => {
  const d = Buffer.alloc(165);
  d.set(output.toBytes(),0); d.set(payer.toBytes(),32); d[108]=1; d.writeBigUInt64LE(n,64);
  return {lamports:2039280,owner:key(TOKEN_2022),executable:false,data:[d.toString("base64"),"base64"]};
};
const mints = [mint(TOKEN,9),mint(TOKEN_2022,6)];
const q = {best,amount,out,min,...pair};
const quoteAccount = {lamports:400000000};
let receipt = min;
let simulated, options;
const connection = {
  getGenesisHash:async()=>V2_GENESIS,
  getMultipleAccountsInfo:async keys => [...mints,quoteAccount,null,null].slice(0,keys.length),
  simulateTransaction:async (tx,c) => {
    simulated=tx;
    options={...c,encoding:"base64"};
    const balance=quoteAccount.lamports-Number(amount)-5000-13000-2039280;
    return {value:{err:null,accounts:[{lamports:balance},null,tokenAccount(receipt)]}};
  },
};
const closed={lamports:0,space:0,owner:"11111111111111111111111111111111",executable:false,data:["","base64"]};
const closeResult=(row,extra=0)=>({...connection,simulateTransaction:async (...args)=>{
  const result=await connection.simulateTransaction(...args);
  result.value.accounts[1]=row;
  result.value.accounts[0].lamports+=extra;
  return result;
}});
await buildJupiter(closeResult(closed),payer,q,20000);
for(const edit of [{space:1},{owner:from},{executable:true},{lamports:1},{data:["AA==","base64"]},{data:["","json"]}]){
  await assert.rejects(buildJupiter(closeResult({...closed,...edit}),payer,q,20000));
}
await assert.rejects(buildJupiter(closeResult(closed,-1),payer,q,20000));
const built=await buildJupiter(connection,payer,q,20000);
assert.equal(built.tx,simulated);
const bytes = tx => Buffer.from(tx.serialize()).toString("base64");
assert(await jupiterPacket([bytes(simulated),options],true));
assert(!await jupiterPacket([bytes(simulated),options],false));
assert(!await jupiterPacket([bytes(simulated),{...options,extra:true}],true));
assert(!await jupiterPacket([bytes(simulated),{...options,accounts:{...options.accounts,addresses:[from,to,to]}}],true));
const instructions = TransactionMessage.decompile(simulated.message).instructions;
const swap = instructions.find(ix=>ix.programId.equals(JUPITER));
const parsed = decodeRoute(swap,payer);
assert.equal(parsed.amount,amount);
assert.equal(parsed.out,min);
assert.equal(parsed.slip,0);
assert(parsed.input.account.equals(ataOf(payer,input,TOKEN)));
assert(parsed.output.account.equals(ataOf(payer,output,TOKEN_2022)));
assert(!swap.keys.some(k=>k.pubkey.equals(PLACEHOLDER)));
const withTransfer = packet(payer,[...instructions,SystemProgram.transfer({fromPubkey:payer,
  toPubkey:address(35),lamports:1})],[],PublicKey.default.toBase58());
assert(!await jupiterPacket([bytes(withTransfer),options],true));
// Simulate Vercel's independent lookup-table read. A substituted address,
// expired table, or a transaction with an extra instruction cannot pass.
const altId = address(71);
const loaded = [output, input, pool, address(29), address(30), parsed.output.account];
const tableData = Buffer.alloc(56+32*loaded.length);
tableData.writeUInt32LE(1,0);
tableData.writeBigUInt64LE((1n<<64n)-1n,4);
loaded.forEach((k,i)=>tableData.set(k.toBytes(),56+i*32));
const altOwner = AddressLookupTableProgram.programId;
const alt = readTables([altId],[{data:tableData,owner:altOwner,executable:false}]);
const versioned = packet(payer,instructions,alt,PublicKey.default.toBase58());
assert.equal(versioned.message.addressTableLookups.length,1);
const resolved=async keys=>{
  assert.deepEqual(keys,[key(altId)]);
  return [{data:[tableData.toString("base64"),"base64"],owner:key(altOwner),executable:false}];
};
assert(await jupiterPacket([bytes(versioned),options],true,resolved));
tableData.set(address(72).toBytes(),56+32*5);
assert(!await jupiterPacket([bytes(versioned),options],true,resolved));
tableData.set(parsed.output.account.toBytes(),56+32*5);
tableData.writeBigUInt64LE(0n,4);
assert(!await jupiterPacket([bytes(versioned),options],true,resolved));
const changed = simulated.serialize();
changed[90] ^= 1;
await assert.rejects(verifyJupiter(simulated,changed),/changed/);
await assert.rejects(verifyJupiter(simulated,simulated.serialize()));
// Phantom recompiles the signed message (its own key and table order) and
// appends Lighthouse guard instructions. Only that may change.
const lighthouse = new TransactionInstruction({programId:new PublicKey("L2TExMFKdjpN9kozasaurPirfHy9P8sbXoAN1qA3S95"),
  keys:[{pubkey:payer,isSigner:false,isWritable:false}],data:Buffer.from([6,4,3,0])});
tableData.writeBigUInt64LE((1n<<64n)-1n,4);
const live = packet(payer,instructions,alt,key(address(90)));
const walletSigned = (tx,edit) => {
  const m = TransactionMessage.decompile(tx.message,{addressLookupTableAccounts:alt});
  const signed = new VersionedTransaction(new TransactionMessage({...m,instructions:edit(m.instructions)}).compileToV0Message(alt));
  signed.sign([wallet]);
  return signed.serialize();
};
const relay = wire => jupiterPacket([Buffer.from(wire).toString("base64"),{encoding:"base64"}],false,resolved);
const plain = walletSigned(live,ixs=>ixs), guarded = walletSigned(live,ixs=>[...ixs,lighthouse,lighthouse]);
assert(!Buffer.from(guarded).subarray(65).equals(Buffer.from(live.message.serialize())));
for (const wire of [plain,guarded]) {
  assert.deepEqual(await verifyJupiter(live,wire),Uint8Array.from(wire));
  assert(await relay(wire));
}
const drain = SystemProgram.transfer({fromPubkey:payer,toPubkey:address(35),lamports:1});
for (const wire of [walletSigned(live,ixs=>[...ixs,lighthouse,drain]),walletSigned(live,ixs=>[lighthouse,...ixs]),
  walletSigned(live,ixs=>[...ixs.slice(0,-1),lighthouse])]) {
  await assert.rejects(verifyJupiter(live,wire),/changed/);
  assert(!await relay(wire));
}
receipt=min-1n;
await assert.rejects(buildJupiter(connection,payer,q,20000));
receipt=min;
await assert.rejects(buildJupiter(connection,payer,{...q,min:min-1n},20000));
await assert.rejects(buildJupiter(connection,payer,{...q,best:parse(raw,Date.now()-31000)},20000));
await assert.rejects(buildJupiter({...connection,getGenesisHash:async()=>"other"},payer,q,20000));

const fetchOriginal = globalThis.fetch;
try {
  let calls=0, dexes;
  globalThis.fetch=async (url,opts)=>{
    calls++;
    const u=new URL(url);dexes=u.searchParams.get("dexes");
    assert.equal(u.origin+u.pathname,"https://api.jup.ag/swap/v2/build");
    assert.equal(u.searchParams.get("taker"),key(PLACEHOLDER));
    assert.equal(opts.redirect,"error");
    return Response.json({...raw,transactionVersion:0,swapMode:"ExactIn",otherInstructions:[],
      addressesByLookupTableAddress:{},setupInstructions:[{data:"ignored"}]});
  };
  const post=async (body,query) => handler({query,method:"POST",headers:{"content-type":"application/json"},body},
    {setHeader(){},status(code){this.code=code;return this},json(value){return [this.code,value]}});
  const body={inputMint:from,outputMint:to,amount:String(amount),slippageBps:slip};
  for (const change of [{amount:"0"},{amount:"-1"},{amount:"18446744073709551616"},{outputMint:from},
    {taker:key(payer)},{url:"another"},{slippageBps:0},{slippageBps:5001},{slippageBps:2.7}])
    assert.equal((await post({...body,...change}))[0],400);
  assert.equal(calls,0);
  assert.deepEqual(await post(body),[200,raw]);
  assert.equal((await post(body,{venue:"custom"}))[0],400);
  assert.deepEqual(await post(body,{venue:"damm"}),[200,raw]);
  assert.equal(dexes,"Meteora DAMM v2");
  globalThis.fetch=async()=>{throw Error("upstream details");};
  assert.deepEqual(await post(body),[502,{error:"Quote unavailable"}]);

  const wait = ms => new Promise(resolve=>setTimeout(resolve,ms));
  let resolveFirst;
  globalThis.fetch=()=>new Promise(resolve=>{resolveFirst=resolve;});
  const routes = createJupiter(()=>{});
  const query={connection,...request,enabled:true,payer};
  assert.equal(routes.read(query).status,"loading");
  await wait(10);
  const active=routes.read(query);
  assert.equal(active.decOut,6);
  assert.equal(routes.peek(connection,from,to).decIn,9);
  assert.equal(routes.peek(connection,to,from).decIn,undefined);
  await wait(420);
  globalThis.fetch=async()=>Response.json(raw);
  routes.read({...query,amount:1n});
  resolveFirst(Response.json(raw));
  await wait(5);
  assert.equal(routes.read({...query,amount:1n}).status,"loading");
  routes.read(query);
  await wait(450);
  assert.equal(routes.read(query).route.out,out);
  assert.equal(routes.read({...query,enabled:false}).status,"idle");
  routes.reset();
  const attempts=[];
  globalThis.fetch=async url=>{
    attempts.push(url);
    return Response.json(url.endsWith("?venue=damm")?raw:{...raw,routePlan:[{swapInfo:{label:"Whirlpool"}}]});
  };
  routes.read(query);
  await wait(10);
  routes.read(query);
  await wait(500);
  assert.equal(routes.read(query).route.label,"Meteora DAMM v2");
  assert.deepEqual(attempts,["/api/jupiter","/api/jupiter?venue=damm"]);
  routes.reset();
} finally { globalThis.fetch=fetchOriginal; }

// SOL → lSOL → v2, with the existing stake-pool and v2 recheck paths.
const lsol=address(36);
const data = Buffer.alloc(512);
data[0]=1;
for (const [offset,k] of [[130,address(37)],[162,lsol],[194,address(38)],[226,TOKEN]]) data.set(k.toBytes(),offset);
data.writeBigUInt64LE(1000000n,258);
data.writeBigUInt64LE(1000000n,266);
const stake=sp.parseStakePool(address(39),data);
const leg = {
  kind:"v2",aToB:true,p:{mintA:lsol,mintB:output,resA:amount*10n,virtA:0n},
  decIn:9,decOut:6,progIn:TOKEN,progOut:TOKEN_2022,out,
  q:{inputFee:0n,onInput:false,total:0n},
};
const [route]=viaStakeV2(from,to,amount,stake,()=>[leg]);
assert.equal(route.mid,99900000n);
assert.equal(route.via,key(lsol));
assert.equal(viaStakeV2(from,to,amount,stake,()=>[{...leg,p:{...leg.p,hooks:true}}]).length,0);
const reader = {getMultipleAccountsInfo:async()=>[{owner:sp.STAKE_POOL_PROGRAM,data},{owner:sp.STAKE_PROGRAM}]};
const second=async (rpc,user,review,priority)=>{
  assert.equal(review.amount,route.mid);
  assert.equal(review.min,min);
  assert.equal(review.best,leg);
  const accounts=[user, ...Array.from({length:6},(_,i)=>address(i+45)),ataOf(user,lsol,TOKEN)];
  const ix=new TransactionInstruction({programId:new PublicKey(V2_PROGRAM),data:Buffer.from([3]),
    keys:accounts.map(pubkey=>({pubkey,isSigner:pubkey.equals(user),isWritable:true}))});
  const tx=new Transaction().add(ComputeBudgetProgram.setComputeUnitLimit({units:300000}),
    ComputeBudgetProgram.setComputeUnitPrice({microLamports:priority}),createAtaIx(user,user,output,TOKEN_2022),ix);
  return {tx,signers:[]};
};
const combined=await buildStakeV2(reader,payer,{best:route,amount,min},20000,stake,second);
assert.equal(combined.tx.instructions.length,6);
assert(combined.tx.instructions[3].programId.equals(sp.STAKE_POOL_PROGRAM));
assert.equal(combined.tx.instructions[3].data[0],25);
assert.equal(combined.tx.instructions[3].data.readBigUInt64LE(1),amount);
assert.equal(combined.tx.instructions[3].data.readBigUInt64LE(9),route.mid);
data.writeBigUInt64LE(1100000n,258);
await assert.rejects(buildStakeV2(reader,payer,{best:route,amount,min},20000,stake,second));

console.log("Jupiter amounts, venue accounts, v0 packet, quote races, simulation bounds and lSOL → v2 passed.");
