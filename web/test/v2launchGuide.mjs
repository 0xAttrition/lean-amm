// Offline instant-launch UI. In-memory bundle, fake account data, no wallet.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { PublicKey } from "@solana/web3.js";
import { guideLinks,programSnapshot } from "../src/v2launchGuide.js";
import { V2_GENESIS,V2_PROGRAM } from "../src/v2deployment.js";
import { launchCurve,previewBuy } from "../src/v2curve.js";

const loader=new PublicKey("BPFLoaderUpgradeab1e11111111111111111111111");
const program=new PublicKey(V2_PROGRAM),[pd]=PublicKey.findProgramAddressSync([program.toBuffer()],loader);
const p={data:Buffer.alloc(36),owner:loader,executable:true},d={data:Buffer.alloc(55),owner:loader,executable:false};
p.data.writeUInt32LE(2);p.data.set(pd.toBytes(),4);
d.data.writeUInt32LE(3);d.data.writeBigUInt64LE(7n,4);
d.data[45]=64;
const connection={
  getGenesisHash:async()=>V2_GENESIS,
  async getMultipleAccountsInfo(keys,commitment) {
    assert.equal(commitment,"finalized");
    assert.deepEqual(keys.map(String),[V2_PROGRAM,String(pd)]);
    return [p,d];
  }
};
for(const address of [String(PublicKey.default),"","<img>","ab",V2_PROGRAM+"/"]) {
  assert.deepEqual(guideLinks(address),[]);
  assert.equal(await programSnapshot({},address),null);
}
assert.equal(await programSnapshot({getGenesisHash:async()=>"other"},V2_PROGRAM),null);
const hash=createHash("sha256").update(d.data.subarray(45)).digest("hex");
assert.deepEqual(await programSnapshot(connection,V2_PROGRAM),{frozen:true,slot:7n,hash});
d.data[12]=1;
assert.deepEqual(await programSnapshot(connection,V2_PROGRAM),{frozen:false,slot:7n,hash});
d.data[12]=5;
assert.equal(await programSnapshot(connection,V2_PROGRAM),null);
d.data[12]=0;p.data[6]^=1;
assert.equal(await programSnapshot(connection,V2_PROGRAM),null);
p.data[6]^=1;p.executable=false;
assert.equal(await programSnapshot(connection,V2_PROGRAM),null);
const {chromium}=await import(process.env.BROWSER_DRIVER||"playwright");
const web=fileURLToPath(new URL("../",import.meta.url));
const entry=`
import { Buffer } from "buffer";
import { PublicKey } from "@solana/web3.js";
import { launchSettings } from "./src/v2config.js";
import { USDC } from "./src/v2launch.js";
import { TOKEN } from "./src/amm.js";
import { V2_GENESIS } from "./src/v2deployment.js";
const io={
  connection:{
    getGenesisHash:async()=>V2_GENESIS,
    async getMultipleAccountsInfo([mint],commitment){
      if(commitment==="finalized") return [null,null];
      const data=Buffer.alloc(82);
      data[45]=1;data[44]=mint.equals(USDC)?6:9;
      return [{owner:TOKEN,executable:false,data},
        {owner:new PublicKey("Sysvar1111111111111111111111111111111111111"),data:Buffer.alloc(40)}];
    }
  },
  reserve:()=>50000000000n,
  launchStakeRate:()=>1.25,
  fact:(name,val)=>"<div><span>"+name+"</span><b>"+val+"</b></div>",
  account:()=>"#account",
};
const settings=launchSettings(io,render);
function render(){
  try {settings.terms();} catch {}
}
document.querySelector("#lLock").oninput=render;
window.testTerms=()=>JSON.stringify(settings.terms(),(_,v)=>typeof v==="bigint"?String(v):v);
window.testReset=settings.reset;
render();`;
const js=(await build({bundle:true,write:false,format:"esm",target:"es2022",logLevel:"silent",
  define:{global:"globalThis"},stdin:{contents:entry,resolveDir:web}})).outputFiles[0].text;
const read=path=>readFile(web+path,"utf8");
const home=await read("index.html"),metadata=home.slice(home.indexOf('        <label class="drop"'),home.indexOf('        <div class="box"><div class="row"><label for="lBuy"'));
assert(metadata.length>0);
const html=`<!DOCTYPE html><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
  <style>${await read("style.css")}${await read("v2.css")}</style><main>${(await read("v2-launch.html")).replace("<!-- metadata -->",metadata)}</main>
  <script src="/fixture.js" type="module"></script>`;
const browser=await chromium.launch({args:["--disable-dev-shm-usage"]});
try {
  for (const width of [320,390,1280]) {
    const page=await browser.newPage({viewport:{width,height:882},serviceWorkers:"block"});
    page.setDefaultTimeout(5000);
    const errors=[];
    page.on("pageerror",e=>errors.push(e.message));
    await page.route("**/*",route=>{
      const url=route.request().url();
      if(url==="https://launch.invalid/") return route.fulfill({contentType:"text/html",body:html});
      if(url==="https://launch.invalid/fixture.js") return route.fulfill({contentType:"text/javascript",body:js});
      return route.abort();
    });
    await page.goto("https://launch.invalid/");
    const fit=async()=>assert(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),"horizontal scroll at "+width);
    const terms=()=>page.evaluate(()=>window.testTerms());
    const at=id=>page.locator("#"+id);
    const txt=id=>at(id).innerText();
    if(width===320) await page.evaluate(()=>document.documentElement.dataset.theme="night");
    await page.click('[data-lquote="USDC"]');
    await at("lModel").waitFor({state:"visible"});
    await at("lFdv").fill("5000");
    await at("lSupply").fill("100000000");
    assert.equal(await txt("lStartPrice"),"0.00005 USDC");
    assert.equal(await txt("lStartValue"),"5,000 USDC");
    assert.equal(await txt("lStartReference"),"USD quote unavailable");
    for(const [name,multiple] of [["balanced","1.7778×"],["gentle","1.2346×"],["classic","4×"]]){
      await page.click('[data-shape="'+name+'"]');
      assert.equal(await txt("lMultiple"),multiple);
    }
    const original=await terms();
    await at("lTrial").fill("100");
    const c=launchCurve({preset:"classic",supply:100000000000000n,fdv:5000000000n,cliff:3000000n,quoteDecimals:6});
    const r=previewBuy(c,100000000n);
    const formatted=n=>(Number(n)/1e6).toLocaleString("en-US",{maximumSignificantDigits:7})+" USDC";
    assert((await txt("lExample")).includes(formatted(r.fdv)));
    assert((await txt("lExample")).includes(formatted(r.net)));
    assert.equal(await terms(),original);
    await fit();
    if(process.env.LAUNCH_SHOTS) await page.screenshot({path:web+"test/v2-preview-"+width+".png"});
    assert.equal(await at("lProgress").inputValue(),"2");
    await at("lTrialReset").click();
    assert.equal(await at("lProgress").inputValue(),"50");
    await at("lTrial").fill("not a number");
    assert.equal(await txt("lAt"),"Unavailable");
    assert.equal(await terms(),original);
    await at("lGraph").click();
    assert.equal(await at("lTrial").inputValue(),"");
    await at("lProgress").press("Home");
    assert.equal(await txt("lMultiple"),"1×");
    await page.click('[data-launch-step="lLiquidity"]');
    assert.equal(await page.getAttribute('[aria-current="step"]',"data-launch-step"),"lLiquidity");
    await at("lLock").uncheck();
    assert.match(await txt("lOutline"),/NFT holder/);
    await at("lLock").check();
    assert.match(await txt("lOutline"),/Permanently locked/);
    await page.click("#lResearch summary");
    await at("lResearchAddress").fill("<invalid>");
    assert.equal(await page.locator("#lResearchLinks a").count(),0);
    assert(await at("lResearchCheck").isDisabled());
    await at("lResearchAddress").fill(V2_PROGRAM);
    const links=await page.locator("#lResearchLinks a").evaluateAll(as=>as.map(a=>[a.target,a.rel,a.pathname+a.search]));
    assert.deepEqual(links.map(a=>a[2]),["/p/"+V2_PROGRAM+"/mainnet-beta","/directory/submit?program="+V2_PROGRAM,"/bounties/post?program="+V2_PROGRAM]);
    assert(links.every(a=>a[0]==="_blank" && a[1].includes("noopener")));
    await at("lResearchCheck").click();
    assert.match(await txt("lResearchStatus"),/Could not verify/);
    assert.equal(await terms(),original);
    await fit();
    if(process.env.LAUNCH_SHOTS) await page.screenshot({path:web+"test/v2-program-"+width+".png"});
    await page.evaluate(()=>window.testReset());
    assert.equal(await at("lResearchAddress").inputValue(),"");
    assert.deepEqual(errors,[]);
    console.log(width+"px passed opening quote, fee splits, LP status, read-only program checks and proof links");
    await page.close();
  }
} finally {await browser.close();}
