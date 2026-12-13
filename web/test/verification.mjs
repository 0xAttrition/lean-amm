// Offline public account fixtures. No network access, signing or account scans.
// Optional real release check via LEAN_AMM_V2_TEST_ELF. Pass --browser to
// exercise the panels in Chromium with a synthetic, in-memory mainnet reader.
import assert from "node:assert/strict";
import {existsSync,readFileSync} from "node:fs";
import {fileURLToPath} from "node:url";
import {PublicKey} from "@solana/web3.js";
import {snapshot} from "./v2-fixture.mjs";
import {address,examplePool,program,serialize} from "./accounts.mjs";
import {authority} from "../src/amm.js";
import {V2_PROGRAM,V2_GENESIS,V2_UPGRADE_AUTHORITY,V2_BUILD_SIZE} from "../src/v2deployment.js";
import {readChecks,renderChecks,nameCollisions,lockedShare} from "../src/verification.js";
import {LEAN} from "../src/tokens.js";

const key=v=>new PublicKey(v), v2=key(V2_PROGRAM), loader=key("BPFLoaderUpgradeab1e11111111111111111111111");
const pd=id=>PublicKey.findProgramAddressSync([id.toBuffer()],loader)[0];
const elfPath=process.env.LEAN_AMM_V2_TEST_ELF||new URL("../../build/lean_amm_v2.so",import.meta.url);
const real=existsSync(elfPath);
assert(!process.env.LEAN_AMM_V2_TEST_ELF||real);
const elf=real?readFileSync(elfPath):Buffer.alloc(V2_BUILD_SIZE);
if(!real)elf.writeUInt32LE(0x464c457f);
const ids=Object.fromEntries(snapshot.accounts.map(row=>[row.name,key(row.pubkey)]));
const accounts=new Map(snapshot.accounts.map(row=>{
  const data=Buffer.alloc(row.length);Buffer.from(row.data,"base64").copy(data);
  return [row.pubkey,{owner:key(row.owner),executable:false,data}];
}));
const get=k=>accounts.get(String(k));
const [auth,bump]=authority(v2,ids.pool);
const state=get(ids.pool).data;
get(ids.pool).owner=get(ids.position).owner=v2;
state[8]=bump;state.set(auth.toBytes(),144);
for(const vault of [ids.vaultA,ids.vaultB])get(vault).data.set(auth.toBytes(),32);
const clock=get(ids.clock).data;
clock.writeBigUInt64LE(550000000n);clock.writeBigInt64LE(BigInt(Math.floor(Date.now()/1000)),32);
function executable(id) {
  const program=Buffer.alloc(36),data=Buffer.alloc(45+2*elf.length);
  program.writeUInt32LE(2);program.set(pd(id).toBytes(),4);
  data.writeUInt32LE(3);data.writeBigUInt64LE(480486410n,4);data[12]=1;
  data.set(key(V2_UPGRADE_AUTHORITY).toBytes(),13);data.set(elf,45);
  accounts.set(String(id),{owner:loader,data:program,executable:true});
  accounts.set(String(pd(id)),{owner:loader,data,executable:false});
  return data;
}
const deployment=executable(v2);
const pool={version:2,program:v2,address:ids.pool,mintA:ids.mintA,mintB:ids.mintB,vaultA:ids.vaultA,vaultB:ids.vaultB};
const position={address:ids.position,nft:key(get(ids.position).data.subarray(40,72))};
let queries=0;
const reader={getGenesisHash:async()=>V2_GENESIS,getMultipleAccountsInfo:async(keys,commitment)=>{
  queries++;assert.equal(commitment,"finalized");assert(keys.length<=9);
  return keys.map(k=>get(k)||null);
}};
const ctx={pool,position,legacyProgram:program,connection:()=>reader};
const first=await readChecks(ctx);
assert.equal(queries,1);
assert.equal(first.slot,550000000n);
assert.equal(first.program.frozen,false);
assert.equal(String(first.program.authority),V2_UPGRADE_AUTHORITY);
assert.equal(first.matched,real);
assert.equal(first.pool.impaired,false);
assert.equal(first.mints[0].authorities.freeze.toBase58().length>30,true);
assert.equal(first.mints[1].authorities.freeze,null);
assert(first.position.available>0n);
const body=renderChecks(ctx,first);
for(const text of ["Upgradeable","Token-2022","Minting on","Selected position","source-split-cap","source-conservation","compiled-swap-covered"])
  assert(body.includes(text),text);
assert.equal(body.includes("Selected rules"),real);
assert(!body.includes("Guaranteed"));
assert.equal(lockedShare(0n,1n),"0%");
assert.equal(lockedShare(0n,0n),null);
assert.equal(lockedShare(9n,8n),null);
assert.equal(lockedShare(1n,100000n),"<0.01%");
assert.equal(lockedShare(99999n,100000n),"99.99%");
assert.equal(lockedShare(5n,5n),"100%");

deployment[12]=0;
const frozen=await readChecks(ctx);
assert.equal(frozen.program.frozen,true);
assert.equal(frozen.program.authority,null); // stale authority bytes are ignored
assert.equal(frozen.matched,real);
deployment[12]=2;
assert.equal((await readChecks(ctx)).program,null);
deployment[12]=1;
deployment[45+elf.length-1]^=1;
assert.equal((await readChecks(ctx)).matched,false);
deployment[45+elf.length-1]^=1;
deployment[deployment.length-1]=1;
assert.equal((await readChecks(ctx)).matched,false);
deployment[deployment.length-1]=0;
const balance=get(ids.vaultA).data.readBigUInt64LE(64);
get(ids.vaultA).data.writeBigUInt64LE(0n,64);
assert.equal((await readChecks(ctx)).pool.impaired,true);
get(ids.vaultA).data.writeBigUInt64LE(balance,64);
get(ids.vaultA).data[0]^=1;
const wrongPool=await readChecks(ctx);
assert.equal(wrongPool.pool,undefined);
assert(!renderChecks(ctx,wrongPool).includes("Selected rules"));
get(ids.vaultA).data[0]^=1;
const badPosition=await readChecks({...ctx,position:{...position,nft:address(99)}});
assert.equal(badPosition.position,null);
const old=state.readBigUInt64LE(216);
state.writeBigUInt64LE(state.readBigUInt64LE(208)+1n,216);
assert.equal((await readChecks(ctx)).pool,undefined);
state.writeBigUInt64LE(old,216);
get(ids.mintA).data[45]=0;
assert.equal((await readChecks(ctx)).mints[0],null);
get(ids.mintA).data[45]=1;
const savedClock=clock.readBigInt64LE(32);
clock.writeBigInt64LE(savedClock-1000n,32);
await assert.rejects(readChecks(ctx));
clock.writeBigInt64LE(savedClock,32);
await assert.rejects(readChecks({...ctx,connection:()=>({...reader,getGenesisHash:async()=>"wrong"})}));
await assert.rejects(readChecks({...ctx,mint:address(14)}));
const external={connection:ctx.connection,external:String(address(42)),mint:String(ids.mintB)};
const outside=renderChecks(external,await readChecks(external));
assert(outside.includes("external pool")&&!outside.includes("source-split-cap"));
const legacy=examplePool(9,address(3),address(4)),legacyAccounts=serialize(legacy);
[legacy.address,legacy.mintA,legacy.mintB].forEach((id,i)=>accounts.set(String(id),legacyAccounts[i]));
executable(program);
const v1={...ctx,pool:legacy,position:null};
const v1body=renderChecks(v1,await readChecks(v1));
assert(v1body.includes("Upgradeable")&&v1body.includes("V1 uses LP tokens")&&!v1body.includes("source-split-cap"));
assert(v1body.includes("Mint &amp; freeze off"));
const fake=String(ids.mintA);
const info=id=>id===fake?{symbol:"ＬeAn",name:"Name"}:id===String(ids.mintB)?{name:" name "}:{};
const duplicates=nameCollisions(fake,[pool],info);
assert(duplicates.some(x=>x.other===LEAN&&x.match==="ticker"));
assert(duplicates.some(x=>x.other===String(ids.mintB)&&x.match==="name"));
assert(!duplicates.some(x=>x.other===fake));
console.log("Verification passed: mint controls, lock rounding, finalized account binding, vault balances, scoped claims and stale reads.",real?"Exact release ELF.":"Synthetic negative ELF.");

if(process.argv.includes("--browser")){
  const {build}=await import("esbuild");
  const {chromium}=await import(process.env.BROWSER_DRIVER||"playwright-core");
  const web=fileURLToPath(new URL("..",import.meta.url));
  const app=await build({stdin:{contents:`
    import {PublicKey} from "@solana/web3.js";
    import {Buffer} from "buffer";
    import {remember} from "./src/tokens.js";
    import {mountChecks,bindPoolChecks,poolButton} from "./src/verification.js";
    const key=x=>new PublicKey(x);
    const table=new Map(window.rows.map(([id,r])=>[id,{...r,owner:key(r.owner),data:Buffer.from(r.data,"base64")}]));
    const pool=Object.fromEntries(Object.entries(window.params).map(([k,v])=>[k,k==="version"?v:key(v)]));
    remember({mint:String(pool.mintA),symbol:"lean",name:"<script>bad</script>"});
    remember({mint:String(pool.mintB),symbol:"<svg onload=alert()>",name:"Other coin"});
    const reader={
      getGenesisHash:async()=>window.network,
      getMultipleAccountsInfo:async(keys,commitment)=>{
        if(commitment!=="finalized")throw Error();
        window.calls++;
        if(window.unavailable)throw Error("untrusted upstream details");
        return keys.map(k=>table.get(String(k))||null);
      }
    };
    const ctx={pool,pools:[pool],connection:()=>reader};
    const list=document.querySelector("#poolList");
    window.redraw=()=>{
      list.innerHTML='<div class="prow"><div class="pair"><small>'+poolButton(pool.address)+'</small></div></div>';
      bindPoolChecks(list,[pool],ctx);
    };
    window.redraw();
    window.tokenView=()=>mountChecks(document.querySelector("#details"),{...ctx,mint:String(pool.mintA)},"token");
    window.manageView=()=>mountChecks(document.querySelector("#position"),ctx);
    `,resolveDir:web},format:"iife",bundle:true,write:false,platform:"browser",target:"es2020",
    define:{global:"globalThis","process.env.NODE_ENV":'"production"'}});
  const browser=await chromium.launch({args:["--disable-dev-shm-usage"]});
  try {
    const page=await browser.newPage({serviceWorkers:"block"});
    page.setDefaultTimeout(5000);
    const failures=[];
    // A secure, completely intercepted origin gives the real SHA-256 API.
    await page.route("**/*",r=>r.request().url()==="https://fixture.invalid/"?
      r.fulfill({contentType:"text/html",body:"<!doctype html>"}):r.abort());
    await page.goto("https://fixture.invalid/");
    page.on("pageerror",()=>failures.push("page error"));
    page.on("dialog",d=>{failures.push("unexpected dialog");void d.dismiss();});
    const css=["style.css","markets.css","v2.css","verification.css"].map(name=>readFileSync(new URL("../"+name,import.meta.url),"utf8")).join("\n");
    await page.setContent(`<style>${css} main{width:100%;padding:12px} .tk-side{width:100%;max-width:390px;position:static}</style>
      <main><div id="poolList" class="plist"></div><div class="tk-side"><div id="details"></div></div><div id="position"></div></main>`);
    await page.evaluate(data=>Object.assign(window,data),{calls:0,params:JSON.parse(JSON.stringify(pool)),network:V2_GENESIS,
      rows:[...accounts].map(([id,r])=>[id,{owner:String(r.owner),executable:r.executable,data:r.data.toString("base64")}])});
    await page.addScriptTag({content:app.outputFiles[0].text});
    await page.evaluate(()=>window.manageView());
    assert.equal(await page.evaluate(()=>window.calls),0);
    await page.click(".vc-button");
    await page.waitForSelector(".vc-list .vc-row");
    assert.equal(await page.evaluate(()=>window.calls),1);
    await page.click('.vc-list [data-check="proof"] summary');
    await page.evaluate(()=>window.redraw());
    assert(await page.isVisible('.vc-list [data-check="proof"] a'));
    assert.equal(await page.evaluate(()=>window.calls),1);
    await page.click(".vc-button");
    await page.evaluate(()=>window.tokenView());
    await page.waitForSelector(".vc-token .vc-row");
    assert.equal((await page.innerText(".vc-token")).includes("Selected rules"),real);
    assert(await page.isVisible(".vc-token .vc-conflict"));
    assert.equal(await page.locator(".vc-row svg").count(),0);
    const links=await page.locator(".vc-token a").evaluateAll(nodes=>nodes.map(a=>a.href));
    assert(links.length>6&&links.every(x=>/^https:\/\/(explorer\.solana\.com|proofs\.leanclient\.app)\//.test(x)));
    await page.evaluate(()=>document.querySelectorAll(".vc-token details").forEach(x=>x.open=true));
    for(const width of [320,390,768,1366]){
      await page.setViewportSize({width,height:820});
      await page.evaluate(()=>window.tokenView());
      assert(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1),"overflow at "+width);
      assert(await page.evaluate(()=>[...document.querySelectorAll(".vc-token .vc-row")].every(e=>e.open)));
    }
    assert.equal(await page.evaluate(()=>window.calls),2);
    await page.evaluate(()=>window.unavailable=true);
    await page.click(".vc-token .vc-toolbar button");
    await page.waitForFunction(()=>document.querySelector(".vc-token [role=status]").textContent==="Read unavailable");
    const message=await page.innerText(".vc-token");
    assert(message.includes("Unknown")&&!message.includes("untrusted upstream")&&!message.includes("Selected rules"));
    await page.evaluate(()=>{window.unavailable=false;document.documentElement.dataset.theme="night";});
    await page.click(".vc-manage summary");
    await page.waitForSelector(".vc-manage .vc-row");
    assert.equal(await page.evaluate(()=>window.calls),4);
    assert.deepEqual(failures,[]);
    console.log("Offline panels passed at four widths with repeated refreshes, disclosures, label conflicts and reader failure.");
  }finally{await browser.close();}
}
