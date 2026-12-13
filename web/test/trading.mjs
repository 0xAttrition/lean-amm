// No network or wallets. Optional --browser exercises setupMarkets and the
// actual chart library on a fully intercepted, disposable HTTPS origin.
import assert from "node:assert/strict";
import {readFileSync} from "node:fs";
import {fileURLToPath} from "node:url";
import {PublicKey} from "@solana/web3.js";
import {examplePool,address,serialize} from "./accounts.mjs";
import {V2_GENESIS} from "../src/v2deployment.js";
import {WSOL,TOKEN} from "../src/amm.js";
import {alertTarget,parseAlerts,evaluateAlerts} from "../src/priceAlerts.js";
import {readHolders,reserveSplit} from "../src/marketInsights.js";
import {tradeMarkers} from "../src/markets.js";
import {localPair,createMarketData} from "../src/marketData.js";

const mint=address(7),quote=address(8),pool=examplePool(22,mint,quote),base=String(mint);
const p=localPair(pool,base),now=Date.now();
const a={id:p.id,base,quote:p.quote,direction:"above",currency:p.quote,target:4,created:now-1000,hit:null,observed:null};
assert.equal(alertTarget("0.0000000001"),1e-10);
for(const value of ["","0","1e-6","-1","1,000","1e999","NaN","Infinity","3 SOL",42])assert.equal(alertTarget(value),null);
assert.deepEqual(parseAlerts(JSON.stringify([a,a])),[a]);
for(const invalid of [{direction:"buy"},{base:"invalid"},{target:0},{id:"<img>"},{hit:true},{hit:10},{currency:base}])
  assert.equal(parseAlerts(JSON.stringify([{...a,...invalid}])).length,0);
assert.equal(parseAlerts("{").length,0);
const hit=evaluateAlerts([a],[p],now);
assert.equal(hit.hits.length,1);
assert.equal(hit.hits[0].observed,4);
assert.equal(evaluateAlerts(hit.records,[p],now+1).hits.length,0);
assert.equal(evaluateAlerts([{...a,direction:"below"}],[{...p,quotePrice:3}],now).hits.length,1);
assert.equal(evaluateAlerts([{...a,currency:"USD"}],[p],now).hits.length,0);
assert.equal(evaluateAlerts([{...a,currency:"USD"}],[{...p,price:10}],now).hits.length,1);
for(const bad of [{quotePrice:3},{quotePrice:Infinity},{id:p.base},{base:p.quote},{quote:p.base},{pool:{impaired:true}},{pool:{blocked:"Frozen"}},{pool:{active:false}}])
  assert.equal(evaluateAlerts([a],[{...p,...bad}],now).hits.length,0);

const other={...examplePool(31,quote,mint),resB:300n,virtB:100000000n};
const parts=reserveSplit([pool,pool,other,{...other,address:address(43),impaired:true}],base);
assert.equal(parts.sum,pool.resA+300n);assert.equal(parts.rows.length,2);assert.equal(parts.skipped,1);
const records=serialize(pool);
records[1].data.writeBigUInt64LE(10000n,36);
const clock={executable:false,owner:new PublicKey("Sysvar1111111111111111111111111111111111111"),data:Buffer.alloc(40)};
clock.data.writeBigUInt64LE(930n,0);clock.data.writeBigInt64LE(BigInt(Math.floor(now/1000)),32);
const raw=[records[1],clock,records[3],records[3]].map(r=>({...r,data:Buffer.from(r.data)}));
raw[2].data.writeBigUInt64LE(300n,64);raw[3].data.writeBigUInt64LE(400n,64);
const largest=[address(51),address(52)].map(address=>({address,amount:"1111111111111"}));
const reader={
  getGenesisHash:async()=>V2_GENESIS,
  getTokenLargestAccounts:async(id,level)=>{
    assert.equal(String(id),base);assert.equal(level,"finalized");
    return {context:{slot:924},value:largest};
  },
  getMultipleAccountsInfo:async(ids,options)=>{
    assert.deepEqual(options,{commitment:"finalized",minContextSlot:924});
    assert.equal(ids.length,4);return raw;
  }
};
const balances=await readHolders(reader,base);
assert.equal(balances.sum,700n);assert.equal(balances.rows[0].balance,400n);assert.equal(balances.supply,10000n);
await assert.rejects(readHolders(reader,String(WSOL)));
await assert.rejects(readHolders({...reader,getGenesisHash:async()=>"bad"},base));
await assert.rejects(readHolders({...reader,getTokenLargestAccounts:async()=>({context:{slot:924},value:[largest[0],largest[0]]})},base));
for(const mutate of [r=>r[0].data.writeBigUInt64LE(200n,36),r=>r[2].data[0]^=1,r=>r[3].owner=address(66),
  r=>r[2].data[108]=0,r=>r[1].data.writeBigUInt64LE(7n),r=>r[3].executable=true]){
  const rows=raw.map(r=>({...r,data:Buffer.from(r.data)}));mutate(rows);
  await assert.rejects(readHolders({...reader,getMultipleAccountsInfo:async()=>rows},base));
}

const trades=[{time:680,side:"sell"},{time:300,side:"sell"},{time:302,side:"buy"},{time:301,side:"buy"},{time:5000,side:"buy"}];
const markers=tradeMarkers(trades,new Set([300,600]),300,"","green","red");
assert.deepEqual(markers.map(m=>[m.time,m.shape,m.text]),[[300,"arrowUp","2"],[300,"arrowDown",""],[600,"arrowDown",""]]);
assert.equal(tradeMarkers(trades,new Set([300]),300,"buy").length,1);
const fetcher=async url=>Response.json(url.includes("chart?")?{pool:p.id,interval:300,candles:[]}:
  {pool:p.id,indexedThrough:Math.floor(now/1000),trades:[{t:600,in:"1000000",out:"3000000",side:"sell"}]});
const history=await createMarketData({api:"/local",fetcher}).history(p,300);
assert.equal(history.candles.length,1);assert.equal(history.candles[0].close,3);assert(history.partial);
console.log("Trading checks passed. Alert identity, direction and deduplication, holder balances, liquidity split and markers.");

if(process.argv.includes("--browser")){
  const {build}=await import("esbuild");
  const {chromium}=await import(process.env.BROWSER_DRIVER||"playwright-core");
  const web=fileURLToPath(new URL("..",import.meta.url));
  const bundle=await build({stdin:{contents:`
    import {setupMarkets} from "./src/markets.js";
    import {PublicKey} from "@solana/web3.js";
    import {Buffer} from "buffer";
    import {remember} from "./src/tokens.js";
    import {examplePool,address} from "./test/accounts.mjs";
    const pool=examplePool(22,address(7),address(8)),mint=String(pool.mintA);
    remember({mint,symbol:"DEMO"});remember({mint:String(pool.mintB),symbol:"QUOTE"});
    const reader={
      getGenesisHash:async()=>window.genesis,
      getTokenLargestAccounts:async()=>{window.rankingCalls++;return {context:{slot:924},value:[51,52].map(i=>({address:address(i)}))};},
      getMultipleAccountsInfo:async(keys)=>keys.length===4?window.rows.map(a=>({...a,owner:new PublicKey(a.owner),data:Buffer.from(a.data,"base64")})):keys.map(()=>null)
    };
    window.fetch=async url=>{
      const path=String(url);
      const t=Math.floor(Date.now()/300000)*300;
      if(path.includes("/trades?"))return Response.json({pool:String(pool.address),indexedThrough:Math.floor(Date.now()/1000),trades:[
        {t:t-10,in:"2000000",out:"1000000",side:"buy"},{t:t-310,in:"3000000",out:"6000000",side:"sell"}]});
      if(path.includes("/chart?"))return Response.json({pool:String(pool.address),interval:300,candles:[]});
      return Response.json({});
    };
    const store={get:(k,d)=>localStorage.getItem(k)??d,set:(k,v)=>localStorage.setItem(k,v)};
    const app=setupMarkets({api:"/local",legacyProgram:address(2),connection:()=>reader,pools:()=>[pool],store,
      ready:()=>true,nativeInfo(){},onMarket(){},refreshMarkets:async()=>{window.updates++;await app.tick({fresh:true});}});
    window.change=async(amount,fresh)=>{pool.resB=BigInt(amount);await app.tick({fresh});};
    window.controller=app;
    app.refresh(mint);
  `,resolveDir:web},format:"iife",bundle:true,write:false,platform:"browser",target:"es2020",
    define:{global:"globalThis","process.env.NODE_ENV":'"production"'}});
  const browser=await chromium.launch({args:["--disable-dev-shm-usage"]});
  try{
    const page=await browser.newPage({serviceWorkers:"block",viewport:{width:390,height:900}});
    const errors=[];
    page.on("pageerror",e=>errors.push(e.name));
    page.setDefaultTimeout(5000);
    await page.route("**/*",r=>r.request().url().startsWith("https://fixture.invalid/")&&r.request().isNavigationRequest()?
      r.fulfill({contentType:"text/html",body:"<!doctype html>"}):r.abort());
    await page.goto("https://fixture.invalid/?t="+base+"&market="+p.id+"#token");
    const source=readFileSync(new URL("../index.html",import.meta.url),"utf8");
    const markup=source.slice(source.indexOf('<section class="view" id="view-pairs"'),source.indexOf("<!-- ======================= stake"));
    const css=["style","markets","verification","trading"].map(n=>readFileSync(new URL("../"+n+".css",import.meta.url),"utf8")).join("\n");
    await page.setContent(`<style>${css}</style><main><div id="view-swap" hidden></div>${markup}</main>`);
    await page.evaluate(data=>{
      Object.assign(window,data);
      document.getElementById("view-token").hidden=false;
    },{updates:0,rankingCalls:0,genesis:V2_GENESIS,rows:raw.map(a=>({...a,owner:String(a.owner),data:a.data.toString("base64")}))});
    await page.addScriptTag({content:bundle.outputFiles[0].text});
    await page.waitForSelector("#chart canvas");
    await page.waitForSelector("#tkTradeRows [data-bar]");
    assert.equal(await page.evaluate(()=>window.rankingCalls),0);
    await page.click("#tkTradeRows [data-bar]");
    assert.equal(await page.locator("#tkTradeRows .mt-active").count(),1);
    await page.click(".mt-markers");
    assert.equal(await page.getAttribute(".mt-markers","aria-pressed"),"false");
    await page.click("#mkWatch");
    assert.equal(await page.evaluate(async()=> (await window.controller.snapshot()).find(p=>p.version==="v1").saved),true);
    await page.click(".mi-columns details:first-child summary");
    await page.waitForSelector(".mi-item");
    assert((await page.innerText(".mi-card")).includes("7%"));
    await page.click(".mi-columns details:nth-child(2) summary");
    assert((await page.innerText(".mi-card")).includes("100%"));
    await page.click(".mk-actions .pa-open");
    await page.click('[data-percent="10"]');
    assert.equal(await page.inputValue('.pa-dialog [name="target"]'),"4.4");
    await page.click('.pa-dialog button[type="submit"]');
    assert.equal(await page.locator(".pa-item").count(),1);
    await page.click(".pa-refresh");
    assert.equal(await page.evaluate(()=>window.updates),1);
    for(const width of [320,390,768,1320]){
      await page.setViewportSize({width,height:860});
      assert(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+2),"page overflow at "+width);
      assert(await page.evaluate(()=>{const d=document.querySelector(".pa-dialog");return d.scrollWidth<=d.clientWidth+2;}),"dialog overflow at "+width);
    }
    await page.click(".pa-dialog .x");
    await page.evaluate(()=>{document.getElementById("view-token").hidden=true;window.controller.close();});
    await page.evaluate(()=>window.change("5000000000",false));
    assert(!await page.isVisible(".pa-toast"));
    await page.evaluate(()=>window.change("5000000000",true));
    assert(await page.isVisible(".pa-toast"));
    await page.click(".pa-toast .pa-all");
    assert((await page.innerText(".pa-item")).includes("Reached"));
    await page.click(".pa-dialog [data-remove]");
    assert.equal(await page.locator(".pa-item").count(),0);
    assert.deepEqual(errors,[]);
    console.log("Offline trading UI passed at four widths. Chart navigation, watchlist, holders and off-page alerts.");
  }finally{await browser.close();}
}
