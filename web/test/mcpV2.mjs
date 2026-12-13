// Local fixtures only. The v1 suite checks that a disabled flag hides every v2 tool.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { test as runTest } from "node:test";
import { runInNewContext } from "node:vm";
import { PublicKey, SYSVAR_CLOCK_PUBKEY } from "@solana/web3.js";
import { V2_ENABLED, V2_PROGRAM, V2_UPGRADE_AUTHORITY, V2_GENESIS, V2_BUILD_SHA256, v2AccountScan, v2PageCall } from "../src/v2deployment.js";
import { TOKEN, TOKEN_2022, WSOL, ataOf, authority } from "../src/amm.js";
import { USDC, LSOL } from "../src/v2accounts.js";
import { ammTools, handleMcp, PROGRAM } from "../src/mcp.js";
import { JUPITER, PLACEHOLDER } from "../src/routePacket.js";
// A test-only endpoint distinguishes the website's restricted v2 reader from the v1 relay.
// The HTTP tests intercept fetch before any read.
const stub = "https://reader.invalid/amm";
process.env.HELIUS_RPC_URL = stub;
const { default: handler } = await import("../api/mcp.js");
const { readV2ForTools } = await import("../api/rpc.js");

const test = V2_ENABLED ? runTest : runTest.skip;
const elf = V2_ENABLED ? readFileSync(process.env.LEAN_AMM_V2_TEST_ELF || new URL("../../build/lean_amm_v2.so", import.meta.url)) : null;
if (elf) assert.equal(createHash("sha256").update(elf).digest("hex"), V2_BUILD_SHA256);

const key = label => new PublicKey(createHash("sha256").update(label).digest());
const name = k => k.toBase58();
const put = (d, offset, k) => k.toBuffer().copy(d, offset);
const account = (owner, d, executable = false) => ({ owner: name(owner), executable, data: [d.toString("base64"), "base64"] });
const program = new PublicKey(V2_PROGRAM), loader = new PublicKey("BPFLoaderUpgradeab1e11111111111111111111111");
const [programData] = PublicKey.findProgramAddressSync([program.toBuffer()], loader);
const clockOwner = new PublicKey("Sysvar1111111111111111111111111111111111111");
let wallet = key("public wallet");
while (!PublicKey.isOnCurve(wallet.toBytes())) wallet = key(name(wallet));

function fixture({ sideA = 0, sideB = 0, native = false, id = "v2" } = {}) {
  const k = label => key(id + label);
  const address = k("pool"), [auth, bump] = authority(program, address);
  const a = native ? WSOL : k("A"), b = k("B"), va = k("vault A"), vb = k("vault B");
  const pa = sideA ? TOKEN_2022 : TOKEN, pb = sideB ? TOKEN_2022 : TOKEN;
  const x = ataOf(wallet, a, pa), y = ataOf(wallet, b, pb);
  const clock = Buffer.alloc(40);
  clock.writeBigUInt64LE(451n, 0); clock.writeBigUInt64LE(9n, 16); clock.writeBigInt64LE(1800000000n, 32);
  const p = Buffer.alloc(1024);
  p.write("LEANAMM2"); p[8] = bump; p[9] = native ? 9 : 6; p[10] = 6;
  put(p, 16, a); put(p, 48, b); put(p, 80, va); put(p, 112, vb); put(p, 144, auth);
  p.writeBigUInt64LE(1000000n, 176); p.writeBigUInt64LE(2000000n, 184);
  p.writeBigUInt64LE(1000000n, 208); p.writeBigUInt64LE(7n, 256); p.writeBigUInt64LE(11n, 264);
  p.writeBigUInt64LE(3n, 272); p.writeBigUInt64LE(4n, 280);
  p.writeBigUInt64LE(3000000n, 288); p.writeBigUInt64LE(1n, 384);
  if (sideA) p.writeUInt32LE(2 ** sideA, 376);
  if (sideB) p.writeUInt32LE(2 ** sideB, 380);
  function mint(decimals, type) {
    const length = type === 1 ? 108 : type === 14 ? 64 : 0;
    const d = Buffer.alloc(type ? 170 + length : 82);
    d[44] = decimals; d[45] = 1;
    if (type) {
      d[165] = 1; d.writeUInt16LE(type, 166); d.writeUInt16LE(length, 168);
      if (type === 1) {
        put(d, 170, k("fee authority"));
        for (const [offset, epoch, rate] of [[242, 8n, 100], [260, 11n, 250]]) {
          d.writeBigUInt64LE(epoch, offset); d.writeBigUInt64LE(5000n, offset + 8); d.writeUInt16LE(rate, offset + 16);
        }
      }
      if (type === 14) put(d, 202, k("hook"));
    }
    return d;
  }
  function balance(mint, owner, amount, ext = 0) {
    const d = Buffer.alloc(ext === 1 ? 178 : 165);
    put(d, 0, mint); put(d, 32, owner); d.writeBigUInt64LE(amount, 64); d[108] = 1;
    if (mint.equals(WSOL)) d.writeUInt32LE(1, 109);
    if (ext === 1) { d[165] = 2; d.writeUInt16LE(2, 166); d.writeUInt16LE(8, 168); }
    return d;
  }
  const ma = mint(p[9], sideA), mb = mint(6, sideB);
  const av = balance(a, auth, 1000010n, sideA), bv = balance(b, auth, 2000015n, sideB);
  const ax = balance(a, wallet, 100000n), by = balance(b, wallet, 100000n);
  const reference = Buffer.alloc(36), data = Buffer.alloc(45 + 2 * elf.length);
  reference.writeUInt32LE(2, 0); put(reference, 4, programData);
  data.writeUInt32LE(3, 0); data.writeBigUInt64LE(400n, 4); data[12] = 1;
  put(data, 13, new PublicKey(V2_UPGRADE_AUTHORITY)); elf.copy(data, 45);
  const records = () => new Map([
    [V2_PROGRAM, account(loader, reference, true)], [name(programData), account(loader, data)],
    [name(address), account(program, p)], [name(SYSVAR_CLOCK_PUBKEY), account(clockOwner, clock)],
    [name(a), account(pa, ma)], [name(b), account(pb, mb)], [name(va), account(pa, av)], [name(vb), account(pb, bv)],
    [name(x), account(pa, ax)], [name(y), account(pb, by)],
  ]);
  const quote = { pool: name(address), input_mint: name(a), amount_in: "10000", slippage_bps: 50 };
  return { p, a, b, va, vb, auth, address, x, y, clock, ma, mb, av, bv, ax, by, reference, data, records, quote };
}

function relay(first = fixture(), ...others) {
  const list = [first, ...others];
  const calls = [];
  const options = { genesis: V2_GENESIS, amend: () => {} };
  async function rpc(method, params) {
    calls.push({ method, params });
    if (method === "getGenesisHash") {
      assert.deepEqual(params, []);
      return options.genesis;
    }
    if (method === "getMinimumBalanceForRentExemption") {
      assert.deepEqual(params, [165, { commitment: "confirmed" }]);
      return 2039280;
    }
    if (method === "getBalance") {
      assert.deepEqual(params,[name(wallet), { commitment:"finalized" }]);
      return { context:{slot:412}, value:options.native ?? 0 };
    }
    if (method === "getTokenAccountsByOwner") {
      const id = params[1]?.programId;
      assert([name(TOKEN),name(TOKEN_2022)].includes(id));
      assert.deepEqual(params,[name(wallet), {programId:id}, {encoding:"jsonParsed",commitment:"finalized"}]);
      return options.accounts ? options.accounts(id) : { context:{slot:413}, value:[] };
    }
    if (method === "getProgramAccounts") {
      assert(v2AccountScan(params));
      if (params[1].filters[0].dataSize === 320) return options.positions ?? [];
      return list.map(f => ({ pubkey: name(f.address), account: account(program, f.p) }));
    }
    assert.equal(method, "getMultipleAccounts");
    const [keys, config] = params;
    assert.equal(config.encoding, "base64");
    if (config.commitment === "finalized") assert.deepEqual(keys, [V2_PROGRAM, name(programData)]);
    else {
      assert.equal(config.commitment, "confirmed");
      assert(config.minContextSlot >= 410);
    }
    const records = new Map(list.flatMap(f => [...f.records()]));
    const slot = config.commitment === "finalized" ? 410 : keys.length === 1 ? Math.max(450, config.minContextSlot) : 451;
    const answer = { context: { slot }, value: keys.map(k => records.get(k) ?? null) };
    options.amend(answer, keys);
    return answer;
  }
  return { first, rpc, calls, options, tools: ammTools(rpc) };
}

async function result(r, name, args = {}) {
  const answer = await r.tools.call(name, args);
  assert(!answer.isError, answer.content[0].text);
  return JSON.parse(answer.content[0].text);
}
async function fails(r, name, args = {}, pattern = /./) {
  const answer = await r.tools.call(name, args);
  assert.equal(answer.isError, true);
  assert.match(answer.content[0].text, pattern);
  assert.doesNotMatch(answer.content[0].text, /do-not-echo|:\/\//);
}
function buildArgs(q) {
  return { pool: q.pool, input_mint: q.input_mint, amount_in: q.amount_in, minimum_out: q.minimum_out,
    quote_slot: q.slot, review_sha256: q.review_sha256, wallet: name(wallet) };
}
const inspect = f => ({ pool: f.quote.pool });
const preview = "preview_v2_launch";
const launch = f => ({ quote_mint: name(f.a), supply: "1000000000000000", starting_fdv: "5000000000",
  opening_fee_ppb: "3000000", curve: "balanced" });

const portfolio = "get_wallet_portfolio", owner = name(wallet);
function tokenRow(label, mint, amount, decimals=6, state="initialized", token=TOKEN) {
  return { pubkey:name(key(label)), account:{ owner:name(token), executable:false,
    data:{ parsed:{ type:"account", info:{ mint:name(mint), owner, state, tokenAmount:{amount, decimals} } } } } };
}

function inventory(count=1, poolCount=1) {
  const pools=Array.from({length:poolCount}, (_,i)=>fixture({id:"inventory"+i}));
  const r=relay(...pools), records=new Map(), holdings=[], positions=[], assets=[];
  for (let i=0;i<count;i++) {
    const f=pools[i%pools.length], position=key("position"+i), mint=key("asset"+i);
    const holder=tokenRow("holder"+i,mint,"1",0), pos=Buffer.alloc(320), token=Buffer.alloc(165), nft=Buffer.alloc(82);
    pos.write("LEANPOS2"); put(pos,8,f.address); put(pos,40,mint);
    pos.writeBigUInt64LE(1000n,72);
    if (!i) pos.writeBigUInt64LE(2n,176);
    put(token,0,mint); put(token,32,wallet); token.writeBigUInt64LE(1n,64); token[108]=1;
    nft.writeBigUInt64LE(1n,36); nft[45]=1;
    holdings.push(holder);
    positions.push({pubkey:name(position),account:account(program,pos)});
    records.set(name(position),()=>account(program,pos));
    records.set(holder.pubkey,()=>account(TOKEN,token));
    records.set(name(mint),()=>account(TOKEN,nft));
    assets.push({holder, mint, pos, token, nft, position});
  }
  r.options.accounts = id => ({ context:{slot:414}, value:id===name(TOKEN)?holdings:[] });
  r.options.positions = positions;
  r.options.amend = (response, keys) => {
    keys.forEach((k,i)=>{ if (records.has(k)) response.value[i]=records.get(k)(); });
  };
  return { ...r, assets, holdings };
}

test("portfolio validates arguments and program identity before reading wallet data",async()=>{
  const r=relay();
  for(const bad of [{},{owner:"1".repeat(33)},{owner,network:"other"},{owner,limit:0},{owner,limit:101},
    {owner,limit:1.5},{owner,limit:"2"}]) await fails(r,portfolio,bad);
  assert.equal(r.calls.length,0);
  r.options.genesis="do-not-echo";
  await fails(r,portfolio,{owner},/verify/);
  r.options.genesis=V2_GENESIS;
  r.first.data[45]^=1;
  await fails(r,portfolio,{owner},/verify/);
  assert(!r.calls.some(c=>c.method==="getBalance"||c.method==="getTokenAccountsByOwner"));
});

test("portfolio aggregates independent finalized reads, keeps frozen tokens and checks the ownership snapshot",async()=>{
  const r=inventory(), f=r.first, a=r.assets[0];
  r.options.native=123456789;
  r.holdings.push(tokenRow("one",f.a,"9007199254740993"),tokenRow("two",f.a,"7",6,"frozen"));
  r.options.accounts=id=>id===name(TOKEN) ? {context:{slot:414},value:r.holdings} :
    {context:{slot:415},value:[tokenRow("three",f.b,"654",9,"initialized",TOKEN_2022)]};
  const p=await result(r,portfolio,{owner});
  assert.equal(p.owner,owner); assert.equal(p.cluster,"mainnet-beta"); assert.equal(p.nativeLamports,"123456789");
  assert.deepEqual(p.slots,{native:412,spl:414,token2022:415});
  assert.deepEqual(p.issues,[]); assert(!p.truncated);
  assert.equal(p.tokens.length,3);
  assert.deepEqual(p.tokens.find(t=>t.mint===name(f.a)), {mint:name(f.a),amount:"9007199254741000",frozen:"7",decimals:6});
  assert.deepEqual(p.tokens.find(t=>t.mint===name(f.b)), {mint:name(f.b),amount:"654",frozen:"0",decimals:9});
  assert.deepEqual(p.positions,[{pool:name(f.address),mint:name(a.mint),position:name(a.position),nftAccount:a.holder.pubkey,
    mintA:name(f.a),mintB:name(f.b),slot:451,available:"1000",vesting:"0",permanent:"0",feeA:"2",feeB:"0"}]);
  const scan=r.calls.find(c=>c.method==="getProgramAccounts");
  assert.deepEqual(scan.params[1].filters[2],{memcmp:{offset:40,bytes:name(a.mint)}});
  assert.equal(r.calls.at(-1).params[0].length,9);
  assert.equal(r.calls.at(-1).params[1].minContextSlot,414);
  const cut=await result(r,portfolio,{owner,limit:1});
  assert(cut.truncated); assert.equal(cut.tokens.length,1); assert.equal(cut.positions.length,1);
});

test("portfolio ignores duplicate and malformed token rows, suppresses upstream text and exposes missing balances",async()=>{
  const r=relay(), f=r.first, good=tokenRow("good",f.a,"18");
  const wrong=tokenRow("foreign",f.a,"22"); wrong.account.data.parsed.info.owner=name(key("other"));
  r.options.native=Number.MAX_SAFE_INTEGER+1;
  r.options.accounts=id=>{
    if(id!==name(TOKEN)) throw Error("do-not-echo");
    return {context:{slot:413},value:[good,good,wrong,null,tokenRow("bad",f.a,"18446744073709551616"),
      tokenRow("bad2",f.a,"15",6,"invalid"),tokenRow("mint",f.b,"2"),tokenRow("mint2",f.b,"3",4)]};
  };
  const p=await result(r,portfolio,{owner});
  assert.equal(p.nativeLamports,null);
  assert.deepEqual(p.tokens,[{mint:name(f.a),amount:"18",decimals:6,frozen:"0"}]);
  assert.equal(p.slots.token2022,null);
  assert(p.issues.length>=4); assert.doesNotMatch(JSON.stringify(p),/do-not-echo/);
  r.options.accounts=()=>({context:{slot:409},value:[good]});
  const stale=await result(r,portfolio,{owner});
  assert.equal(stale.tokens.length,0); assert(stale.issues.some(s=>s.includes("stale")));
  assert(!r.calls.some(c=>c.method==="getProgramAccounts"));
});

test("portfolio omits transferred, forged and stale positions and withholds inconsistent fee estimates",async()=>{
  for(const change of [
    (r,a)=>put(a.token,32,key("other")), (r,a)=>a.token[108]=2,
    (r,a)=>a.nft.writeBigUInt64LE(2n,36), (r,a)=>a.nft.writeUInt32LE(1,0),
    (r,a)=>put(a.pos,40,key("other")), (r,a)=>r.options.positions[0].account.owner=PROGRAM,
    (r,a)=>r.options.amend=(out,keys)=>{ if(keys.length>2) out.context.slot=413; },
    (r,a)=>r.options.amend=(out,keys)=>{ if(keys.length>2) throw Error("do-not-echo"); },
  ]) {
    const r=inventory(); change(r,r.assets[0]);
    const p=await result(r,portfolio,{owner});
    assert.equal(p.positions.length,0); assert.equal(p.tokens.length,1); assert(p.issues.length);
    assert.doesNotMatch(JSON.stringify(p),/do-not-echo/);
  }
  const r=inventory(); r.assets[0].pos.writeBigUInt64LE(1234567n,176);
  const p=await result(r,portfolio,{owner});
  assert.equal(p.positions[0].feeA,null); assert(p.issues.some(s=>s.includes("estimates")));
});

test("portfolio bounds snapshots and scans even for 100 positions across multiple pools",async()=>{
  for (const [count,pools,limit,expected,truncated] of [[31,1,undefined,30,true],[100,7,100,100,false],[20,20,100,19,true]]) {
    const r=inventory(count,pools), p=await result(r,portfolio,limit?{owner,limit}:{owner});
    assert.deepEqual(p.issues,[]);
    assert.equal(p.tokens.length, Math.min(count,limit??30));
    assert.equal(p.positions.length,expected); assert.equal(p.truncated,truncated);
    assert.equal(r.calls.filter(c=>c.method==="getProgramAccounts").length,2);
    const calls=r.calls.filter(c=>c.method==="getMultipleAccounts");
    assert(calls.length<=6 && calls.every(c=>c.params[0].length<=96));
  }
});

test("agent discovery, verified token controls, creation times and pool previews", async () => {
  const f=fixture(), other=fixture({id:"older"}), r=relay(f,other);
  const history=async()=>({from:100,through:300,gaps:1,opened:[
    {pool:name(other.address),time:110},{pool:name(f.address),time:225},
    {pool:name(key("missing")),time:240},
  ]});
  r.tools=ammTools(r.rpc,r.rpc,{history});
  const info=await result(r,"about");
  assert.deepEqual(info.projects.map(p=>p.name),["lean-amm","lean-launch","lean-proofs"]);
  const mint=await result(r,"get_token",{mint:name(f.a)});
  assert.equal(mint.decimals,6);
  assert.equal(mint.supply,"0");
  assert.equal(mint.token_program,name(TOKEN));
  const pairs=await result(r,"list_new_pairs",{});
  assert.equal(pairs.count,2);
  assert.deepEqual(pairs.pairs.map(p=>p.pool),[name(f.address),name(other.address)]);
  assert.equal(pairs.history.gaps,1);
  const args={mint_a:name(f.a),mint_b:name(f.b),send_a:"1000000",send_b:"2000000",opening_fee_ppb:"3000000"};
  const opened=await result(r,"preview_v2_pool",{...args,adjustable:true});
  assert.equal(opened.reserve_a,args.send_a);
  assert.equal(opened.liquidity,"1414213");
  assert(opened.adjustable && opened.preview_only && !opened.instruction);
  await fails(r,"preview_v2_pool",{...args,compound_bps:1},/compounding/);
  await fails(r,"preview_v2_pool",{...args,adjustable:"true"});
  await fails(r,"get_token",{mint:name(f.va)});
  r.options.genesis="wrong";
  await fails(r,"get_token",{mint:name(f.a)},/verify/);
  await fails(r,"list_new_pairs",{},/verify/);
});

test("direct and two-pool quotes produce one ordered, bounded instruction sequence", async () => {
  const f=fixture({id:"left"}), g=fixture({id:"right"});
  put(g.p,16,f.b); put(g.av,0,f.b);
  const r=relay(f,g);
  r.tools=ammTools(r.rpc,r.rpc,{jupiter:async()=>{throw Error("do-not-echo");}});
  const args={input_mint:name(f.a),output_mint:name(g.b),amount_in:"10000",slippage_bps:50};
  const report=await result(r,"quote_route",args);
  assert.equal(report.jupiter,"unavailable");
  assert(!JSON.stringify(report).includes("do-not-echo"));
  assert.equal(report.compared,1);
  const [hop]=report.routes;
  assert.equal(hop.via_mint,name(f.b));
  assert.equal(hop.legs[0].minimum_out,hop.legs[1].amount_in);
  const build={...hop.build_args,wallet:name(wallet)};
  const tx=await result(r,"build_route",build);
  assert.equal(tx.instructions.length,2);
  assert(tx.atomic && !tx.signature);
  const [a,b]=tx.instructions.map(i=>Buffer.from(i.data_base64,"base64"));
  assert.equal(a.readBigUInt64LE(2),10000n);
  assert.equal(a.readBigUInt64LE(10),b.readBigUInt64LE(2));
  assert.equal(b.readBigUInt64LE(10),BigInt(hop.minimum_out));
  assert.equal(tx.instructions[0].accounts[8].pubkey,tx.instructions[1].accounts[7].pubkey);
  await fails(r,"build_route",{...build,minimum_out:"1"},/review/i);
  await fails(r,"build_route",{...build,quote_slot:1},/expired/);
  await fails(r,"build_route",{...build,amount_mid:"1"});
  const direct=await result(r,"quote_route",{...args,output_mint:name(f.b),venue:"lean"});
  const single=await result(r,"build_route",{...direct.routes[0].build_args,wallet:name(wallet)});
  const q=await result(r,"quote_v2_swap",f.quote);
  const one=await result(r,"build_v2_swap",buildArgs(q));
  assert.deepEqual(single.instructions,[one.instruction]);
  f.ax.writeBigUInt64LE(1n,64);
  await fails(r,"build_route",build,/Insufficient/);
  f.ax.writeBigUInt64LE(100000n,64); g.p.writeBigUInt64LE(3000001n,288);
  await fails(r,"build_route",build,/review/i);
  const ext=fixture({sideA:1}), chain=relay(ext);
  const tax=await result(chain,"quote_route",{...args,input_mint:name(ext.a),output_mint:name(ext.b),venue:"lean"});
  assert.equal(tax.routes[0].build_args,null);
  assert.equal(tax.routes[0].legs[0].input_transfer_fee,"100");
});

test("external quotes use the checked Jupiter instruction and never supply build arguments", async () => {
  const f=fixture({native:true}), r=relay(f);
  const damm="cpamdpZCGKUy5JxQXB4dcpGPiikHawvSWAd6mEn1sGG";
  const src=ataOf(PLACEHOLDER,f.a,TOKEN),dst=ataOf(PLACEHOLDER,f.b,TOKEN);
  const keys=[PLACEHOLDER,src,dst,f.a,f.b,TOKEN,TOKEN,JUPITER,
    "D8cy77BBepLMngZx6ZukaTff5hCt1HrWyKk3Hnd9oitf",JUPITER,
    damm,key("authority"),key("market"),src,dst,f.va,f.vb,f.b,f.a,PLACEHOLDER,
    TOKEN,TOKEN,damm,key("events"),damm,JUPITER];
  const inputMint=name(f.a),outputMint=name(f.b),inAmount="100000000",outAmount="7424625108";
  const raw={inputMint,outputMint,inAmount,outAmount,slippageBps:50,otherAmountThreshold:"7387501983",
    priceImpactPct:"0.03712",tables:[],routePlan:[{bps:10000,swapInfo:{ammKey:name(keys[12]),
      label:"Meteora DAMM v2",inputMint,outputMint,inAmount,outAmount}}],
    swapInstruction:{programId:name(JUPITER),
      data:Buffer.from("bb64facc31c4af1400e1f50500000000d4c98aba01000000320000000000010000006c10270001","hex").toString("base64"),
      accounts:keys.map((k,i)=>({pubkey:String(k),isSigner:i===0,isWritable:[1,2,12,13,14,15,16].includes(i)}))}};
  r.tools=ammTools(r.rpc,r.rpc,{jupiter:async body=>{
    assert.deepEqual(body,{inputMint,outputMint,amount:inAmount,slippageBps:50});
    return raw;
  }});
  const args={input_mint:inputMint,output_mint:outputMint,amount_in:inAmount,slippage_bps:50,venue:"jupiter"};
  const q=await result(r,"quote_route",args);
  assert.equal(q.jupiter,"quoted");
  assert.equal(q.routes[0].amount_out,outAmount);
  assert.equal(q.routes[0].build_args,null);
  assert(!JSON.stringify(q).includes("swapInstruction"));
  raw.swapInstruction.accounts[14].pubkey=name(wallet);
  const changed=await result(r,"quote_route",args);
  assert.equal(changed.jupiter,"unavailable");
  assert.equal(changed.routes.length,0);
});

test("existing position add, remove and claim verify the NFT, balances and exact reviewed action", async () => {
  const f=fixture(), r=relay(f), position=key("position"), nft=key("nft"), holder=key("holder");
  const pos=Buffer.alloc(320), token=Buffer.alloc(165);
  pos.write("LEANPOS2"); put(pos,8,f.address); put(pos,40,nft);
  pos.writeBigUInt64LE(100000n,72); pos.writeBigUInt64LE(2n,176);
  put(token,0,nft);put(token,32,wallet);token.writeBigUInt64LE(1n,64);token[108]=1;
  r.options.amend=(answer,keys)=>{
    keys.forEach((k,i)=>{
      if (k===name(position)) answer.value[i]=account(program,pos);
      if (k===name(holder)) answer.value[i]=account(TOKEN,token);
    });
  };
  const args={pool:name(f.address),position:name(position)};
  const p=await result(r,"get_v2_position",args);
  assert.equal(p.nft_mint,name(nft)); assert.equal(p.available,"100000");
  assert(!p.ownership_checked);
  for (const [action,fields,op] of [
    ["add",{send_a:"1000",send_b:"2000",slippage_bps:50},1],
    ["remove",{liquidity:"1000",slippage_bps:50},2],
    ["claim",{},4],
  ]) {
    const q=await result(r,"quote_v2_liquidity",{...args,action,...fields});
    const build={...q.build_args,wallet:name(wallet),nft_account:name(holder)};
    const receipt=await result(r,"build_v2_liquidity",build);
    assert(receipt.ownership_checked);
    const ix=receipt.instruction,data=Buffer.from(ix.data_base64,"base64");
    assert.equal(ix.program_id,V2_PROGRAM);
    assert.equal(ix.accounts[3].pubkey,name(position));
    assert.equal(ix.accounts[4].pubkey,name(holder));
    assert.equal(data[0],op);
    assert.equal(data.length,op===4 ? 3 : 27);
    if (op===1) assert.equal(data.readBigUInt64LE(17),995n);
    if (op===2) assert.equal(data.readBigUInt64LE(17),1990n);
    await fails(r,"build_v2_liquidity",{...build,review_sha256:"0".repeat(64)},/review/i);
    put(token,32,key("moved"));
    await fails(r,"build_v2_liquidity",build);
    put(token,32,wallet);
  }
  await fails(r,"quote_v2_liquidity",{...args,action:"remove",liquidity:"100001",slippage_bps:50},/unlocked/);
  await fails(r,"quote_v2_liquidity",{...args,action:"claim",send_a:"0"});
  put(pos,8,key("other pool"));
  await fails(r,"get_v2_position",args,/pool/);
});

test("the enabled interface keeps v1 and v2 separate and rejects malformed input before any reads", async () => {
  const r = relay(), q = r.first.quote;
  const about = await result(r, "about");
  assert.equal(about.program, PROGRAM);
  assert.equal(about.v2.program, V2_PROGRAM);
  assert.deepEqual(r.tools.list().map(t => t.name), ["about", "list_pools", "get_pool", "quote_swap", "build_swap", ...about.v2.tools]);
  assert(r.tools.list().every(t => t.annotations.readOnlyHint && t.inputSchema.additionalProperties === false));
  for (const patch of [{ rpc: "do-not-echo" }, { program: PROGRAM }, { amount_in: "001" }, { amount_in: 4 },
    { amount_in: "18446744073709551616" }, { slippage_bps: -1 }, { slippage_bps: 5001 }, { pool: "bad" }]) {
    await fails(r, "quote_v2_swap", { ...q, ...patch });
  }
  await fails(r, "list_v2_pools", { limit: 20 });
  await fails(r, "list_v2_pools", { other_mint: q.input_mint });
  await fails(r, "build_v2_swap", { ...buildArgs({ ...q, slot: 451, minimum_out: "1" }), review_sha256: "bad" });
  assert.equal(r.calls.length, 0);
});

test("a verified freeze removes the upgrade authority without disabling reads or unsigned swaps", async () => {
  const f = fixture(), r = relay(f);
  const before = await result(r, "get_v2_pool", inspect(f));
  assert.equal(before.program_frozen, false);
  assert.equal(before.upgrade_authority, V2_UPGRADE_AUTHORITY);
  f.data[12] = 0;
  const pool = await result(r, "get_v2_pool", inspect(f));
  assert.equal(pool.program_frozen, true);
  assert.equal(pool.upgrade_authority, null);
  assert.equal(pool.program_sha256, V2_BUILD_SHA256);
  f.data.fill(0, 13, 45);
  const q = await result(r, "quote_v2_swap", f.quote);
  assert.equal(q.program_frozen, true);
  assert.equal(q.upgrade_authority, null);
  const built = await result(r, "build_v2_swap", buildArgs(q));
  assert.equal(built.program_frozen, true);
  assert.equal(built.upgrade_authority, null);
  f.data[45] ^= 1;
  await fails(r, "build_v2_swap", buildArgs(q), /verify/);
});

test("the finalized genesis, authority, loader and ELF must match on every v2 read", async () => {
  const r = relay();
  r.options.genesis = "do-not-echo";
  await fails(r, "list_v2_pools", {}, /verify/);
  assert.equal(r.calls.length, 1);
  for (const change of [f => f.data[45] ^= 1, f => f.data[45 + elf.length] = 1, f => f.data[13] ^= 1, f => f.data[12] = 2,
    f => { f.data[12] = 0; f.data[45 + elf.length] = 1; },
    f => { f.data[12] = 0; f.reference[4] ^= 1; },
    f => f.reference[4] ^= 1, f => f.data.writeBigUInt64LE(411n, 4)]) {
    const f = fixture(), r = relay(f);
    change(f);
    await fails(r, "get_v2_pool", inspect(f), /verify/);
    assert.equal(r.calls.length, 2);
  }
  await fails({ tools: ammTools(async () => { throw Error("do-not-echo"); }) }, "get_v2_pool", inspect(r.first), /verify/);
});

test("pool pages use the exact scan filter, bounded pagination and one confirmed clock", async () => {
  const a = fixture(), b = fixture({ id: "second" }), r = relay(a, b);
  const first = await result(r, "list_v2_pools", { limit: 1 });
  const second = await result(r, "list_v2_pools", { after: first.next_after });
  assert.equal(first.count, 1); assert.equal(first.slot, 451); assert.equal(first.next_after, first.pools[0].pool);
  assert.equal(second.count, 1); assert.equal(second.next_after, null);
  assert(first.pools[0].pool < second.pools[0].pool);
  const filtered = await result(r, "list_v2_pools", { mint: name(b.b), other_mint: name(b.a) });
  assert.equal(filtered.pools[0].pool, name(b.address));
  assert.equal((await result(r, "list_v2_pools", { mint: name(key("absent")) })).slot, null);
  const rows = Array.from({ length: 20 }, (_, i) => fixture({ id: String(i) }));
  const wide = relay(...rows), page = await result(wide, "list_v2_pools", { limit: 19 });
  assert.equal(page.count, 19); assert.equal(wide.calls.at(-1).params[0].length, 96);
});

test("quoted reserves, fee split, payout, net minimum and instruction match both directions", async () => {
  for (const reverse of [false, true]) {
    const f = fixture(), r = relay(f);
    if (reverse) { f.p[11] = 2; f.p.writeUInt16LE(2500, 328); f.quote.input_mint = name(f.b); }
    const pool = await result(r, "get_v2_pool", inspect(f));
    assert.equal(pool.program_sha256, V2_BUILD_SHA256); assert.equal(pool.verified_slot, 410);
    assert.equal(pool.deployment_slot, "400"); assert.equal(pool.slot, 451);
    assert.equal(pool.reserve_a, "1000000"); assert.equal(pool.vault_balance_a, "1000010");
    assert.equal(pool.lp_owed_a, "7"); assert.equal(pool.protocol_owed_a, "3");
    const q = await result(r, "quote_v2_swap", f.quote);
    assert.equal(pool.review_sha256, q.review_sha256);
    assert.equal(q.fee_side, reverse ? "input" : "output");
    assert.equal(q.fee_mint, name(f.b));
    assert.equal(q.pool_fee, reverse ? "30" : "60");
    assert.equal(q.protocol_fee, reverse ? "15" : "30");
    assert.equal(q.compounded, reverse ? "3" : "0");
    assert.equal(q.lp_fee_owed, reverse ? "12" : "30");
    const received = reverse ? 9970n * 1000000n / 2009970n : 19741n;
    assert.equal(q.amount_out, String(received));
    assert.equal(q.minimum_out, String(received * 9950n / 10000n));
    const built = await result(r, "build_v2_swap", buildArgs(q));
    const ix = built.instruction, data = Buffer.from(ix.data_base64, "base64");
    const order = reverse ? [f.b, f.a, f.vb, f.va, f.y, f.x] : [f.a, f.b, f.va, f.vb, f.x, f.y];
    assert.equal(ix.program_id, V2_PROGRAM);
    assert.deepEqual(ix.accounts.map(k => k.pubkey), [wallet, f.address, f.auth, ...order, TOKEN, TOKEN].map(name));
    assert.deepEqual(ix.accounts.map(k => k.is_signer), ix.accounts.map((_, i) => i === 0));
    assert.deepEqual(ix.accounts.map(k => k.is_writable), ix.accounts.map((_, i) => [0,1,5,6,7,8].includes(i)));
    assert(v2PageCall(data, Buffer.from([0,1,2,3,4,5,6,7,8,9,9]), 11, 1));
    assert.equal(data[1], Number(reverse)); assert.equal(data.readBigUInt64LE(2), 10000n);
    assert.equal(data.readBigUInt64LE(10), BigInt(q.minimum_out));
    assert.equal(r.calls.at(-1).params[1].minContextSlot, 451);
    assert.equal(r.calls.at(-1).params[0].length, 8);
    await fails(r, "build_v2_swap", { ...buildArgs(q), minimum_out: String(received + 1n) }, /minimum/);
  }
});

test("Token-2022 uses the clock epoch, distinct transfer taxes, virtual pricing and the real payout limit", async () => {
  const f = fixture({ sideA: 1, sideB: 1 }), r = relay(f);
  f.p.writeBigUInt64LE(10000n, 192);
  const q = await result(r, "quote_v2_swap", f.quote);
  const gross = 9900n * 2000000n / 1019900n;
  const sent = gross - (gross * 3n + 999n) / 1000n;
  assert.equal(q.input_transfer_fee, "100"); assert.equal(q.vault_input, "9900");
  assert.equal(q.vault_output, String(sent));
  assert.equal(q.output_transfer_fee, String((sent + 99n) / 100n));
  assert.equal(q.amount_out, String(sent - (sent + 99n) / 100n));
  assert.equal(q.token_b.transfer_fee.bps, 100); assert.equal(q.token_a.upcoming_fee.bps, 250);
  await fails(r, "build_v2_swap", buildArgs(q), /classic SPL/);
  f.clock.writeBigUInt64LE(11n, 16);
  const updated = await result(r, "quote_v2_swap", f.quote);
  assert.equal(updated.input_transfer_fee, "250"); assert.notEqual(updated.review_sha256, q.review_sha256);
  f.p.writeBigUInt64LE(1n, 184); f.p.writeBigUInt64LE(2000000n, 200);
  await fails(r, "quote_v2_swap", f.quote, /real reserves/);
});

test("one-sided launches accept real funding without treating a virtual balance as spendable", async () => {
  const f = fixture(), r = relay(f);
  for (const offset of [184, 264, 280]) f.p.writeBigUInt64LE(0n, offset);
  f.p.writeBigUInt64LE(1200000n, 200);
  f.bv.writeBigUInt64LE(0n, 64);
  const pool = await result(r, "get_v2_pool", inspect(f));
  assert.equal(pool.reserve_b, "0"); assert.equal(pool.vault_balance_b, "0"); assert.equal(pool.virtual_b, "1200000");
  await fails(r, "quote_v2_swap", f.quote, /real reserves/);
  const q = await result(r, "quote_v2_swap", { ...f.quote, input_mint: name(f.b) });
  const gross = 10000n * 1000000n / 1210000n;
  assert.equal(q.amount_out, String(gross - (gross * 3n + 999n) / 1000n));
});

test("scheduled and dynamic fees use the confirmed clock and changing settings require fresh review", async () => {
  const f = fixture(), r = relay(f);
  f.p[14] = 1; f.p[15] = 1;
  f.p.writeBigUInt64LE(10n, 296); f.p.writeBigUInt64LE(20n, 304); f.p.writeBigUInt64LE(10000n, 312);
  f.p.writeBigUInt64LE(251n, 320); f.p.writeUInt16LE(1, 330); f.p.writeUInt16LE(10, 332);
  f.p.writeUInt32LE(250000, 336); f.p.writeUInt32LE(1000000, 340); f.p.writeBigUInt64LE(100000n, 352);
  const q = await result(r, "quote_v2_swap", f.quote);
  assert.equal(q.fee_rate_ppb, "3000000"); // 3,000,000 - 10 × 10,000 + 100,000
  assert.equal(q.protocol_rate_ppb, "1500000");
  f.p.writeUInt32LE(2000000, 340);
  const current = await result(r, "quote_v2_swap", f.quote);
  assert.equal(current.fee_rate_ppb, "3100000");
  assert.notEqual(current.review_sha256, q.review_sha256);
  await fails(r, "build_v2_swap", buildArgs(q), /changed/);
});

test("unsupported hooks, inactive pools and vault deficits remain inspectable but cannot quote", async () => {
  for (const [f, change, match] of [
    [fixture({ sideB: 14 }), () => {}, /hooks/],
    [fixture(), f => f.p.writeBigUInt64LE(452n, 320), /opened/],
    [fixture(), f => f.av.writeBigUInt64LE(1000009n, 64), /holds less/],
    [fixture(), f => f.av[108] = 2, /frozen/],
    [fixture(), f => f.p.writeBigUInt64LE(0n, 208), /liquidity/],
  ]) {
    const r = relay(f);
    change(f);
    const pool = await result(r, "get_v2_pool", inspect(f));
    assert.match(pool.quote_blocked, match); assert.equal(pool.builder_eligible, false);
    await fails(r, "quote_v2_swap", f.quote, match);
    if (f.mb.length > 82) assert.equal(r.calls.length, 8);
  }
});

test("stale clock, moved accounts, invalid owners, malformed data and restricted wallets stop the build", async () => {
  const f = fixture(), r = relay(f), q = await result(r, "quote_v2_swap", f.quote);
  for (const amend of [
    (out, keys) => { if (keys.length === 8) out.context.slot = 449; },
    (out, keys) => { if (keys.length === 8) out.context.slot = 452; },
    (out, keys) => { if (keys.length === 8) out.value[0].owner = PROGRAM; },
    (out, keys) => { if (keys.length === 8) out.value[6] = null; },
    (out, keys) => { if (keys.length === 8) out.value[7].data = ["do-not-echo", "base64"]; },
    (out, keys) => { if (keys.length === 8) out.value[3].executable = true; },
    (out, keys) => { if (keys.length === 8) { const moved = Buffer.from(f.p); put(moved, 80, key("other")); out.value[0] = account(program, moved); } },
  ]) {
    r.options.amend = amend;
    await fails(r, "build_v2_swap", buildArgs(q));
  }
  for (const change of [f => f.ax[108] = 2, f => f.ax.writeUInt32LE(1, 72), f => f.by.writeUInt32LE(1, 129),
    f => f.ax.writeBigUInt64LE(1n, 64), f => f.by.writeBigUInt64LE((1n << 64n) - 1n, 64),
    f => put(f.ax, 32, key("other")), f => put(f.by, 0, f.a)]) {
    const fresh = fixture(); change(fresh);
    await fails(relay(fresh), "build_v2_swap", buildArgs(q));
  }
  r.options.amend = () => {};
  f.ma.writeUInt32LE(1, 46); put(f.ma, 50, key("freeze"));
  await fails(r, "build_v2_swap", buildArgs(q), /changed/);
  await fails(r, "build_v2_swap", { ...buildArgs(q), quote_slot: 452 });
});

test("launch previews use the confirmed quote mint and independent opening buys with exact amounts", async () => {
  const f = fixture(), r = relay(f);
  f.ma[0] = 1; put(f.ma, 4, key("issue"));
  f.ma[46] = 1; put(f.ma, 50, key("freeze"));
  const schema = r.tools.list().find(t => t.name === preview).inputSchema;
  assert.deepEqual(schema.required, Object.keys(launch(f)));
  assert.deepEqual(schema.properties.curve.enum, ["classic", "balanced", "gentle", "custom"]);
  const supply = 9007199254740993n, fdv = 5000000000n;
  for (const [curve, va] of [["classic", 0n], ["balanced", supply], ["gentle", 4n*supply], ["custom", 1n]]) {
    const args = { ...launch(f), curve, supply: String(supply), ...(curve === "custom" ? { virtual_a: "1" } : {}) };
    const q = await result(r, preview, args);
    const a = supply + va, b = (fdv*a + supply - 1n) / supply;
    assert.equal(q.preview_only, true);
    assert.equal(q.program_sha256, V2_BUILD_SHA256);
    assert.equal(q.quote_token.mint, args.quote_mint);
    assert.equal(q.quote_token.mint_authority, name(key("issue")));
    assert.equal(q.quote_token.freeze_authority, name(key("freeze")));
    assert.match(q.warnings.join(" "), /Custom quote mint.*can mint more.*can freeze/);
    assert.equal(q.slot, 451); assert.equal(q.clock.unix_time, "1800000000");
    assert.equal(q.base_decimals, 6); assert.equal(q.quote_token.decimals, 6);
    assert.equal(q.reserve_a, args.supply); assert.equal(q.reserve_b, "0");
    assert.equal(q.virtual_a, String(va)); assert.equal(q.virtual_b, String(b));
    assert.equal(q.opening_fdv_floor, args.starting_fdv);
    assert.equal(q.opening_protocol_rate_ppb, "1500000");
    assert.equal(q.final_fee_ppb, args.opening_fee_ppb); assert.equal(q.schedule, 0);
    assert.equal(q.activation_unix, "0"); assert.equal(q.target, null);
    assert.equal(q.instruction, undefined); assert.equal(q.pool, undefined);
    assert.deepEqual(q.samples.map(s => s.target_share_bps), [1000, 2500, 5000, 7500, 9000]);
    for (const s of q.samples) {
      const paid = BigInt(s.amount_in), net = paid * 997n / 1000n, protocol = (paid * 15n + 9999n) / 10000n;
      const sold = a * net / (b + net);
      assert(paid >= BigInt(q.min_amount_in) && paid <= BigInt(q.max_amount_in));
      assert.equal(s.amount_out, String(sold)); assert(s.sold_bps >= s.target_share_bps);
      assert.equal(s.pool_fee, String(paid-net)); assert.equal(s.protocol_fee, String(protocol));
      assert.equal(s.lp_fee, String(paid-net-protocol));
      assert.equal(s.reserve_a_after, String(supply-sold)); assert.equal(s.reserve_b_after, String(net));
      assert.equal(s.fdv_after_floor, String((b+net)*supply/(a-sold)));
      const less = (paid-1n) * 997n / 1000n;
      assert(a*less/(b+less)*10000n < BigInt(s.target_share_bps)*supply);
    }
    assert.deepEqual(r.calls.splice(0).map(c => [c.method, c.params[0]]),
      [["getGenesisHash", undefined], ["getMultipleAccounts", [V2_PROGRAM, name(programData)]],
        ["getMultipleAccounts", [args.quote_mint, name(SYSVAR_CLOCK_PUBKEY)]]]);
  }
});

test("custom targets and timed linear fees return the actual opening receipt and schedule", async () => {
  const f = fixture({ native: true }), r = relay(f);
  const args = { ...launch(f), curve: "custom", target_spend: "4000000000", target_share_bps: 5000,
    activation_unix: "1802678400", final_fee_ppb: "500000", steps: 10, interval_seconds: "60" };
  const q = await result(r, preview, args);
  assert.equal(q.quote_token.decimals, 9); assert.equal(q.fee_mint, name(WSOL));
  assert.equal(q.activation_unix, args.activation_unix); assert.equal(q.schedule, 1);
  assert.equal(q.steps, 10); assert.equal(q.interval_seconds, "60");
  assert.equal(q.reduction_ppb, "250000"); assert.equal(q.final_fee_ppb, "500000");
  assert.equal(q.target.amount_in, args.target_spend); assert.equal(q.target.pool_fee, "12000000");
  assert.equal(q.target.amount_out, "500000000000000"); assert.equal(q.target.target_share_bps, 5000);
  assert.equal(q.target.reserve_b_after, "3988000000");
  assert(BigInt(q.virtual_a) > 0n && BigInt(q.virtual_a) < BigInt(args.supply));
  const flat = await result(r, preview, { ...launch(f), curve: "custom", virtual_a: q.virtual_a });
  assert.equal(flat.virtual_b, q.virtual_b); assert.deepEqual(flat.samples, q.samples);
  const zero = await result(r, preview, { ...launch(f), curve: "custom", virtual_a: "0", activation_unix: "0" });
  assert.equal(zero.virtual_b, args.starting_fdv);
});

test("launch input rejects malformed units, curve combinations and fee schedules before reads", async () => {
  const f = fixture(), r = relay(f), args = launch(f);
  for (const patch of [
    { quote_mint: "bad" }, { supply: 1000000 }, { supply: "1" }, { starting_fdv: "0" }, { starting_fdv: "2.3" },
    { supply: "18446744073709551616" }, { opening_fee_ppb: "499999" }, { opening_fee_ppb: "890000001" },
    { wallet: name(wallet) }, { program: V2_PROGRAM }, { curve: "do-not-echo" }, { virtual_a: "0" }, { curve: "custom" },
    { curve: "custom", virtual_a: "-1" }, { curve: "custom", virtual_a: "00" }, { curve: "custom", virtual_a: 0 },
    { curve: "custom", target_spend: "1" }, { curve: "custom", target_share_bps: 50 },
    { curve: "custom", virtual_a: "1", target_share_bps: 5, target_spend: "1" },
    { curve: "custom", target_share_bps: 10000, target_spend: "1" }, { activation_unix: "01" },
    { final_fee_ppb: "500000" }, { steps: 3 }, { interval_seconds: "60" },
    ...[{ steps: 0 }, { steps: 3 }, { steps: 65536 }, { final_fee_ppb: "3000000" }, { final_fee_ppb: "1" },
      { interval_seconds: "18446744073709551615" }].map(o => ({ final_fee_ppb: "500000", steps: 10, interval_seconds: "60", ...o })),
  ]) await fails(r, preview, { ...args, ...patch });
  assert.equal(r.calls.length, 0);
});

test("launch previews reject unrealistic targets, stale clocks, bad pins and unsupported mints", async () => {
  const f = fixture(), r = relay(f), args = launch(f);
  for (const [patch, problem] of [
    [{ activation_unix: "1799999999" }, /31 days/], [{ activation_unix: "1802678401" }, /31 days/],
    [{ supply: "18446744073709551615" }, /supply/i], [{ starting_fdv: "18446744073709551615" }, /FDV/],
    [{ supply: "2", starting_fdv: "2" }, /liquidity/],
    [{ curve: "custom", target_share_bps: 5000, target_spend: "2" }, /Increase the spend/],
    [{ curve: "custom", target_share_bps: 5000, target_spend: "9999999999" }, /more than the target/],
  ]) await fails(r, preview, { ...args, ...patch }, problem);
  const ext = fixture({ sideA: 1 });
  await fails(relay(ext), preview, launch(ext), /classic SPL/);
  for (const amend of [
    out => out.context.slot = 400, out => out.context.slot = 452,
    out => out.value[1].executable = true, out => out.value[1].owner = name(TOKEN),
    out => out.value[0] = null, out => out.value[0].owner = V2_PROGRAM,
    out => out.value[0].executable = true, () => { throw Error("do-not-echo"); },
  ]) {
    r.options.amend = (out, keys) => { if (keys[1] === name(SYSVAR_CLOCK_PUBKEY)) amend(out); };
    await fails(r, preview, args);
  }
  r.options.amend = (out, keys) => { if (keys[1] === name(SYSVAR_CLOCK_PUBKEY)) out.value[0] = account(TOKEN, f.ma); };
  await fails(r, preview, { ...args, quote_mint: name(LSOL) }, /decimals/);
  f.ma[45] = 0;
  await fails(r, preview, args, /classic SPL/);
  f.data[45] ^= 1;
  await fails(r, preview, args, /verify/);
});

test("HTTP uses only the fixed read allowlist, including wrapped SOL rent", async () => {
  const f = fixture({ native: true }), r = relay(f);
  const original = globalThis.fetch;
  globalThis.fetch = async (url, opts) => {
    assert(String(url) === stub, "v2 must use the website RPC"); assert.equal(opts.method, "POST"); assert.equal(opts.redirect, "error");
    const { method, params } = JSON.parse(opts.body);
    const value = await r.rpc(method, params);
    return Response.json({ jsonrpc: "2.0", id: 1, result: value });
  };
  try {
    const req = { method: "POST", headers: { "content-type": "application/json" }, body: {
      jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "quote_v2_swap", arguments: f.quote },
    } };
    let result;
    const res = { setHeader() {}, status(code) { assert.equal(code, 200); return this; }, json(v) { result = v.result; } };
    await handler(req, res);
    assert.equal(result.isError, undefined);
    assert.equal(JSON.parse(result.content[0].text).input_mint, name(WSOL));
    assert.deepEqual(r.calls.map(c => c.method), ["getGenesisHash", "getMultipleAccounts", "getMultipleAccounts",
      "getMultipleAccounts", "getMinimumBalanceForRentExemption"]);
    req.body.params = { name: preview, arguments: launch(f) };
    await handler(req, res);
    assert.equal(result.isError, undefined);
    assert.equal(JSON.parse(result.content[0].text).quote_mint, name(WSOL));
    assert.deepEqual(r.calls.slice(5).map(c => c.method), ["getGenesisHash", "getMultipleAccounts", "getMultipleAccounts"]);
    req.body.params = { name: "list_v2_pools", arguments: { limit: 2 } };
    await handler(req, res);
    assert.equal(result.isError, undefined);
    assert.equal(JSON.parse(result.content[0].text).count, 1);
    assert(r.calls.some(c => c.method === "getProgramAccounts"));
    req.body.params = { name: portfolio, arguments: { owner } };
    await handler(req, res);
    assert.equal(result.isError, undefined);
    const inventory = JSON.parse(result.content[0].text);
    assert.equal(inventory.nativeLamports, "0");
    assert.deepEqual(inventory.issues, []);
    assert.deepEqual(inventory.tokens, []); assert.deepEqual(inventory.positions, []);
    assert.deepEqual(r.calls.slice(-5).map(c=>c.method),
      ["getGenesisHash","getMultipleAccounts","getBalance","getTokenAccountsByOwner","getTokenAccountsByOwner"]);
    globalThis.fetch = async () => { throw Error("do-not-echo"); };
    await handler(req, res);
    assert.equal(result.isError, true); assert.doesNotMatch(JSON.stringify(result), /do-not-echo/);
  } finally { globalThis.fetch = original; }
});

test("v2 reader refuses writes, broad scans, invalid inputs and untrusted upstream replies", async () => {
  const req = { headers: { "x-real-ip": "fixture-reader" } };
  const original = globalThis.fetch;
  let count = 0;
  globalThis.fetch = async () => { count++; throw Error("do-not-echo"); };
  const config = { encoding: "base64", commitment: "confirmed" };
  const filter = { programId:name(TOKEN) }, options = { encoding:"jsonParsed", commitment:"finalized" };
  try {
    for (const [method, params] of [
      ["sendTransaction", []], ["simulateTransaction", []], ["getGenesisHash", [1]],
      ["getBalance", [owner]], ["getBalance", [owner, {commitment:"confirmed"}]],
      ["getBalance", ["1".repeat(33), {commitment:"finalized"}]],
      ["getBalance", [owner, options]], ["getBalance", [owner, {commitment:"finalized"}, {}]],
      ["getTokenAccountsByOwner", [owner, filter]],
      ["getTokenAccountsByOwner", ["1".repeat(33), filter, options]],
      ["getTokenAccountsByOwner", [owner, {programId:V2_PROGRAM}, options]],
      ["getTokenAccountsByOwner", [owner, {mint:V2_PROGRAM}, options]],
      ["getTokenAccountsByOwner", [owner, {...filter,mint:V2_PROGRAM}, options]],
      ["getTokenAccountsByOwner", [owner, filter, {...options, encoding:"base64"}]],
      ["getTokenAccountsByOwner", [owner, filter, {...options, commitment:"confirmed"}]],
      ["getTokenAccountsByOwner", [owner, filter, {...options, dataSlice:{}}]],
      ["getTokenAccountsByOwner", [owner, filter, options, {}]],
      ["getProgramAccounts", [V2_PROGRAM, {}]], ["getProgramAccounts", [PROGRAM, {}]],
      ["getMinimumBalanceForRentExemption", [164, { commitment: "confirmed" }]],
      ["getMultipleAccounts", [Array(97).fill(V2_PROGRAM), config]],
      ["getMultipleAccounts", [["bad"], config]],
      ["getMultipleAccounts", [[V2_PROGRAM], { ...config, commitment: "processed" }]],
      ["getMultipleAccounts", [[V2_PROGRAM], { ...config, minContextSlot: -1 }]],
      ["getMultipleAccounts", [[V2_PROGRAM], { ...config, url: "do-not-echo" }]],
    ]) await assert.rejects(() => readV2ForTools(req, method, params), /^Error: Read unavailable$/);
    assert.equal(count, 0);
    for (const response of [
      () => Response.json({ id: 2, jsonrpc: "2.0", result: V2_GENESIS }),
      () => Response.json({ id: 1, jsonrpc: "2.0", error: { message: "do-not-echo" } }),
      () => new Response("do-not-echo", { status: 503 }),
      () => new Response("do-not-echo"),
      () => new Response(new Uint8Array((4 << 20) + 1)),
      () => { throw Error("do-not-echo"); },
    ]) {
      globalThis.fetch = response;
      await assert.rejects(() => readV2ForTools(req, "getGenesisHash", []), /^Error: Read unavailable$/);
    }
    globalThis.fetch = async () => Response.json({ id: 1, jsonrpc: "2.0", result: V2_GENESIS });
    const limited = { headers: { "x-real-ip": "limited-client" } };
    for (let i = 0; i < 240; i++) assert.equal(await readV2ForTools(limited, "getGenesisHash", []), V2_GENESIS);
    await assert.rejects(() => readV2ForTools(limited, "getGenesisHash", []), /^Error: Read unavailable$/);
    assert.equal(await readV2ForTools(req, "getGenesisHash", []), V2_GENESIS);
  } finally { globalThis.fetch = original; }
});

test("the published launch example, optional target and fee schedule replay on the local stub", async () => {
  const html = readFileSync(new URL("../v2-agents.html", import.meta.url), "utf8");
  const section = html.match(/<section id="v2-launch-preview">([\s\S]*?)<\/section>/)[1];
  const msg = JSON.parse(section.match(/--data '([^']+)'/)[1]);
  const f = fixture(), r = relay(f);
  r.options.amend = (out, keys) => {
    if (keys[0] === name(USDC)) out.value[0] = account(TOKEN, f.ma);
  };
  const first = await handleMcp(r.tools, msg);
  assert.equal(first.result.isError, undefined);
  const q = JSON.parse(first.result.content[0].text);
  assert.equal(q.quote_mint, name(USDC)); assert.equal(q.opening_price, "0.000005");
  assert.equal(q.curve, "balanced"); assert.equal(q.virtual_b, "10000000000");
  assert.equal(q.warnings.some(w => w.includes("Custom quote")), false);
  const extras = [...section.matchAll(/<code>("[a-z_]+": [0-9"]+)<\/code>/g)].map(m => m[1]);
  Object.assign(msg.params.arguments, { curve: "custom" }, JSON.parse("{" + extras.join(",") + "}"));
  const second = await handleMcp(r.tools, msg);
  assert.equal(second.result.isError, undefined);
  const custom = JSON.parse(second.result.content[0].text);
  assert.equal(custom.target.amount_in, "4000000000");
  assert.equal(custom.target.sold_bps, 5000);
  assert.equal(custom.steps, 10); assert.equal(custom.reduction_ppb, "250000");
  assert.equal(custom.interval_seconds, "60");
});

test("the published read-only Node example verifies the quote against a local stub", async () => {
  const html = readFileSync(new URL("../v2-agents.html", import.meta.url), "utf8");
  const example = html.match(/<pre><code>import assert from "node:assert\/strict";([\s\S]*?)<\/code>/)[1]
    .replaceAll("&lt;", "<").replaceAll("&gt;", ">").replaceAll("&amp;", "&");
  const f = fixture({ sideB: 1 }), r = relay(f);
  const calls = [];
  let output;
  await runInNewContext("(async () => {" + example + "})()", {
    process: { argv: ["node", "compare.mjs", name(f.address), name(f.a), name(f.b), "10000"] },
    assert, AbortSignal, console: { log: x => { output = x; } },
    async fetch(url, options) {
      assert.equal(url, "https://amm.leanclient.app/mcp");
      const message = JSON.parse(options.body);
      if (message.method === "tools/call") calls.push(message.params.name);
      const reply = await handleMcp(r.tools, message);
      return { ok: true, json: async () => reply };
    },
  });
  assert.deepEqual(calls, ["get_v2_pool", "quote_v2_swap"]);
  assert.equal(output.minimum_out, String((19741n - 198n) * 9950n / 10000n));
});
