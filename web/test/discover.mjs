// Offline mainnet-shaped fixtures. Set BROWSER_DRIVER to the local Playwright
// module, as for ui.mjs, to include the responsive browser and lifecycle test.
import test from "node:test";
import assert from "node:assert/strict";
import { PublicKey } from "@solana/web3.js";
import { TRUSTED } from "../src/tokens.js";
import { V2_PROGRAM as amm } from "../src/v2deployment.js";
import { readDiscoverFeed, discoverMarkets, discoverIndex, searchDiscover } from "../src/discover.js";

const key=n=>new PublicKey(new Uint8Array(32).fill(n)).toBase58();
const cluster="mainnet-beta",market="AE7m5Xh5aSFEBLsxV2Jukm87yswsC7QnNAt8iSvLkJEj";
const [sol,usdc,usdt,lean,lsol]=Object.keys(TRUSTED), creator=key(9);
const now=Math.floor(Date.now()/1000), when=d=>new Date((now+d)*1000).toISOString();
const program={address:amm,cluster,name:"Lean AMM v2",records_here:true,build_match:"none",
  facts:{read_at:now-100,frozen:"upgradeable"},counts:{model:5,source:0,bytecode:0},free_count:1};
const sale={presale:key(2),mint:key(3),launcher:creator,program:amm,name:"Tidal Protocol",symbol:"TIDE",
  opens:when(5000),closes:when(90000),raised:"0",maximum:"450",currency:"SOL",phase:"notice",full:false,
  starting_fdv:{soft:97.5,hard:877.5,current:null},
  creatorStats:{total:5,launched:3,refunding:1,cancelled:0}};
const proof={id:"a".repeat(64),kind:"free",title:"Reserves stay positive after a swap",program:amm,
  prover:key(10),time:now-120,status:"accepted"};
const bounty={address:key(20),market,statement:{title:"Prove the fee cap holds on every swap",cluster},
  program_id:amm,kind:"sol",expiry:now+6000,reward:"1000000000",state:"open",
  chain_state:{},canonical:true,submission_enabled:true,superseded:false,posted:{time:now-1200}};
const pair={id:key(40),base:lean,quote:sol,pool:{program:amm,creator},version:"v2",volume:12490.53,
  price:0.00001921,change:1.24,trades:100,volumeLowerBound:true};
const pairs=[
  pair,{...pair,id:key(41),base:sol,quote:usdc,volume:42250,price:124.76,change:-2.41,volumeLowerBound:false},
  {...pair,id:key(42),base:lsol,quote:sol,volume:4123,price:151.21,change:null,version:"v1",pool:{}},
  {...pair,id:key(43),base:usdt,quote:usdc,volume:null,price:1.001,change:-0.1,pool:{program:amm,creator:key(4)}},
  {...pair,id:key(44),version:"meteora",external:true,volume:10200,price:0.00001925,change:1.07},
];
const feeds={
  programs:{cluster,programs:[
    program,{...program,address:key(5),name:"Lean AMM",counts:{bytecode:0,source:0,model:0},free_count:0},
    {...program,address:key(6),name:"Percolator",counts:{bytecode:0,source:0,model:0},free_count:4,
      facts:{frozen:"frozen",read_at:now-30}},
    {...program,address:key(7),name:"Swap vault",counts:{bytecode:1,model:2,source:1},free_count:0,build_match:"stale"},
  ]},
  sales:{cluster,presales:[{...sale,presale:key(18),name:"Harbor",symbol:"HBR",launcher:key(23),mint:key(87),phase:"open",opens:when(-100),raised:"189.42"},sale],unreadable:0},
  proofs:{cluster,market,partial:false,items:[proof,
    {...proof,id:bounty.address,index:0,kind:"vault",status:"paid",title:bounty.statement.title},
    {...proof,id:"b".repeat(64),title:"Minimum shares remain locked under every withdrawal"},
  ]},
  bounties:{bounties:[bounty,{...bounty,address:key(19),state:"closed",statement:{cluster,title:"Prove the pool invariant after swaps"}}]},
};
const loadEntries=source=>Object.fromEntries(Object.entries(source).map(([k,v])=>[k,readDiscoverFeed(k,v)]));
const index=discoverIndex({...loadEntries(feeds),markets:discoverMarkets(pairs,key(5))},now);

test("mainnet and vault boundaries, failed scans and malformed rows",()=>{
  for(const k of ["programs","proofs","sales"])assert.throws(()=>readDiscoverFeed(k,{...feeds[k],cluster:"devnet"}));
  assert.throws(()=>readDiscoverFeed("proofs",{...feeds.proofs,market:key(2)}));
  assert.throws(()=>readDiscoverFeed("sales",{cluster,presales:[],unreadable:-1}));
  const missing=readDiscoverFeed("sales",{cluster,presales:[sale,{...sale,launcher:"/bad"}],unreadable:0});
  assert.equal(missing.rows.length,1);
  assert(missing.partial);
  assert(readDiscoverFeed("sales",{...feeds.sales,truncated:true}).partial);
  const bad=readDiscoverFeed("bounties",{bounties:[{...bounty,market:key(8)},{...bounty,statement:{cluster:"devnet"}}]});
  assert(bad.partial);
  assert.equal(bad.rows.length,0);
});

test("Discover preserves the opening pool projection and wallet rules",()=>{
  const custom={...sale,custom_token:true,virtual_curve:true,wallet_cap_bps:200,wallet_cap:"1.25",
    opening_pool_fdv:{soft:50,hard:250,current:null},token_supply:"1000000"};
  const [row]=readDiscoverFeed("sales",{cluster,presales:[custom],unreadable:0}).rows;
  assert.deepEqual(row.opening_pool_fdv,custom.opening_pool_fdv);
  assert.equal(row.token_supply,custom.token_supply);
  assert.equal(row.features[0],"Custom token controls");
  assert.match(row.features.at(-1),/2% per wallet/);
});

test("only counted statements, accepted proof receipts and separate build warnings",()=>{
  const p=index.byProgram.get(amm);
  assert.equal(p.scope,"6 model");
  assert.equal(p.build,"No build pin");
  assert.equal(index.byProgram.get(key(5)).hasProof,false);
  assert.equal(index.byProgram.get(key(7)).flags,true);
  assert.equal(index.programs[0].id,key(6));
  const free=readDiscoverFeed("proofs",{...feeds.proofs,items:[proof,proof,{...proof,id:"c".repeat(64),status:"pending"},
    {...proof,kind:"vault",index:1,id:key(16),status:"lapsed"}]});
  assert.equal(free.rows.length,1);
  assert.equal(free.rows[0].href,"/proofs/"+proof.id);
  assert.equal(index.proofs.find(p=>p.paid).program,amm);
});

test("markets rank reported volume and bind evidence to program addresses only",()=>{
  assert.equal(index.markets[0].id,key(41));
  assert.equal(index.markets[1].floor,true);
  assert.equal(discoverMarkets([{...pair,pool:{}}],key(5)).rows[0].program,null);
  assert.equal(discoverMarkets([{...pair,pool:{...pair.pool,address:key(25)}}],key(5)).rows[0].program,null);
  assert.equal(index.markets.at(-1).volume,null);
  assert.equal(index.markets.find(p=>p.external).program,null);
  assert.equal(index.markets.find(p=>p.id===key(42)).program,key(5));
  assert.equal(discoverMarkets([{...pair,pool:{program:key(5)}}],key(5)).rows[0].program,null);
  assert.equal(index.markets[1].href,"/?t="+lean+"&market="+pair.id+"#token");
});

test("open status requires a current, canonical mainnet vault that accepts submissions",()=>{
  assert(index.bounties[0].open);
  assert.equal(index.bounties[0].reward,1);
  for(const change of [{superseded:true},{canonical:false},{state:"closed"},{expiry:now},{chain_state:null},{submission_enabled:false}]){
    const rows=readDiscoverFeed("bounties",{bounties:[{...bounty,...change}]});
    assert.equal(discoverIndex({bounties:rows},now).bounties[0].open,false);
  }
});

test("upcoming sales, expired records and creator wallets resolve separately",()=>{
  assert.equal(index.sales[0].id,sale.presale);
  assert.equal(discoverIndex(loadEntries(feeds),now+100000).sales.length,0);
  const c=index.creators.find(c=>c.id===creator);
  assert.equal(c.stats.launched,3);
  assert.equal(c.sales.length,1);
  assert.equal(c.markets.length,2);
  assert.equal(readDiscoverFeed("sales",{...feeds.sales,presales:[{...sale,creatorStats:{...sale.creatorStats,total:0}}]}).rows[0].stats,null);
});

test("one local search handles mints, wallets, titles, program relationships and receipt IDs",()=>{
  assert.equal(searchDiscover(index,"TIDE").sales[0].mint,sale.mint);
  assert.deepEqual(searchDiscover(index,"Fair Launches").sales,index.sales);
  assert.equal(searchDiscover(index,"upcoming Fair Launch").sales[0].mint,sale.mint);
  assert.equal(searchDiscover(index,lean).markets.length,2);
  const other={...index.markets[0],base:usdc,quote:sol,name:"USDC / SOL",venue:"Lean AMM v2"};
  assert.equal(searchDiscover({...index,markets:[other,...index.markets]},"lean").markets.includes(other),false);
  assert.equal(searchDiscover(index,creator).markets.length,2);
  assert.equal(searchDiscover(index,proof.id).proofs.length,1);
  assert.equal(searchDiscover(index,"fee cap").bounties.length,1);
  assert.equal(searchDiscover(index,"lean amm v2").programs.length,1);
  assert.equal(searchDiscover(index,amm).proofs.length,3);
  assert.equal(searchDiscover(index,amm.replace("E","F")).proofs.length,0);
  assert.equal(searchDiscover(index,"model").programs.length,3);
});

if(process.env.BROWSER_DRIVER)test("Discover lifecycle, links, search, responsive cards and escaped feed data",async()=>{
  const {chromium}=await import(process.env.BROWSER_DRIVER);
  const {build}=await import("esbuild");
  const {readFile}=await import("node:fs/promises");
  const {fileURLToPath}=await import("node:url");
  const browser=await chromium.launch({headless:true});
  try{
    const page=await browser.newPage({viewport:{width:1340,height:980}});
    const errors=[];
    page.on("pageerror",e=>errors.push(e.message));
    const styles=await Promise.all(["style.css","discover.css"].map(path=>readFile(new URL("../"+path,import.meta.url),"utf8")));
    await page.route("**/*",route=>route.request().isNavigationRequest()?
      route.fulfill({contentType:"text/html",body:`<style>${styles.join("\n")}</style><main class="wrap"><div id="discoverRoot"></div></main>`}):route.abort());
    await page.route("**/api/market?feed=prices",route=>route.fulfill({json:{
      observed:Date.now(),quotes:{[sol]:{decimals:9,usd:100}}
    }}));
    await page.goto("https://discover.invalid/discover?q=TIDE");
    const {outputFiles}=await build({stdin:{contents:`
      import {setupDiscover} from "./discover.js";
      window.setupDiscover=setupDiscover;
    `,resolveDir:fileURLToPath(new URL("../src/",import.meta.url))},
      bundle:true,write:false,define:{global:"globalThis","process.env.NODE_ENV":'"production"'}});
    await page.addScriptTag({content:outputFiles[0].text});
    await page.evaluate(({pairs,feeds,v1})=>{
      const maps={"/api/programs?cluster=mainnet-beta":"programs","/api/bounties":"bounties",
        "/presales.json":"sales","/api/proof-activity":"proofs"};
      const state=window.state={reads:0,stars:[],feeds};
      window.api=setupDiscover({root:document.getElementById("discoverRoot"),legacyProgram:v1,
        markets:{snapshot:async()=>pairs,toggleSaved:id=>!!state.stars.push(id)},
        read:async(path,signal)=>{
          if(signal.aborted || !maps[path])throw Error();
          state.reads++;
          if(state.fail && maps[path]==="proofs")throw Error("internal error");
          if(state.defer && maps[path]==="sales")return new Promise(resolve=>{
            state.finish=()=>resolve({cluster:"mainnet-beta",presales:[],unreadable:0});state.signal=signal;
          });
          return feeds[maps[path]];
        }});
      api.render();
    },{pairs,feeds,v1:key(5)});
    assert.equal(await page.evaluate(()=>state.reads),0);
    await page.evaluate(()=>api.show(true));
    const root=page.locator("#discoverRoot");
    assert.equal(await root.locator("input").inputValue(),"TIDE");
    assert.equal(await root.locator(".dc-sale").count(),1);
    await page.click("[data-discover-clear]");
    await page.waitForSelector(".dc-market.dc-item",{timeout:3000});
    assert.equal(await page.evaluate(()=>state.reads),4);
    assert.equal(await root.locator(".dc-sales h2").textContent(),"Fair Launches");
    await root.locator(".dc-opening b").filter({hasText:"≈ $9.75K–$87.8K"}).first().waitFor({timeout:3000});
    assert.equal(await root.locator(".dc-sales .dc-heading a").getAttribute("href"),"/presales");
    assert.equal(await root.locator(".dc-sale .dc-line > a").first().getAttribute("href"),"/presales/"+sale.presale);
    assert.match(await root.locator(".dc-creator").first().textContent(),/5 Fair Launches/);
    assert.doesNotMatch(await root.textContent(),/presale|Fair Launchs/i);
    assert.equal(await root.locator(".dc-creator .dc-line").first().getAttribute("href"),"/presales/creator/"+creator+"/mainnet-beta");
    assert.equal(await root.locator(".dc-markets .dc-program-link a").first().getAttribute("href"),"/p/"+amm);
    assert.equal(await root.locator(".dc-entry > a").first().getAttribute("href"),"/proofs/"+proof.id);
    assert.equal(await root.locator(".dc-markets .dc-receipt").count(),3);
    await root.locator(".dc-star").first().click();
    assert.deepEqual(await page.evaluate(()=>state.stars),[key(41)]);
    for(const width of [1340,1024,768,390,320]){
      await page.setViewportSize({width,height:980});
      await page.evaluate(width=>{document.documentElement.dataset.theme=width===390?"night":"light";window.scrollTo(0,0)},width);
      assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth),width);
      assert(await root.locator(".dc-search").isVisible());
    }
    await page.keyboard.press("/");
    await page.keyboard.type("fee cap");
    assert.equal(await root.locator(".dc-vault").count(),1);
    assert.equal(await root.locator(".dc-entry").count(),1);
    assert.equal(new URL(page.url()).searchParams.get("q"),"fee cap");
    await root.locator(".dc-tabs [data-category=bounties]").click();
    assert.equal(await root.locator(".dc-entry").count(),0);
    assert.equal(await page.evaluate(()=>state.reads),4);
    await root.locator("[data-discover-clear]").click();
    await root.locator(".dc-tabs [data-category=all]").click();
    await page.evaluate(()=>{
      state.feeds.sales.presales[0].name="<script>alert(1)</script>";
      state.fail=true;state.defer=true;api.show(false);api.show(true);
    });
    await page.evaluate(()=>{api.show(false);state.defer=false;api.show(true);state.finish()});
    assert(await page.evaluate(()=>state.signal.aborted));
    assert.equal(await root.locator(".dc-sale").count(),2);
    assert.equal(await root.locator("script").count(),0);
    assert.match(await root.locator(".dc-proofs").innerText(),/unavailable/i);
    assert.doesNotMatch(await root.innerText(),/internal error/);
    assert.deepEqual(errors,[]);
  } finally {await browser.close()}
});
