// Offline portfolio accounting. The browser lifecycle tests at the end use
// BROWSER_DRIVER (as in ui.mjs), with all external traffic intercepted.
import test from "node:test";
import assert from "node:assert/strict";
import { PublicKey } from "@solana/web3.js";
import { TOKEN, TOKEN_2022, WSOL } from "../src/amm.js";
import { TRUSTED } from "../src/tokens.js";
import { portfolioData, priceMove, readHoldings } from "../src/portfolio.js";
import { positionState } from "../src/v2.js";

const pk = n => new PublicKey(new Uint8Array(32).fill(n));
const address = k => k.toBase58();
const id = n => address(pk(n));
const sol = address(WSOL), lsol = Object.keys(TRUSTED).find(k => TRUSTED[k] === "lSOL");
const user = pk(12), connection = {};
const asset = (mint,amount,decimals=0) => ({mint,amount,decimals});
const held = (assets=[],native=null) => ({balances:new Map(assets.map(t => [t.mint,t])),native,issues:[]});
const info = mint => ({mint,verified:true,usd:mint===sol ? 150 : 1});
const base = () => ({user,connection,loadedOnce:true,pools:[],unstakes:[],lsol,
  v2:{status:"ready",reader:connection,account:user,positions:[],pools:[]}});
const parsed = (mint,amount,decimals,extras={}) => ({account:{data:{parsed:{info:{
  mint,owner:address(user),tokenAmount:{amount:String(amount),decimals},...extras,
}}}}});

test("combine token accounts exactly, keeping native, wrapped, frozen and Token-2022 distinct",async()=>{
  const result = await readHoldings({
    async getBalance() {return 500;},
    async getParsedTokenAccountsByOwner(owner,{programId}) {
      assert(owner.equals(user));
      return {value:programId.equals(TOKEN) ? [
        parsed(id(2),9007199254740993n,6),parsed(id(2),2n,6,{state:"frozen"}),
        parsed(sol,1000n,9),parsed(id(3),0n,6),
      ] : [parsed(id(4),9n,4)]};
    },
  },user);
  assert.deepEqual(result.native,asset(sol,500n,9));
  assert.equal(result.balances.get(sol).amount,1000n);
  assert.equal(result.balances.get(id(2)).amount,9007199254740995n);
  assert.equal(result.balances.get(id(2)).frozen,2n);
  assert.equal(result.balances.get(id(4)).amount,9n);
  assert.equal(result.balances.size,3);
  assert.deepEqual(result.issues,[]);
});

test("partial wallet reads reject wrong owners and malformed amounts without echoing provider errors",async()=>{
  const result = await readHoldings({
    async getBalance(){throw Error("private");},
    async getParsedTokenAccountsByOwner(owner,{programId}){
      if (programId.equals(TOKEN_2022)) throw Error("private");
      return {value:[parsed(id(1),1,4,{owner:id(3)}),parsed(id(2),-1,3),parsed(id(2),7,4)]};
    },
  },user);
  assert.equal(result.native,null);
  assert.deepEqual(result.issues,["SOL balance","some token accounts","Token-2022 balances"]);
  assert.equal(result.balances.size,1);
  assert.equal(result.balances.get(id(2)).amount,7n);
});

test("reject duplicate account rows, out-of-range balances and inconsistent RPC program ownership",async()=>{
  const row = {...parsed(id(3),1,6),pubkey:pk(4)};
  const wrong = parsed(id(3),100,6);
  wrong.account.owner = TOKEN_2022;
  const result = await readHoldings({
    async getBalance(){return 0;},
    async getParsedTokenAccountsByOwner(owner,{programId}) {
      return {value:programId.equals(TOKEN)?[row,row,wrong,null,parsed(id(3),1n<<64n,6)]:[]};
    },
  },user);
  assert.equal(result.balances.get(id(3)).amount,1n);
  assert.deepEqual(result.issues,["some token accounts"]);
});

test("stake accounts require this wallet's withdrawal authority and lSOL is counted only once",()=>{
  const s = base();
  s.stakePool = {mint:new PublicKey(lsol),supply:100n,totalLamports:110n};
  s.epoch = {epoch:100};
  s.unstakes = [101n,99n,(1n<<64n)-1n].map((deactivationEpoch,i)=>({
    state:2,withdrawer:user,pubkey:pk(i+1),lamports:1_000_000_000n,deactivationEpoch,
  }));
  s.unstakes.push({...s.unstakes[0],withdrawer:pk(16)});
  const data = portfolioData(s,held([asset(lsol,1_000_000_000n,9)],asset(sol,2_000_000_000n,9)),info);
  assert.equal(data.total,915);
  assert.equal(data.wallet.length,1);
  assert.deepEqual(data.staking.map(t=>t.status),["liquid","cooling","ready","active"]);
  assert.deepEqual(data.groups.map(g=>g.amount),[300,0,615,0]);
  s.unstakesReady = false;
  assert.equal(portfolioData(s,held(),info).total,0);
  s.stakeError = true;
  assert.equal(portfolioData(s,held([asset(lsol,1_000_000_000n,9)]),info).staking[0].value,null);
});

test("exclude unverified marks, missing and negative prices, even with high supply",()=>{
  const data = portfolioData(base(),held([asset(id(4),1n),asset(id(5),10n**18n),asset(id(6),1n),asset(id(7),1n)]),
    mint => ({mint,verified:mint!==id(5),usd:mint===id(4)?Infinity:mint===id(6)?-1:1}));
  assert.equal(data.total,1);
  assert.equal(data.unpriced,3);
  assert.equal(data.wallet[0].mint,id(7));
  assert.equal(data.wallet[1].value,null);
});

test("v1 LP receipts become proportional real reserves with fees already included",()=>{
  const s = base();
  s.pools = [{address:pk(1),lpMint:pk(2),mintA:pk(3),mintB:pk(4),decA:0,decB:0,
    shares:10n,resA:105n,resB:50n}];
  const data = portfolioData(s,held([asset(id(2),3n)]),info);
  assert.equal(data.wallet.length,0);
  assert.deepEqual(data.positions[0].principal.map(a=>a.amount),[31n,15n]);
  assert.deepEqual(data.groups.map(g=>g.amount),[0,46,0,0]);
});

function v2State() {
  const s = base();
  const pool = {version:2,address:pk(1),mintA:pk(2),mintB:pk(3),liquidity:1000n,
    decA:0,decB:0,virtB:99999n,byTime:true,clock:{unixTime:200n},
    a:{reserve:5000n},b:{reserve:2000n},infoA:{fee:{bps:100n,maximum:10n}},infoB:{},
    accA:1n<<64n,accB:0n};
  const pos = positionState(pool,{owner:user,pool:pool.address,nft:pk(5),permanent:10n,
    cliff:300n,periods:0n,unlocked:100n,vesting:20n,released:0n,
    checkpointA:0n,checkpointB:0n,pendingA:0n,pendingB:2n});
  s.v2.pools = [pool]; s.v2.positions = [pos];
  return s;
}

test("v2 excludes vesting, permanent principal, virtual reserves and NFT, includes net earned fees",()=>{
  const s = v2State();
  const data = portfolioData(s,held([asset(id(5),1n)]),info);
  assert.equal(data.wallet.length,0);
  assert.equal(data.positions.length,1);
  const p = data.positions[0];
  assert.equal(p.pos.locked,20n);
  assert.deepEqual(p.principal.map(a=>a.amount),[495n,200n]);
  assert.deepEqual(p.fees.map(a=>a.amount),[128n,2n]);
  assert.deepEqual(data.groups.map(g=>g.amount),[0,695,0,130]);
  assert.equal(data.total,825);
});

test("fee-only positions retain net earnings but unavailable, stale or blocked pools add nothing",()=>{
  const s = v2State();
  s.v2.positions[0].available = 0n;
  assert.equal(portfolioData(s,held(),info).total,130);
  for (const flag of ["positionBlocked","blocked","impaired"]) {
    const changed = v2State();
    changed.v2.pools[0][flag] = true;
    const data = portfolioData(changed,held(),info);
    assert.equal(data.total,0);
    assert(data.positions[0].invalid);
  }
  for (const props of [{positionError:true},{status:"unavailable"},{account:pk(4)},{reader:{}}]) {
    const changed = v2State();
    Object.assign(changed.v2,props);
    const data = portfolioData(changed,held(),info);
    assert.equal(data.total,0);
    assert.equal(data.positions.length,0);
    assert(data.issues.includes("v2 positions"));
  }
});

test("created token cards require a valid v2 launch shape and matching pool creator",()=>{
  const s = base(), p = {...v2State().v2.pools[0],creator:user,decA:6,mode:1,progA:TOKEN,progB:TOKEN};
  s.v2.pools = [p,{...p,creator:pk(5)},{...p,adjustable:true},{...p,mode:2},
    {...p,infoA:{mintAuthority:user}},{...p,impaired:true},{...p,progA:TOKEN_2022}];
  const data = portfolioData(s,held(),info);
  assert.deepEqual(data.created,[p]);
  assert.equal(data.total,0);
});

test("price movement only compares matching quantities with valid observations",()=>{
  const t = {usd:10,amount:1n,decimals:6};
  assert.equal(priceMove({...t,usd:12.5},t),25);
  assert.equal(priceMove({...t,amount:2n},t),null);
  assert.equal(priceMove({...t,decimals:5},t),null);
  assert.equal(priceMove({...t,usd:null},t),null);
  assert.equal(priceMove({...t,usd:-1},t),null);
  assert.equal(priceMove(t),null);
});

if (process.env.BROWSER_DRIVER) test("wallet lifecycle, no stale data, position actions and narrow screens",async()=>{
  const {chromium} = await import(process.env.BROWSER_DRIVER);
  const {build} = await import("esbuild");
  const {readFile} = await import("node:fs/promises");
  const {fileURLToPath} = await import("node:url");
  const browser = await chromium.launch({headless:true});
  try {
    const page = await browser.newPage({viewport:{width:1280,height:1100}});
    const errors = [];
    page.on("pageerror",e=>errors.push(e.message));
    await page.route("**/*",route => route.abort());
    const css = await Promise.all(["style.css","portfolio.css"].map(path =>
      readFile(new URL("../"+path,import.meta.url),"utf8")));
    await page.setContent(`<style>${css.join("\n")}</style><main class="wrap"><div id="portfolioRoot"></div></main>`);
    const {outputFiles} = await build({
      stdin:{contents:`
        import {setupPortfolio} from "./portfolio.js";
        import {PublicKey} from "@solana/web3.js";
        import {remember,TRUSTED} from "./tokens.js";
        import {TOKEN} from "./amm.js";
        const root=document.getElementById("portfolioRoot");
        const pk = n=>new PublicKey(new Uint8Array(32).fill(n));
        const key = p=>p.toBase58();
        const [sol,usd]=Object.keys(TRUSTED);
        const lsol=Object.keys(TRUSTED).find(k=>TRUSTED[k]==="lSOL");
        const mock=(mint,usd,symbol=TRUSTED[mint])=>remember({mint,symbol,usd,trusted:!!TRUSTED[mint]});
        mock(sol,150);mock(usd,1);mock(lsol,155);
        mock(key(pk(11)),500,"<script>alert(0)</script>");
        const pool={address:pk(1),lpMint:pk(2),shares:100n,resA:10000000000n,resB:1500000000n,
          mintA:new PublicKey(sol),mintB:new PublicKey(usd),decA:9,decB:6};
        const market={...pool,address:pk(6),version:2,creator:pk(24),mintA:new PublicKey(usd),mintB:new PublicKey(sol),
          decA:6,decB:9,liquidity:500n,virtB:1n,byTime:true,mode:1,infoA:{},infoB:{},progA:TOKEN,progB:TOKEN,
          a:{reserve:12000000000n},b:{reserve:100000000000n}};
        const s={user:null,connection:{},pools:[pool],loadedOnce:true,lsol,unstakes:[],unstakesReady:true,
          stakePool:{mint:new PublicKey(lsol),totalLamports:11n,supply:10n},v2:{status:"ready",pools:[market]}};
        const owned = (mint,amount,decimals=9)=>[mint,{mint,amount,decimals}];
        const fixture = {native:{mint:sol,amount:28301000000n,decimals:9},balances:new Map([
          owned(key(pk(2)),10n,0),owned(lsol,4000000000n),owned(usd,2800000000n,6),
          owned(key(pk(11)),1n,0)]),issues:[]};
        const state=window.state={events:[],calls:0,reads:0,refreshes:0};
        function select(n) {
          s.user=n ? pk(n) : null;
          Object.assign(s.v2,{reader:s.connection,account:s.user,positions:[{pool:market.address,nft:pk(8),owner:s.user,
            permanent:100n,locked:50n,available:20n,netClaimA:30000000n,netClaimB:10000000n}]});
          api.render();
        }
        const api=window.api=setupPortfolio({root,snapshot:()=>s,
          connect:()=>select(24),manageV1:k=>state.events.push(k),manageV2:(p,nft)=>state.events.push(nft),
          refresh:async()=>{state.refreshes++},
          read:async(reader,user)=>{
            state.reads++;
            if(user.equals(pk(25))) return new Promise(resolve=>{
              state.finish=()=>resolve({...fixture,native:{mint:sol,amount:999000000000n,decimals:9}});
            });
            return fixture;
          },updatePrices:async()=>{},
          dayPrices:async signal=>{
            if (s.user.equals(pk(25))) return new Promise(resolve=>{
              state.lateQuote=()=>resolve({observed:Date.now(),quotes:{[sol]:{decimals:9,usd:150,change:95}}});
            });
            return {observed:Date.now(),quotes:{[sol]:{decimals:9,usd:150,change:-4.25}}};
          },
          extras:({owner,connection,presales,proofs,signal,onReceipts})=>{
            state.calls++;
            if(signal.aborted || connection!==s.connection || !owner.equals(s.user)) throw Error();
            if(owner.equals(pk(25))) state.late=()=>{presales.textContent="stale";state.aborted=signal.aborted;};
            presales.innerHTML='<div class="pf-line pf-extra-line"><div><b>Test presale</b><small>1 SOL contributed</small></div><a class="pf-action">Review</a></div>';
            if(owner.equals(pk(24))){
              for(const kind of ["claim","refund","refund"]){
                const d=document.createElement("div");
                d.className="pf-line";
                const button=document.createElement("button");
                button.dataset.collect=kind;button.textContent=kind;button.onclick=()=>state.events.push("payment");
                d.append(button);presales.append(d);
              }
            }
            onReceipts();
            proofs.innerHTML='<div class="pf-note"><strong>1 SOL</strong><small>Net bounty payouts</small></div>';
          },
        });
        window.choose=select;
        window.changeConnection=()=>{s.connection={};s.v2.reader=s.connection;api.render()};
        window.toggleStake=on=>{
          s.epoch={epoch:1};s.unstakes=on?[{pubkey:pk(7),withdrawer:s.user,lamports:1n,state:1}]:[];
          api.render();
        };
        window.changePrice=()=>{mock(sol,165);api.render()};
        api.show(true);
      `,resolveDir:fileURLToPath(new URL("../src/",import.meta.url))},
      bundle:true,write:false,define:{global:"globalThis","process.env.NODE_ENV":'"production"'},
    });
    await page.addScriptTag({content:outputFiles[0].text});
    assert.equal(await page.locator("[data-connect]").count(),1);
    assert.equal(await page.evaluate(()=>state.reads),0);
    await page.click("[data-connect]");
    await page.waitForSelector(".pf-body[aria-busy='false']",{timeout:3000});
    assert.equal(await page.locator(".pf-total strong").innerText(),"$9,116.65");
    assert.equal(await page.locator("#portfolioRoot script").count(),0);
    assert.equal(await page.locator("[data-block=launches] .pf-line").count(),1);
    await page.evaluate(()=>{api.show(true);api.render();api.render()});
    assert.equal(await page.evaluate(()=>state.calls),1);
    assert.match(await page.locator(".pf-move").first().textContent(),/-4.25% 24h/);
    assert.match(await page.locator("[data-review=refund]").textContent(),/2 Fair Launch refunds/);
    await page.evaluate(()=>window.toggleStake(true));
    for (const [action,match] of [["claim","[data-collect=claim]"],["refund","[data-collect=refund]"],["fees","[data-position='1']"],["stake","[data-inactive]"]]) {
      await page.click("[data-review="+action+"]");
      assert(await page.evaluate(sel=>document.activeElement.matches(sel) || !!document.activeElement.querySelector(sel),match));
    }
    assert.deepEqual(await page.evaluate(()=>state.events),[]);
    await page.evaluate(()=>window.toggleStake(false));
    assert.equal(await page.locator("[data-review=stake]").count(),0);
    await page.click("[data-position='0']");
    await page.click("[data-position='1']");
    assert.deepEqual(await page.evaluate(()=>state.events),[id(1),id(8)]);
    for (const width of [1280,768,390,320]) {
      await page.setViewportSize({width,height:1100});
      await page.evaluate(w=>{document.documentElement.dataset.theme=w===390?"night":"light";window.scrollTo(0,0);},width);
      assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth),width);
      assert.equal(await page.locator(".pf-total strong").isVisible(),true);
    }
    await page.click("[data-reload]");
    await page.waitForSelector(".pf-body[aria-busy='false']");
    assert.deepEqual(await page.evaluate(()=>[state.calls,state.refreshes,state.reads]),[2,1,2]);
    await page.evaluate(()=>api.refreshExtras());
    assert.equal(await page.evaluate(()=>state.calls),3);
    await page.evaluate(()=>choose(25));
    await page.evaluate(()=>choose(24));
    await page.evaluate(()=>{state.finish();state.late();state.lateQuote();});
    assert.match(await page.locator(".pf-move").first().textContent(),/-4.25% 24h/);
    assert.equal(await page.evaluate(()=>state.aborted),true);
    assert.equal(await page.locator(".pf-total strong").innerText(),"$9,116.65");
    assert.doesNotMatch(await page.locator("#portfolioRoot").innerText(),/stale/);
    await page.evaluate(()=>api.refreshBalances());
    assert.deepEqual(await page.evaluate(()=>[state.calls,state.reads]),[5,5]);
    await page.evaluate(()=>window.changePrice());
    assert.match(await page.locator(".pf-hold .pf-compact").first().innerText(),/10% visit/);
    await page.evaluate(()=>window.changeConnection());
    assert.deepEqual(await page.evaluate(()=>[state.calls,state.reads]),[6,6]);
    await page.evaluate(()=>choose(null));
    assert.equal(await page.locator(".pf-total").count(),0);
    await page.evaluate(()=>{api.show(false);choose(24)});
    assert.equal(await page.locator("#portfolioRoot").innerText(),"");
    assert.deepEqual(errors,[]);
  } finally { await browser.close(); }
});
