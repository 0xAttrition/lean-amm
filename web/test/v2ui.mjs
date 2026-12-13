// Offline browser test. Run with node test/v2ui.mjs from web after installing its
// dependencies. Set BROWSER_DRIVER to playwright-core's ESM entry if needed.
// The release flag changes in a disposable build only. Chromium stays offline,
// reads file URLs, and uses an in-memory account store instead of a transport.
// Nothing signs as the wallet, publishes metadata, or submits a transaction.
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath, pathToFileURL } from "node:url";
import { PublicKey, Transaction } from "@solana/web3.js";
import * as amm from "../src/amm.js";
import { STAKE_POOL_PROGRAM, STAKE_PROGRAM } from "../src/stakepool.js";
import { TRUSTED } from "../src/tokens.js";
import { V2_PROGRAM, V2_UPGRADE_AUTHORITY, V2_GENESIS, V2_BUILD_SIZE, V2_BUILD_SHA256 } from "../src/v2deployment.js";
import { inspectV1 } from "../src/v2wire.js";
import { LSOL, SUPPLY } from "../src/v2launch.js";
import { address, program, examplePool, serialize } from "./accounts.mjs";
import { snapshot } from "./v2-fixture.mjs";
import { wireFixture } from "./v2-wire-fixture.mjs";

const { chromium }=await import(process.env.BROWSER_DRIVER || "playwright");
const web=fileURLToPath(new URL("../",import.meta.url));
const read=path=>readFileSync(path,"utf8");
// A public web checkout need not include a compiled program. In that case
// exercise loader and hash verification on an inert public test pattern.
// Never substitute a pattern for an existing mismatched binary. The separate
// deployment test always requires the matching executable.
const path=join(web,"../build/lean_amm_v2.so"), synthetic=!existsSync(path);
const elf=synthetic?Buffer.alloc(V2_BUILD_SIZE,0xa5):readFileSync(path);
const digest=createHash("sha256").update(elf).digest("hex");
assert(synthetic || digest===V2_BUILD_SHA256,"Local AMM executable differs from the pinned build");
const base="https://fixture.invalid";
const metadata="https://gateway.pinata.cloud/ipfs/bafybei"+"a".repeat(52);
const artwork="https://gateway.pinata.cloud/ipfs/bafkrei"+"b".repeat(52);
const stake=address(40);
const config={program:String(program),api:base+"/backend",rpc:base+"/api/rpc",
  lsol:{mint:String(LSOL),pool:String(stake)}};
function build(tmp) {
  const flag="src/v2deployment.js", before=read(join(web,flag));
  const modules=dirname(dirname(createRequire(import.meta.url).resolve("esbuild/package.json")));
  symlinkSync(modules,join(tmp,"node_modules"),"dir");
  for (const file of ["src","build.mjs","build-v2.mjs","package.json","index.html","guide-body.html",
    "agents-body.html","v2-agents.html","v2-body.html","v2-create.html","v2-dialogs.html","v2-launch.html",
    "guide.css","agents.css","v2.css","style.css","markets.css","discover.css","trading.css","navigation.css","portfolio.css","verification.css","theme.js","logo.svg","lsol.json","lsol.png","shore.svg"])
    cpSync(join(web,file),join(tmp,file),{recursive:true});
  writeFileSync(join(tmp,"config.js"),"window.LEAN_AMM="+JSON.stringify(config));
  assert.match(before,/export const V2_ENABLED = (true|false);/);
  const selected=before.replace("V2_ENABLED = false","V2_ENABLED = true");
  writeFileSync(join(tmp,flag),synthetic?selected.replace(V2_BUILD_SHA256,digest):selected);
  execFileSync(process.execPath,["build.mjs"],{cwd:tmp,stdio:"pipe"});
  assert(read(join(web,flag))===before);
  const dist=join(tmp,"dist");
  assert.match(read(join(dist,"docs.html")),/id="v2-launch"/);
  assert.match(read(join(dist,"agents.html")),/id="v2-tools"/);
  // A file document cannot import modules from a second file in Chromium.
  // Inline the already-built ESM bundle without changing its execution order.
  const page=join(dist,"index.html"), js=read(join(dist,"app.js"));
  const tag='<script type="module" src="app.js"></script>';
  assert(read(page).includes(tag));
  writeFileSync(page,read(page).replace(tag,()=>'<script type="module">'+js.replace(/<\/script/gi,"<\\/script")+"</script>"));
  return pathToFileURL(page).href;
}

const pub=k=>new PublicKey(k), v2=pub(V2_PROGRAM);
const mintFor=s=>pub(Object.keys(TRUSTED).find(m=>TRUSTED[m]===s));
const [sol,usdc,usdt]=["SOL","USDC","USDT"].map(mintFor);
const tokens=Object.fromEntries(Object.entries(TRUSTED).map(([mint,symbol])=>[mint,{
  mint,symbol,name:symbol,verified:true,trusted:true,
  decimals:["SOL","lSOL"].includes(symbol)?9:6,usd:["SOL","lSOL"].includes(symbol)?500:1,
}]));
const pools=[{...examplePool(10,sol,usdc),decA:9,resA:1_000_000_000_000n},
  {...examplePool(20,usdt,usdc),resB:2_000_000_000n}];
const index=JSON.parse(JSON.stringify({tokens,pools},(_,v)=>typeof v==="bigint"?String(v):v));
const unpack=row=>{
  const d=Buffer.alloc(row.length);
  Buffer.from(row.data,"base64").copy(d);
  return d;
};
const named=Object.fromEntries(snapshot.accounts.map(row=>[row.name,pub(row.pubkey)]));
const accounts=new Map(snapshot.accounts.map(row=>[row.pubkey,{owner:pub(row.owner),data:unpack(row)}]));
const get=k=>accounts.get(String(k));
const wallet=pub(get(named.nftAccount).data.subarray(32,64));
function put(k,owner,size,executable=false) {
  const data=Buffer.alloc(size);
  accounts.set(String(k),{owner,data,executable});
  return data;
}
function fixtures() {
  // Wrap the actual local ELF with the same loader headers read by the UI.
  const loader=pub("BPFLoaderUpgradeab1e11111111111111111111111");
  const [pd]=PublicKey.findProgramAddressSync([v2.toBuffer()],loader);
  const p=put(v2,loader,36,true), d=put(pd,loader,45+2*elf.length);
  p.writeUInt32LE(2); p.set(pd.toBytes(),4);
  d.writeUInt32LE(3); d.writeBigUInt64LE(480486410n,4); d[12]=1; d.set(pub(V2_UPGRADE_AUTHORITY).toBytes(),13); d.set(elf,45);
  const s=put(stake,STAKE_POOL_PROGRAM,640);
  s[0]=1; s.set(address(41).toBytes(),130); s.set(LSOL.toBytes(),162); s.set(amm.TOKEN.toBytes(),226);
  s.writeBigUInt64LE(1_000_000_000n,258); s.writeBigUInt64LE(1_000_000_000n,266);
  for (const market of pools) {
    const rows=serialize(market);
    [market.address,market.mintA,market.mintB,market.vaultA,market.vaultB].forEach((k,i)=>accounts.set(String(k),rows[i]));
  }
  for (const mint of [sol,usdc,usdt,LSOL]) {
    const m=put(mint,amm.TOKEN,82);
    m[44]=tokens[mint].decimals; m[45]=1; m.writeBigUInt64LE(SUPPLY,36);
    if (mint.equals(sol)) continue;
    const a=put(amm.ataOf(wallet,mint,amm.TOKEN),amm.TOKEN,165);
    a.set(mint.toBytes()); a.set(wallet.toBytes(),32); a.writeBigUInt64LE(10_000_000_000_000n,64); a[108]=1;
  }
  // Keep the captured LiteSVM reserves, position and accrued fees. Rebind
  // the test pool to a standard SPL pair that also trades on v1.
  const [auth,bump]=amm.authority(v2,named.pool);
  const state=get(named.pool).data;
  get(named.pool).owner=get(named.position).owner=v2;
  state.set([bump,6,6],8); state.set(auth.toBytes(),144);
  state.fill(0,376,384); state.fill(0,424,680);
  for (const [i,mint] of [usdt,usdc].entries()) {
    const vault=get(i?named.vaultB:named.vaultA);
    vault.owner=amm.TOKEN;
    vault.data=vault.data.subarray(0,165);
    vault.data.set(mint.toBytes()); vault.data.set(auth.toBytes(),32);
    state.set(mint.toBytes(),16+i*32);
  }
}
fixtures();
const asAccount=({data,owner,executable=false})=>({owner:String(owner),executable,lamports:5000000,rentEpoch:1,
  data:[data.toString("base64"),"base64"]});
const account=k=>get(k)?asAccount(get(k)):null;
const row=k=>({pubkey:String(k),account:account(k)});
const value=v=>({context:{slot:812},value:v});
// Reuse the verified LiteSVM post-state. The packet has fresh public
// addresses on every run. Keep the recorded economics and metadata except
// for replacing the old example URI with this test's fixed IPFS address.
function replay(packet) {
  const old=inspectV1(Buffer.from(wireFixture.unsigned,"base64")).instructions;
  const ix=packet.instructions, create=ix[14], at=i=>create.keys[i].pubkey;
  const prior=Buffer.from("https://example.invalid/launch"), original=old[2].data;
  const offset=original.indexOf(prior), size=Buffer.alloc(4);
  assert(offset>4 && original.readUInt32LE(offset-4)===prior.length);
  size.writeUInt32LE(metadata.length);
  assert(ix[2].data.equals(Buffer.concat([original.subarray(0,offset-4),size,Buffer.from(metadata),original.subarray(offset+prior.length)])));
  assert(create.data.subarray(2).equals(old[14].data.subarray(2)));
  assert(ix[15].data.equals(old[15].data));
  const rows=wireFixture.accounts.map(a=>({owner:a.owner,data:unpack(a)}));
  const record=rows[8].data, pos=record.indexOf(prior);
  assert(pos>4 && record.readUInt32LE(pos-4)===200);
  record.write(metadata,pos);
  const patch=(i,offset,k)=>rows[i].data.set(at(k).toBytes(),offset);
  rows[1].data[8]=create.data[1];
  for (const [offset,k] of [[16,3],[48,4],[80,5],[112,6],[144,2],[392,0]]) patch(1,offset,k);
  for (const [i,mint,holder] of [[2,3,2],[3,4,2],[6,8,0],[7,3,0]]) {
    patch(i,0,mint); patch(i,32,holder);
  }
  patch(4,8,1); patch(4,40,8); patch(8,1,0); patch(8,33,3);
  return value({err:null,unitsConsumed:wireFixture.units,accounts:rows.map(asAccount)});
}
let svm,ask;
async function startSvm() {
  // Optional local test runner. Only initialize local fixtures and simulate.
  svm=spawn(process.env.V2_UI_LITESVM,[],{stdio:["pipe","pipe","ignore"]});
  const lines=createInterface({input:svm.stdout})[Symbol.asyncIterator]();
  ask=async(...request)=>{
    svm.stdin.write(JSON.stringify(request)+"\n");
    const result=await lines.next();
    assert(!result.done);
    return JSON.parse(result.value);
  };
  await ask("init",String(wallet));
  await ask("launch",String(wallet),String(LSOL));
}
let wrongChain=false, corrupt=false, owns=true, writes=0, simulations=0, uploads=0, reads=0;
const errors=[];
async function simulate([raw,options]) {
  simulations++;
  const packet=inspectV1(Buffer.from(raw,"base64")), ixs=packet.instructions;
  assert(packet.signatures.every(s=>!s.some(Boolean)));
  assert.equal(packet.blockhash,String(PublicKey.default));
  assert.equal(options.sigVerify,false);
  assert.equal(options.replaceRecentBlockhash,true);
  const expected=[3,1,5,6,7,8,9,10].map(i=>String(ixs[14].keys[i].pubkey));
  expected.push(String(ixs[2].keys[0].pubkey));
  assert.deepEqual(options.accounts.addresses,expected);
  const result=svm?await ask("sim1",raw,expected):replay(packet);
  assert(result.value.err===null);
  result.value.logs=null;
  if (corrupt) {
    const mint=result.value.accounts[0];
    const data=Buffer.from(mint.data[0],"base64");
    data.writeBigUInt64LE(SUPPLY-1n,36);
    mint.data[0]=data.toString("base64");
  }
  return result;
}
async function rpc(method,params) {
  reads++;
  switch(method) {
    case "getAccountInfo":return value(account(params[0]));
    case "getMultipleAccounts":return value(params[0].map(account));
    case "getGenesisHash":return wrongChain?String(address(67)):V2_GENESIS;
    case "getProgramAccounts":{
      if (params[0]===String(STAKE_PROGRAM)) return [];
      assert.equal(params[0],V2_PROGRAM);
      const size=params[1].filters[0].dataSize;
      assert([1024,320].includes(size));
      return [row(size===320?named.position:named.pool)];
    }
    case "getTokenAccountsByOwner":return value(owns&&params[2].encoding==="base64"?[row(named.nftAccount)]:[]);
    case "getBalance":return value(12_345_678_901_234);
    case "getEpochInfo":return {absoluteSlot:812,blockHeight:500,epoch:1,slotIndex:20,slotsInEpoch:512};
    case "getMinimumBalanceForRentExemption":return snapshot.rent[params[0]]??3000000;
    case "getLatestBlockhash":return value({blockhash:String(address(70)),lastValidBlockHeight:151});
    case "simulateTransaction":return simulate(params);
    default: if (!method.startsWith("get")) writes++; throw Error("Unexpected method");
  }
}
async function fixture(path,method,body) {
  try {
    if (path==="/api/rpc" && method==="POST") {
      const req=JSON.parse(body);
      return {jsonrpc:"2.0",id:req.id,result:await rpc(req.method,req.params)};
    }
    if (path==="/project" && method==="POST") {
      uploads++;
      return {uri:metadata,image:artwork};
    }
    if (method!=="GET") { writes++; throw Error("Unexpected write"); }
    if (path==="/api/market") return {observed:Date.now(),quotes:{
      [String(sol)]:{usd:100,decimals:9},[String(usdc)]:{usd:.98,decimals:6}
    }};
    if (path==="/backend/pools") return index;
    if (path==="/backend/token-info") return tokens;
    if (path==="/backend/tokens") return Object.values(tokens);
    return {};
  } catch (e) {
    errors.push("fixture "+e.name);
    throw Error("Unexpected local fixture request");
  }
}

let page,context,stage="build",count=0;
const loc=selector=>page.locator(selector);
const show=selector=>loc(selector).first().waitFor({state:"visible"});
const fill=(id,text)=>loc("#"+id).fill(text);
const click=id=>loc("#"+id).click();
const text=id=>loc("#"+id).innerText();
const view=async id=>{
  await page.evaluate(id=>{location.hash=id},id);
  await show("#view-"+id);
};
async function open(browser,url,versions) {
  if (context) await context.close();
  context=await browser.newContext({offline:true,serviceWorkers:"block",viewport:{width:390,height:844},reducedMotion:"reduce"});
  page=await context.newPage();
  page.setDefaultTimeout(6000);
  page.on("pageerror",e=>errors.push(e.name));
  await page.exposeFunction("readFixture",fixture);
  await page.addInitScript(({base,address,bytes,versions,metadata,artwork})=>{
    let project,art;
    window.signedUploads=0;
    window.fetch=async(input,init={})=>{
      const url=new URL(input.url||input,location.href);
      if (url.href==="https://launch.leanclient.app/project" && init.method==="POST") {
        if (!init.headers["x-project-signature"] || init.credentials!=="omit") throw Error();
        const {image,...fields}=JSON.parse(init.body);
        project={...fields,image:artwork};
        art=Uint8Array.from(atob(image.split(",")[1]),c=>c.charCodeAt(0));
        return Response.json(await window.readFixture(url.pathname,init.method,init.body));
      }
      if (url.href===metadata && project) return Response.json(project);
      if (url.href===artwork && art) return new Response(art);
      if (input==="/api/market?feed=prices" && init.credentials==="omit")
        return Response.json(await window.readFixture(url.pathname,"GET"));
      if (url.origin!==base) return new Response("{}",{status:403});
      if(url.pathname==="/api/jupiter" && init.method==="POST" && Object.keys(JSON.parse(init.body)).sort().join() === "amount,inputMint,outputMint,slippageBps") return Response.json({}, {status:404});
      const result=await window.readFixture(url.pathname,init.method||"GET",init.body);
      return Response.json(result);
    };
    const chains=["solana:mainnet"];
    const account={address,publicKey:Uint8Array.from(bytes),chains,features:["solana:signTransaction","solana:signMessage"]};
    window.packets=[];
    const wallet={
      name:"Offline wallet",version:"1.0.0",chains,accounts:[account],
      icon:"data:image/svg+xml,<svg xmlns='http://www.w3.org/2000/svg'/>",
      features:{
        "standard:connect":{version:"1.0.0",connect:async()=>({accounts:[account]})},
        "standard:disconnect":{version:"1.0.0",disconnect:async()=>{}},
        "standard:events":{version:"1.0.0",on:(_,fn)=>{window.changed=fn;return ()=>{};}},
        "solana:signMessage":{version:"1.0.0",signMessage:async ({message})=>{
          if (!new TextDecoder().decode(message).startsWith("Publish this token image")) throw Error();
          window.signedUploads++;
          return [{signedMessage:message,signature:new Uint8Array(64)}];
        }},
        "solana:signTransaction":{version:"1.0.0",supportedTransactionVersions:versions,
          signTransaction:async({transaction})=>{
            window.packets.push(Array.from(transaction));
            throw Error("User rejected");
          }},
      },
    };
    addEventListener("wallet-standard:app-ready",e=>e.detail.register(wallet));
  },{base,metadata,artwork,address:String(wallet),bytes:[...wallet.toBytes()],versions});
  await page.goto(url+"#pools");
  await show("#poolList [data-manage]");
  if (!wrongChain) await show("#poolList [data-vpool]");
}
async function connect() {
  await click("connect");
  await loc("#walletList button").click();
  await show("#connect.on");
}
async function review(button) {
  await click(button);
  await show("#vConfirm");
  assert((await text("vReview")).includes(V2_PROGRAM));
  assert(await loc("#vApprove").isDisabled());
  await loc("#vConsent").check();
}
async function rejected(button="vApprove") {
  const before=await page.evaluate(()=>window.packets.length);
  await click(button);
  await page.waitForFunction(n=>window.packets.length===n+1,before);
  await show(".toast.bad:has-text('Wallet approval was cancelled')");
  await page.waitForFunction(()=>!document.querySelector("#main").inert);
  count++;
  return Buffer.from(await page.evaluate(()=>window.packets.at(-1)));
}
function marketIx(packet,id,tag) {
  const tx=Transaction.from(packet);
  assert(tx.feePayer.equals(wallet));
  assert(tx.signatures[0].signature===null);
  const ixs=tx.instructions.filter(ix=>ix.programId.equals(program)||ix.programId.equals(v2));
  assert.equal(ixs.length,1);
  assert(ixs[0].programId.equals(id));
  assert.equal(ixs[0].data[0],tag);
  return ixs[0];
}
async function launchForm(atomic) {
  await view("launch");
  await click("newToken");
  await show("#lInputs");
  await loc("#lImage").setInputFiles({name:"bad.png",mimeType:"image/png",buffer:Buffer.from("invalid")});
  await show("#lArtNotice:has-text('open this image')");
  assert(await loc("#lGo").isDisabled());
  const buffer=readFileSync(join(web,"lsol.png"));
  if (atomic) {
    await loc("#lDrop").evaluate((el,raw)=>{
      const dataTransfer=new DataTransfer();
      dataTransfer.items.add(new File([Uint8Array.from(atob(raw),c=>c.charCodeAt(0))],"local.png",{type:"image/png"}));
      el.dispatchEvent(new DragEvent("drop",{dataTransfer,bubbles:true,cancelable:true}));
    },buffer.toString("base64"));
  } else await loc("#lImage").setInputFiles({name:"local.png",mimeType:"image/png",buffer});
  await fill("lName","Local launch"); await fill("lSymbol","TEST");
  await fill("lDesc","A local browser fixture.");
  await show("img#lPreview");
  assert.equal(await page.evaluate(()=>window.signedUploads),0);
  assert.equal(await loc("#lLegacyChoice").isVisible(),!atomic);
  assert(await loc("#lLock").isChecked());
  if (!atomic) {
    assert(await loc("#lGo").isDisabled());
    await loc("#lLegacy").check();
  }
  await show("#lGo:enabled");
}
const tmp=mkdtempSync(join(tmpdir(),"lean-v2-ui-"));
let browser;
try {
  const url=build(tmp);
  if (process.env.V2_UI_LITESVM) await startSvm();
  browser=await chromium.launch({args:["--disable-dev-shm-usage","--disable-background-networking","--disk-cache-size=0"]});
  stage="active build";
  await open(browser,url,[1]);
  assert.equal(await text("statNew"),"1");
  assert.equal(await loc("#poolList [data-manage]").count(),2);
  assert.equal(await loc("#poolList [data-vpool]").count(),1);
  assert.equal(await loc("#poolList [data-vpool]").getAttribute("data-vpool"),String(named.pool));
  await connect();
  stage="owned NFT";
  await click("fMine");
  await show("[data-vpool]");
  assert.equal(await loc("#poolList [data-manage]").count(),0);
  await loc("[data-vpool]").click();
  for (const [kind,tag] of [["add",1],["remove",2],["claim",4],["lock",5]]) {
    stage="position "+kind;
    await loc('[data-task="'+kind+'"]').click();
    if (kind==="add") {
      await fill("vaSend","1");
      assert(Number(await loc("#vbSend").inputValue())>4);
    }
    if (kind==="remove") await loc('[data-part="50"]').click();
    if (kind==="lock") await fill("vForever","1");
    await review("vAct");
    const ix=marketIx(await rejected(),v2,tag);
    assert(ix.keys[1].pubkey.equals(named.pool));
    assert(ix.keys.some(k=>k.pubkey.equals(named.position)&&k.isWritable));
  }
  await loc("#vPosition [data-close]").click();
  await click("fAll");
  stage="best direct route v2";
  await loc("[data-vswap]").click();
  await fill("swapIn","1");
  await show("#swapGo:enabled");
  assert(Number(await loc("#swapOut").inputValue())>3.9);
  await click("swapGo");
  await show("#vRiskConsent");
  assert(await loc("#rvGo").isDisabled());
  await loc("#vRiskConsent").check();
  const swap=marketIx(await rejected("rvGo"),v2,3);
  assert(swap.keys[1].pubkey.equals(named.pool));
  stage="best reverse route v1";
  await click("swapFlip"); await fill("swapIn","1");
  await click("swapGo");
  assert(!await loc("#vRiskConsent").isVisible());
  const old=marketIx(await rejected("rvGo"),program,2);
  assert(old.keys.some(k=>k.pubkey.equals(pools[1].address)));

  stage="open v2 pool";
  await view("create"); await click("vB");
  await loc('#pickPopular [data-mint="'+usdc+'"]').click();
  await fill("vAmountA","1"); await fill("vAmountB","4");
  await fill("vFee","0.04"); assert(await loc("#vOpen").isDisabled());
  await fill("vFee","0.3"); await show("#vOpen:enabled");
  await review("vOpen");
  const created=marketIx(await rejected(),v2,0);
  assert(created.keys[3].pubkey.equals(sol)&&created.keys[4].pubkey.equals(usdc));

  stage="atomic launch form";
  await launchForm(true);
  assert.match(await text("lFormat"),/One transaction/);
  await review("lGo");
  assert.match(await text("vConsentText"),/permanent/);
  stage="incorrect simulated supply";
  const prior=await page.evaluate(()=>window.packets.length);
  corrupt=true;
  await click("vApprove");
  await show(".toast.bad:has-text('simulation differs')");
  assert.equal(await page.evaluate(()=>window.packets.length),prior);
  assert.equal(simulations,1);
  corrupt=false;
  stage="atomic launch rejection";
  await review("lGo");
  const packet=await rejected();
  assert(packet.length>1232 && packet.length<=4096);
  const signed=inspectV1(packet);
  assert.equal(signed.instructions.length,16);
  assert.equal(signed.instructions[14].data[0],0);
  assert.equal(signed.instructions[15].data[0],5);
  assert.equal(signed.instructions[5].data.readBigUInt64LE(1),SUPPLY);
  assert(!signed.signatures[0].some(Boolean)&&signed.signatures.slice(1).every(s=>s.some(Boolean)));
  assert.equal(simulations,2);
  assert.equal(uploads,1,"retry should recheck the existing files");
  assert.equal(await page.evaluate(()=>window.signedUploads),1);
  await show("#lInputs");
  assert(!await loc("#lPending").isVisible());
  assert(!await page.evaluate(()=>Object.keys(localStorage).some(k=>k.startsWith("amm.v2.unfinished."))));

  stage="customizable v2 launch price and quote";
  await loc('[data-lquote="USDC"]').click();
  await show("#lModel:visible");
  await fill("lFdv","5000");
  await fill("lSupply","100000000");
  assert.equal(await text("lStartPrice"),"0.00005 USDC");
  assert.equal(await text("lStartValue"),"≈ $4,900");
  assert.equal(await text("lStartReference"),"5,000 USDC");
  for (const [preset,multiple] of [["classic","4×"],["balanced","1.7778×"],["gentle","1.2346×"]]) {
    await loc('[data-shape="'+preset+'"]').click();
    assert.equal(await text("lMultiple"),multiple);
    assert.equal(await text("lStartValue"),"≈ $4,900");
    assert.equal(await text("lStartPrice"),"0.00005 USDC");
  }
  await loc('[data-shape="custom"]').click();
  await fill("lPaid","4000");
  assert.match(await text("lTargetNote"),/50,000,000 tokens/);
  await fill("lPaid","100");
  assert(await loc("#lGo").isDisabled());
  assert(!await loc("#lModel").isVisible());
  await fill("lPaid","4000");
  await loc("#lDecay").check();
  await fill("lStartFee","0.1");
  assert(await loc("#lGo").isDisabled());
  await fill("lStartFee","5");
  await loc("#lLater").check();
  assert(await loc("#lGo").isDisabled());
  await loc("#lLater").uncheck();
  await review("lGo");
  assert((await text("vReview")).includes(String(usdc)));
  assert.match(await text("vReview"),/100,000,000 tokens/);
  assert.match(await text("vReview"),/Starting cap · full supply/);
  assert.match(await text("vReview"),/5% → 0.3%/);
  await page.keyboard.press("Escape");
  await loc('[data-lquote="custom"]').click();
  await fill("lQuoteMint","not-a-mint");
  assert(await loc("#lGo").isDisabled());
  const alt=address(97),quoteData=put(alt,amm.TOKEN,82);
  quoteData[44]=9;quoteData[45]=1;quoteData.writeBigUInt64LE(90000000000n,36);
  if (svm) {
    await ask("launch",String(wallet),String(alt));
    const [row]=await ask("get",[String(alt)]);
    quoteData.set(Buffer.from(row.data,"base64"));
  }
  await fill("lQuoteMint",String(alt));
  await fill("lFdv","50");
  await fill("lPaid","40");
  await show("#lGo:enabled");
  await review("lGo");
  assert((await text("vReview")).includes(String(alt)));
  assert.equal(await text("lStartReference"),"USD quote unavailable");
  assert.match(await text("vReviewRisks"),/Custom quote mint/);
  if(svm) {
    const configured=inspectV1(await rejected());
    const init=configured.instructions[14];
    assert(init.keys[4].pubkey.equals(alt));
    assert.equal(init.data[4],1);
    assert.equal(init.data.readBigUInt64LE(8),50000000n);
    assert.equal(init.data.readBigUInt64LE(16),10n);
    assert.equal(init.data.readBigUInt64LE(24),60n);
    assert.equal(init.data.readBigUInt64LE(32),4700000n);
    assert(init.data.readBigUInt64LE(48)>0n);
    assert.equal(init.data.readBigUInt64LE(64),100000000000000n);
    assert.equal(init.data.readBigUInt64LE(72),0n);
    assert.equal(configured.instructions[5].data.readBigUInt64LE(1),100000000000000n);
    assert.equal(configured.instructions[15].data[0],5);
  } else await page.keyboard.press("Escape");

  stage="legacy wallet and opening position";
  owns=false;
  await open(browser,url,["legacy"]);
  await connect();
  await loc("[data-vpool]").click();
  await show('[data-task="new"]');
  await review("vAct");
  marketIx(await rejected(),v2,8);
  await loc("#vPosition [data-close]").click();
  stage="legacy launch opt-in";
  await launchForm(false);
  await review("lGo");
  assert.match(await text("vReview"),/Initial supply/);
  const legacy=Transaction.from(await rejected());
  assert(legacy.instructions.some(ix=>ix.programId.equals(amm.TOKEN)&&ix.data[0]===20));
  assert(!legacy.instructions.some(ix=>ix.programId.equals(v2)||
    (ix.programId.equals(amm.TOKEN)&&[6,7].includes(ix.data[0]))));
  assert.equal(simulations,svm?3:2);
  assert.equal(uploads,2);
  await show("#lInputs");
  assert(!await loc("#lPending").isVisible());

  stage="preview a hosted IPFS file without publishing";
  await click("lRemove");
  assert(await loc("#lGo").isDisabled());
  await loc("#lHosted summary").click();
  await fill("lUri",metadata);
  await click("lCheckUri");
  await show("img#lPreview");
  assert(await loc("#lName").evaluate(e=>e.readOnly));
  await review("lGo");
  assert((await text("vReview")).includes(metadata));
  await page.keyboard.press("Escape");
  assert.equal(uploads,2);
  assert.equal(await page.evaluate(()=>window.signedUploads),1);

  // Mimic a different, previously confirmed first step. A wrong mint
  // or an already-issued supply must never reach the wallet.
  stage="resume a legacy launch";
  const mint=address(92), empty=put(mint,amm.TOKEN,82);
  empty[0]=1; empty.set(wallet.toBytes(),4); empty[44]=6; empty[45]=1;
  empty.writeBigUInt64LE(1n,36);
  const ata=put(amm.ataOf(wallet,mint,amm.TOKEN),amm.TOKEN,165);
  ata.set(mint.toBytes()); ata.set(wallet.toBytes(),32); ata[108]=1;
  await loc('[data-lquote="USDC"]').click();
  await show("#lModel:visible"); await fill("lFdv","5000"); await fill("lSupply","250000000");
  await loc('[data-shape="balanced"]').click();
  await loc("#lRestore summary").click();
  await fill("lManual",String(mint)); await click("lRecover");
  await show(".toast.bad:has-text('Cannot restore mint')");
  assert(!await loc("#lPending").isVisible());
  assert.equal(await page.evaluate(()=>window.packets.length),2);
  empty.writeBigUInt64LE(0n,36);
  await click("lRecover");
  await show("#lPending");
  assert.equal(await text("lPendingMint"),String(mint));
  await review("lGo");
  assert.match(await text("vConsentText"),/zero priority/);
  const resumed=await rejected();
  assert(resumed.length<=1232);
  const instructions=Transaction.from(resumed).instructions;
  assert.deepEqual(instructions.filter(i=>i.programId.equals(v2)).map(i=>i.data[0]),[0,5]);
  assert(instructions[0].programId.equals(amm.TOKEN)&&instructions[0].keys[0].pubkey.equals(mint));
  assert.equal(instructions[0].data[0],7);
  assert.equal(instructions[0].data.readBigUInt64LE(1),250000000000000n);
  const legacyPool=instructions.find(i=>i.programId.equals(v2)&&i.data[0]===0);
  assert(legacyPool.keys[4].pubkey.equals(usdc));
  assert.equal(legacyPool.data.readBigUInt64LE(48),250000000000000n);
  assert.equal(legacyPool.data.readBigUInt64LE(56),10000000000n);
  assert.equal(legacyPool.data.readBigUInt64LE(72),0n);
  assert(instructions[1].programId.equals(amm.TOKEN)&&instructions[1].data.equals(Buffer.from([6,0,0])));
  assert(await loc("#lPending").isVisible());
  assert.equal(uploads,2);

  stage="wrong cluster";
  wrongChain=true;
  await open(browser,url,["legacy"]);
  await show("#vPoolState");
  assert.equal(await loc("[data-vpool]").count(),0);
  assert.equal(await loc("[data-manage]").count(),2);
  await view("create"); assert(await loc("#vOpen").isDisabled());
  await view("launch"); await click("newToken");
  assert.match(await text("lNote"),/paused/);
  assert.equal(count,svm?12:11);
  assert.equal(writes,0);
  assert.deepEqual(errors,[]);
  console.log("V2 offline UI passed with "+(synthetic?"synthetic loader data":"the pinned build")+", "+count+" rejected wallet requests, "+simulations+
    (svm?" LiteSVM simulations":" simulation replays")+", zero submissions");
} catch (error) {
  // Do not dump page content, wallet packets or request bodies on failure.
  console.error("V2 UI failed at "+stage+" ("+error.name+"). RPC reads "+reads+
    ", simulations "+simulations+", fixture or page errors "+errors.length+", writes "+writes);
  process.exitCode=1;
} finally {
  svm?.stdin.end();
  await browser?.close();
  rmSync(tmp,{recursive:true,force:true});
}
