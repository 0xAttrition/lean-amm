// Run after a production build. Uses installed Playwright or an explicit path to playwright-core.
// Every request is intercepted, including quotes. The wallet always cancels before signing.
import assert from "node:assert/strict";
import { readFileSync, existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { PublicKey, Transaction } from "@solana/web3.js";
import { address, program, owner, examplePool, serialize } from "./accounts.mjs";
import * as amm from "../src/amm.js";
import { V2_ENABLED } from "../src/v2deployment.js";
import { TRUSTED } from "../src/tokens.js";
import { checkAgentGuide } from "./agentGuide.mjs";
const { chromium } = await import(process.env.BROWSER_DRIVER || "playwright");
process.chdir(fileURLToPath(new URL("../", import.meta.url)));
const policy = JSON.parse(readFileSync("vercel.json","utf8")).headers[0].headers.find(h=>h.key==="Content-Security-Policy").value;
const [sol,usdc,usdt] = Object.keys(TRUSTED).map(m => new PublicKey(m));
const base = "https://market.test";
const lsol = Object.keys(TRUSTED).find(m=>TRUSTED[m]==="lSOL");
const data = {
  program:program.toBase58(), api:base+"/backend", lsol:{mint:lsol, pool:address(40).toBase58()}
};
const tokens = Object.fromEntries(Object.entries(TRUSTED).map(([mint,symbol]) =>
  [mint,{mint,symbol,name:symbol,verified:true,trusted:true,decimals:mint===sol.toBase58()?9:6,usd:1}]));
const first={...examplePool(10,sol,usdc),decA:9,resA:1_000_000_000_000n};
const second=examplePool(20,usdt,usdc);
const payload=JSON.parse(JSON.stringify({tokens,pools:[first,second]}, (k,v)=>typeof v==="bigint"?String(v):v));
const ctxValue = value => ({context:{slot:812},value});
function readPool(p) {
  const list=serialize(p);
  list[1].data[44]=p.decA;
  list[2].data[44]=p.decB;
  return [p.address,p.mintA,p.mintB,p.vaultA,p.vaultB].map((key,i)=>[key.toBase58(),{
    executable:false,owner:list[i].owner.toBase58(), data:[list[i].data.toString("base64"),"base64"],lamports:5000000,rentEpoch:10
  }]);
}
let stale=false, outage=true, requests=0, unsigned=0, writes=0;
const methods=new Set();
function rpc(method,params) {
  methods.add(method);
  switch(method) {
    case "getGenesisHash":return "unavailable";
    case "getAccountInfo":return ctxValue(null);
    case "getProgramAccounts":return [];
    case "getTokenAccountsByOwner":return ctxValue([]);
    case "getMultipleAccounts": {
      const table=new Map([...readPool(first),...readPool(stale?{...second,resA:1000n}:second)]);
      return ctxValue(params[0].map(m=>table.get(m)??null));
    }
    case "getBalance":return ctxValue(12_345_678_901_234);
    case "getMinimumBalanceForRentExemption":return 3000000;
    case "getLatestBlockhash":return ctxValue({blockhash:address(70).toBase58(),lastValidBlockHeight:151});
    default: if (!method.startsWith("get")) writes++; throw Error("Unexpected RPC method");
  }
}
const browser=await chromium.launch({args:["--disable-dev-shm-usage","--disk-cache-size=0"]});
let page,stage="start";
const errors=[];
const launchOrigin="https://launch.leanclient.app";
const sampleSale={presale:address(71).toBase58(),launcher:address(72).toBase58(),mint:address(73).toBase58(),
 starting_fdv:{soft:9.75,hard:19.5,current:15.83985},
 name:"<i>Sample</i>",symbol:"SAMPLE",raised:"8.123",maximum:"10",currency:"SOL",phase:"open",
 opens:"2026-01-01T00:00:00.000Z",closes:"2026-01-02T00:00:00.000Z"};
let preview={cluster:"mainnet-beta",unreadable:0,presales:[sampleSale,{ ...sampleSale, presale:address(74).toBase58(), phase:"notice" }]};
try {
 const context=await browser.newContext({viewport:{width:390,height:844},serviceWorkers:"block",reducedMotion:"reduce"});
 await context.grantPermissions(["clipboard-read","clipboard-write"],{origin:base});
 await context.route("**/*",async route=>{
   const req=route.request(),url=new URL(req.url());
   if(url.href===base+"/api/market?feed=prices") return route.fulfill({json:{
     observed:Date.now(),quotes:{[sol.toBase58()]:{usd:100,decimals:9}}
   }});
   if([launchOrigin+"/presales.json",base+"/presales.json"].includes(url.href) && req.method()==="GET")
     return route.fulfill({status:preview?200:503,headers:{"Access-Control-Allow-Origin":base},json:preview||{}});
   if(url.href==="https://proofs.leanclient.app/api/proof-activity" && req.method()==="GET")
     return route.fulfill({headers:{"Access-Control-Allow-Origin":base},json:{
       cluster:"mainnet-beta",market:"AE7m5Xh5aSFEBLsxV2Jukm87yswsC7QnNAt8iSvLkJEj",partial:false,
       items:[owner,address(78)].map((who,i)=>({kind:"free",id:String(i).repeat(64),status:"accepted",prover:String(who),
         title:i?"Another account":"First <b>proof</b>"}))
     }});
   if(url.origin!==base)return route.abort();
   const path=url.pathname;
   const json=(value,status=200)=>route.fulfill({status,json:value});
   if(path==="/config.js"||path==="/s/config.js")return route.fulfill({contentType:"application/javascript",body:"window.LEAN_AMM="+JSON.stringify(data)});
   if((path==="/backend/rpc"||path==="/api/rpc")&&req.method()==="POST"){
     const {id,method,params}=req.postDataJSON();
     try { return json({jsonrpc:"2.0",id,result:rpc(method,params)}); } catch {return json({},400);}
   }
   if(path==="/api/jupiter" && req.method()==="POST" && Object.keys(req.postDataJSON()).sort().join() === "amount,inputMint,outputMint,slippageBps") return route.fulfill({status:404,json:{}});
   if(req.method()!=="GET"){writes++;return route.abort()}
   if(path==="/api/validator")return json({delinquent:true});
   if(path==="/backend/pools"){requests++;return outage?json({},503):json(payload);}
   if(path==="/backend/chart")return json({
     pool:url.searchParams.get("pool"),interval:Number(url.searchParams.get("interval")),
     candles:[{time:1750000200,open:1,high:1.5,low:.88,close:1.2},{time:1750000500,open:1.2,high:1.5,low:.9,close:1}]
   });
   if(path==="/backend/trades")return json({pool:url.searchParams.get("pool"),trades:[]});
   if(path==="/backend/token-info")return json(tokens);
   if(path==="/backend/tokens")return json(Object.values(tokens).filter(t=>t.symbol===url.searchParams.get("q")));
   const file="dist"+(path==="/"?"/index.html":/^\/(agents|docs|stake)$/.test(path)?path+".html":path);
   if(existsSync(file))return route.fulfill({path:file,headers:{"Content-Security-Policy":policy}});
   return route.abort();
 });
 page=await context.newPage();
 page.setDefaultTimeout(5000);
 page.on("pageerror",e=>errors.push(e.name));
 await page.addInitScript(({address,bytes})=>{
  const walletAccount={address,publicKey:new Uint8Array(bytes),chains:["solana:mainnet"],features:["solana:signTransaction"]};
  window.reviewedPackets=[];
  const wallet={
   name:"Offline wallet", version:"1.0.0",chains:["solana:mainnet"],accounts:[walletAccount],
   icon:"data:image/svg+xml,<svg xmlns='http://www.w3.org/2000/svg'/>",
   features:{
    "standard:connect":{version:"1.0.0",connect:async()=>({accounts:[walletAccount]})},
    "standard:disconnect":{version:"1.0.0",disconnect:async()=>{}},
    "standard:events":{version:"1.0.0",on:(_,fn)=>{window.changeAccount=fn;return ()=>{};}},
    "solana:signTransaction":{version:"1.0.0",signTransaction:async({transaction})=>{
     window.reviewedPackets.push(Array.from(transaction));throw Error("User rejected");
    }}
   }
  };
  addEventListener("wallet-standard:app-ready",e=>e.detail.register(wallet));
 },{address:owner.toBase58(),bytes:[...owner.toBytes()]});
 const click=id=>page.locator("#"+id).click();
 const text=id=>page.locator("#"+id).innerText();
 const value=id=>page.locator("#"+id).inputValue();
 const fill=(id,v)=>page.locator("#"+id).fill(v);
 const visible=sel=>page.locator(sel).first().waitFor({state:"visible"});
 const fits=async()=>assert(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth));
 stage="outage and retry";
 await page.goto(base+"/#pools");
 await visible("#retryPools");assert.match(await text("poolList"),/Retrying/);
 outage=false;await click("retryPools");await visible("[data-manage]");
 await fill("poolSearch","no possible match");await page.locator("[data-clear]").click();await click("fMine");
 await page.locator("[data-wallet]").click();await visible("#walletList button");
 await page.locator("#walletList button").click();await visible("#connect.on");
 await click("fAll");await page.locator("[data-manage]").first().click();await visible("#manageDialog");
 await fill("depA","10");assert.equal(await value("depB"),"40");await click("tabWd");await visible("#wdAmt");
 await page.keyboard.press("Escape");
 stage="portfolio with Launch unavailable";
 await page.evaluate(()=>location.hash="portfolio");
 await visible("[data-slot=proofs] .pf-extra-line");
 await visible("[data-slot=presales] a");
 assert.match(await text("portfolioRoot"),/Accepted free proof/);
 assert.match(await text("portfolioRoot"),/Couldn’t load this section/);
 assert.doesNotMatch(await text("portfolioRoot"),/Another account/);
 assert.equal(await page.locator("[data-slot=proofs] .pf-item-link b").count(),0);
 await fits();
 stage="swap and slippage";
 await page.locator("[data-view='swap']").click();await visible("#swapIn");
 await click("swapMax");assert.equal(await value("swapIn"),"12345.658901234");
 for (const bad of ["-1.234","1e6","1,00","18446744073709551616"]) {
   await fill("swapIn",bad);assert.equal(await value("swapIn"),bad);
   assert(await page.locator("#swapGo").isDisabled());
 }
 await click("slipBtn");await fill("slipCustom","60");assert(await page.locator("#slipApply").isDisabled());
 await fill("slipCustom","4.25");assert.match(await text("slipWarn"),/High/);await page.keyboard.press("Escape");
 assert.equal(await text("slipLabel"),"0.5% slippage");
 await click("slipBtn");await fill("slipCustom","0.6");await click("slipApply");assert.equal(await text("slipLabel"),"0.6% slippage");
 await fill("swapIn","10");assert.equal(await value("swapOut"),"39.486321");
 await click("swapGo");await visible("#reviewDialog");assert.match(await text("rvFacts"),/Minimum received/);
 await click("rvGo");await visible(".toast.bad");await page.waitForFunction(()=>window.reviewedPackets.length===1);
 stage="two-pool review";
 await click("swapOutBtn");await visible("#tokenDialog");
 await page.locator('#pickPopular [data-mint="'+usdt+'"]').click();await visible("#swapGo:enabled");
 await click("swapGo");assert.match(await text("rvFacts"),/Second pool spends/);await fits();
 const mid=amm.atLeast(39486321n,60),out=amm.poolSwapOut(second,false,mid),min=amm.atLeast(out,60);
 await click("rvGo");await page.waitForFunction(()=>window.reviewedPackets.length===2);
 const packets=await page.evaluate(()=>window.reviewedPackets);unsigned=packets.length;
 const tx=Transaction.from(Buffer.from(packets[1]));
 const leg=tx.instructions.filter(ix=>ix.programId.equals(program));
 assert.equal(leg.length,2);
 assert.equal(leg[0].data.readBigUInt64LE(10),mid);assert.equal(leg[1].data.readBigUInt64LE(2),mid);assert.equal(leg[1].data.readBigUInt64LE(10),min);
 stage="changed second pool";
 await click("swapGo");stale=true;await click("rvGo");await visible(".toast.bad:has-text('Review a new quote')");
 assert.equal(await page.evaluate(()=>window.reviewedPackets.length),2);stale=false;
 stage="wallet change";
 await click("swapGo");await page.evaluate(()=>window.changeAccount({accounts:[]}));
 assert(!await page.locator("#reviewDialog").isVisible());assert(!await page.locator("#connect.on").count());
 stage="launch, pool and settings";
 await page.locator(".lc-more summary").click();
 await page.locator("[data-view='launch']").click();
 assert.equal(await page.locator("#presalePath").getAttribute("href"),"https://launch.leanclient.app/");
 await fits();await click("newToken");
 assert(await page.evaluate(()=>document.activeElement.id==="newTokenForm"));
 if(V2_ENABLED){
   await click("lClose");
   assert(!await page.locator("#newTokenForm").isVisible());
   assert.equal(await page.locator("#newToken").getAttribute("aria-expanded"),"false");
   await click("newToken");await visible("#lName");
 }
 await page.locator(".lc-more summary").click();
 await page.locator("[data-view='pools']").click();await page.locator('a[href="#create"]').first().click();
 if (V2_ENABLED) {
   await visible("#vCheck");
   assert(await page.locator("#vOpen").isDisabled());
   assert.equal(await page.locator("#openGo").count(),0);
 } else {
 await click("openBBtn");await page.locator('#pickPopular [data-mint="'+usdc+'"]').click();
 await fill("openAmtA","1");await fill("openAmtB","4");await visible("#openPrice");
 }
 await click("settings");await fill("setRpc","invalid");await click("setSave");await visible("#setError");
 await page.keyboard.press("Escape");await click("theme");
 stage="docs";
 await page.goto(base+"/docs#swaps");assert.equal(await page.locator("article section").count(),V2_ENABLED?17:12);
 assert.equal(await text("exampleMin"),"39.288889 B");
 await page.locator("#tradeSize").press("End");assert.notEqual(await text("exampleMin"),"39.288889 B");
 await click("resetTrade");assert.equal(await text("exampleResult"),"39.486321 B");
 await fill("find","zzznoresult");await visible("#noMatches");await click("clearQuery");
 await fill("find","minimum received");await visible("#contents a:not([hidden])");await page.locator("#contents a:not([hidden])").first().click();await fits();
 stage="agents";
 await checkAgentGuide(page,base,V2_ENABLED);
 if (V2_ENABLED) {
   const section=page.locator("#v2-launch-preview");
   assert.match(await section.textContent(),/preview_v2_launch/);
   await page.goto(base+"/docs#v2-launch");
   assert.match(await page.locator("#v2-launch").textContent(), /Gentle/);
   assert.match(await page.locator("#v2-agents").textContent(), /previewShare/);
   await fits();
 }
 stage="stake alias";await page.goto(base+"/stake");await visible("#view-stake");await visible("#stValidator.issue");
 assert(await page.evaluate(()=>getComputedStyle(document.querySelector(".nav")).position==="sticky"));
 await fits();
 stage="presale discovery";
 await page.goto(base+"/front.html");
 await page.locator(".lc-more summary").click();
 for (const selector of ['.lc-more a[href="/agents"]', '.lc-features a[href$="/agents"]']) {
   await visible(selector);
   assert.equal(await page.getAttribute(selector,"href"),"/agents");
 }
 assert.equal(await page.locator('.tabs>a[href="/presales"]').count(),1);
 assert.equal(await page.locator('.tabs>a[href="/proofs"]').count(),1);
 assert.equal(await page.locator("#presalePath").getAttribute("href"),"/presales/new");
 await page.keyboard.press("Escape");
 assert.equal(await page.locator(".lc-more[open]").count(),0);
 await visible(".tabs > [data-view=presales]");
 assert.equal(await page.locator(".tabs [data-view=portfolio]:visible").count(),0);
 const openPreview=async()=>{
   await page.locator("#lcPresales").scrollIntoViewIfNeeded();
   await page.waitForFunction(()=>document.querySelector("#lcSaleStatus").textContent!=="Checking Fair Launches…");
 };
 await openPreview();
 assert.equal(await page.locator("#lcSales a").count(),2);
 await page.locator("#lcSales .lc-opening b").first().filter({hasText:"≈ $1.58K"}).waitFor();
 assert.equal(await page.locator("#lcSales a").first().getAttribute("href"),"/presales/"+sampleSale.presale);
 assert.equal(await page.locator("#lcSales b").first().textContent(),sampleSale.name);
 assert.equal(await page.locator("#lcSales i").count(),0);
 assert.equal(await page.locator("#lcSales small").first().getAttribute("title"),sampleSale.launcher);
 assert.deepEqual(await page.locator("#lcSales em").allTextContents(),["Live","Upcoming"]);
 await fits();
 for (const [value,message] of [
   [{...preview,presales:[]},"No live or upcoming Fair Launches"],
   [{...preview,cluster:"devnet"},"Fair Launch preview unavailable"],
   [null,"Fair Launch preview unavailable"]
 ]) {
   preview=value;
   await page.reload();
   await openPreview();
   assert.equal(await page.locator("#lcSales a").count(),0);
   assert.equal(await page.locator("#lcSaleStatus").innerText(),message);
 }
 stage="home and pool navigation";
 await page.goto(base+"/front.html");
 await page.locator("#lcMarkets").scrollIntoViewIfNeeded();
 await visible("#lcRows .lc-entry");
 await fits();
 await page.locator("#lcSort [data-by=createdAt]").click();
 assert.equal(await page.locator("#lcSort [data-by=createdAt]").getAttribute("aria-pressed"),"true");
 await page.locator(".lc-more summary").click();
 await page.locator(".tabs [data-view=pools]").click();
 await page.locator("#poolVersion").selectOption("2");
 await visible("#poolList [data-clear]");
 await page.locator("#poolList [data-clear]").click();
 await visible(".lc-pool-link");
 await page.locator(".lc-pool-link").first().click();
 await visible("#view-token");
 await fits();
 stage="market navigation";
 await page.goto(base+"/front.html#pairs");
 await visible(".mk-entry:nth-child(3)");
 assert.equal(await page.getAttribute('[data-view=docs]','href'),'/docs');
 await page.locator("#pairVenue").selectOption("v1");
 assert.equal(await page.locator(".mk-entry").count(),2);
 await page.locator("#pairSort [data-sort=volume]").click();
 assert.equal(await page.locator("#pairTitles [aria-sort=descending] button").getAttribute("data-sort"),"volume");
 await fill("pairSearch",String(first.address));
 assert.equal(await page.locator(".mk-entry").count(),1);
 await page.locator("[data-star]").click();
 await fill("pairSearch","");
 await click("pairSaved");
 assert.equal(await page.locator(".mk-entry").count(),1);
 await fits();
 await page.locator(".mk-hit").click();
 await visible("#chart canvas");
 assert.equal(await page.locator("#mkWatch").getAttribute("aria-pressed"),"true");
 await click("tkSell");
 assert(await page.locator("#swapInBtn").isDisabled());
 await click("tkBuy");
 assert(await page.locator("#swapOutBtn").isDisabled());
 await page.locator("[data-mode=line]").click();
 await page.locator("[data-i='3600']").click();
 await visible("#chart canvas");await fits();
 await page.setViewportSize({width:1320,height:840});await fits();
 await page.locator(".mk-crumb .back").click();
 await visible("#view-pairs");await fits();
 await page.locator(".tabs [data-view=swap]").click();
 await visible("#view-swap #swapGo");
 assert(await page.locator("#swapOutBtn").isEnabled());
 assert.equal(writes,0);assert.equal(errors.length,0);
 console.log("Browser checks passed. Reader retry, exact amount, modal controls, both routes, stale quote, wallet change, creation, docs, clipboard and stake alias.",{requests,unsigned,writes});
} catch(e) {
  console.error("Browser test failed",stage,e.name,errors,Array.from(methods));
  console.error(String(e.stack).split("\n").filter(l=>/test\/(?:agentGuide|ui)\.mjs/.test(l)).slice(-3));
  if (page) console.error("Dialog",await page.locator("dialog[open]").evaluateAll(ds=>ds.map(d=>d.id)),"approval attempts",await page.evaluate(()=>window.reviewedPackets?.length));
  process.exitCode=1;
} finally {await browser.close();}
