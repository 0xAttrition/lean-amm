// Read-only valuation tests with a fixed exchange rate and no network.
import assert from "node:assert/strict";
import { test } from "node:test";
import { launchTerms, openingValue, poolValue, usdRate, warmLaunchPrices } from "../src/launchValuation.js";
import { SOL, TRUSTED } from "../src/dayPrices.js";
import { launchCurve } from "../src/v2curve.js";
const mint = ticker=>Object.keys(TRUSTED).find(m=>TRUSTED[m]===ticker);
const now=Date.now();
const sample={observed:now,quotes:{
  [SOL]:{usd:100,decimals:9},[mint("USDC")]:{usd:0.98,decimals:6},[mint("USDT")]:{usd:0.99,decimals:6}
}};
const sale={currency:"SOL",maximum:"250",raised:"5",starting_fdv:{soft:97.5,hard:487.5,current:null}};

test("Fair Launch uses the projected allocation or range, independent of contributions",()=>{
  const view=(s,data=sample)=>openingValue(s,data,now);
  assert.equal(view(sale).text,"≈ $9.75K–$48.8K");
  assert.equal(view({...sale,currency:"USDC"}).text,"≈ $95.6–$478");
  assert.equal(view({...sale,raised:"90",starting_fdv:{...sale.starting_fdv,current:175.5}}).text,"≈ $17.6K");
  assert.equal(view(sale,{...sample,observed:now-180001}).text,"≈ 97.5–488 SOL");
  assert.equal(view(sale,{}).text,"≈ 97.5–488 SOL");
  for (const f of [null,{}, {soft:5,hard:3},{soft:1,hard:Infinity},{soft:"1",hard:2},
      {soft:2,hard:5,current:1},{soft:2,hard:5,current:6},{soft:2,hard:5,current:NaN}])
    assert.equal(view({...sale,starting_fdv:f}),null);
});

test("Creator pool valuation uses effective reserves, not the sale price",()=>{
  const x={...sale,virtual_curve:true,custom_token:true,mint_mode:"retain",token_supply:"1000000",
    wallet_cap:"3.141592653",wallet_cap_bps:200,adjustable:true,trade_fee_ppb:3000000,variable_fee:true};
  assert.equal(openingValue(x,sample,now),null);
  const f={soft:120,hard:300,current:205};
  const v=openingValue({...x,opening_pool_fdv:f},sample,now);
  assert.equal(v.text,"≈ $20.5K");
  assert.equal(v.price,"0.000205 SOL per token");
  assert.match(v.title,/virtual reserves/);
  assert.deepEqual(launchTerms(x),["Mint authority retained","Virtual reserves","Adjustable pool",
    "0.3% starting base fee","2% per wallet · 3.141592653 SOL now"]);
  assert.deepEqual(launchTerms({wallet_cap:"invalid",wallet_cap_bps:200}),[]);
  assert.deepEqual(launchTerms({currency:"USDC",wallet_cap:"1.25"}),["1.25 USDC per wallet"]);
});

test("References require the actual mint, matching decimals and fresh positive dollars",()=>{
  assert.equal(usdRate(mint("lSOL"),9,1.25,sample,now).usd,125);
  assert.equal(usdRate(mint("USDT"),6,null,sample,now).usd,.99);
  assert.equal(usdRate(mint("lSOL"),9,NaN,sample,now),null);
  assert.equal(usdRate("SOL",9,null,sample,now),null);
  assert.equal(usdRate(mint("USDC"),9,null,sample,now),null);
  for(const observed of [now-180001,now+30001,0,Infinity,"12"])
    assert.equal(usdRate(SOL,9,null,{...sample,observed},now),null);
  for (const usd of [0,Infinity,NaN,-20,"1"])
    assert.equal(usdRate(SOL,9,null,{observed:now,quotes:{[SOL]:{usd,decimals:9}}},now),null);
});

test("One-sided launches use effective reserves and whole supply for each shape",()=>{
  for(const preset of ["classic","gentle","balanced"]){
    const terms=launchCurve({supply:100000000000000n,fdv:5000000000n,quoteDecimals:6,cliff:3000000n,preset});
    assert.equal(poolValue({...terms,dec:6},{usd:0.98}),"≈ $4,900");
    assert.equal(poolValue({...terms,dec:6},null),null);
  }
  assert.equal(poolValue({supply:3n,virtualA:1n,virtualB:2n,dec:0},{usd:100}),"≈ $150");
});

test("Pages share one anonymous public read and ignore private or arbitrary mints",async t=>{
  const orig=global.fetch;
  t.after(()=>{global.fetch=orig;});
  let reads=0;
  global.fetch=async(url,options)=>{
    reads++;
    assert.equal(url,"/api/market?feed=prices");
    assert.equal(options.credentials,"omit");
    assert.equal(options.redirect,"error");
    return Response.json(sample);
  };
  await Promise.all([new Promise(warmLaunchPrices),new Promise(warmLaunchPrices)]);
  assert.equal(reads,1);
  assert.equal(openingValue(sale).text,"≈ $9.75K–$48.8K");
});
