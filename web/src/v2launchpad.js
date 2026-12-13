import { problem as projectProblem } from "./v2launchArt.js";
import { verifyLaunchSimulation } from "./v2simulation.js";
import { PublicKey } from "@solana/web3.js";
import * as next from "./v2bridge.js";
import * as tokens from "./tokens.js";
import { TOKEN } from "./amm.js";
import { protocolRate } from "./v2.js";
import { plain } from "./trade.js";
import { launchSettings,quoteName } from "./v2config.js";
import { launchMintTx,launchPoolTx,checkLaunchMint,atomicLaunchTx,launchTerms,textField,LSOL,SUPPLY,DECIMALS,LAUNCH_UNITS } from "./v2launch.js";

const $=id=>document.getElementById(id);
const show=(id,enabled)=>{ $(id).hidden=!enabled; };
const expect=(ok,reason)=>{ if(!ok) throw Error(reason); };
const storageKey=user=>"amm.v2.unfinished."+user.toBase58();

// Ask the feature that actually signs, not another feature on the wallet.
export function supportsV1(wallet) {
  const versions=wallet?.features?.["solana:signTransaction"]?.supportedTransactionVersions;
  return !!versions && Array.from(versions).some(v=>v===1 || v==="1");
}

function parsePending(value) {
  const item=JSON.parse(value);
  expect(tokens.isAddress(item.mint) && typeof item.lock==="boolean" &&
    ["empty","full"].includes(item.step),"Check the pending launch address.");
  const mint=new PublicKey(item.mint);
  const virtualB=BigInt(item.reserve),cliff=BigInt(item.fee);
  const quote=item.quote?new PublicKey(item.quote):LSOL,dec=item.dec??9;
  const supply=BigInt(item.supply??SUPPLY),virtualA=BigInt(item.virtualA??0);
  const expectedQuote=item.expectedQuote??null;
  const parts=typeof expectedQuote==="string"?expectedQuote.split("|"):[];
  expect(Number.isInteger(dec) && dec>=0 && dec<=255 &&
    ((!expectedQuote && quote.equals(LSOL) && dec===9 && !item.quote) ||
    (parts.length===5 && parts[0]===String(quote) && parts[1]===String(TOKEN) && parts[2]===String(dec))),
    "Check the pending quote mint.");
  const options={activation:BigInt(item.activation??0),schedule:item.schedule??0,
    periods:BigInt(item.periods??0),frequency:BigInt(item.frequency??0),reduction:BigInt(item.reduction??0)};
  launchTerms(virtualB,cliff,virtualA,supply,options);
  return {mint,quote,dec,supply,virtualA,virtualB,expectedQuote,cliff,...options,lock:item.lock,step:item.step};
}
export function launchpad(io,page) {
  const {esc, fact, toast}=io;
  let current=null, pending=null, checking=false;
  const settings=launchSettings(io,render);
  function restore() {
    if (current===io.user) return;
    current=io.user; pending=null; checking=false;
    $("lLegacy").checked=false; $("lManual").value=""; $("lStatus").textContent="";
    if (current) try {
      const item=localStorage.getItem(storageKey(current));
      if (item) pending=parsePending(item);
    } catch {}
  }
  function remember(user,item) {
    if (user!==io.user) throw Error("Reconnect the original wallet.");
    pending=item;
    const {mint,virtualB,cliff,lock,step}=item;
    try {
      localStorage.setItem(storageKey(user),JSON.stringify({
        mint:mint.toBase58(),reserve:String(virtualB),fee:String(cliff),lock,step,
        quote:item.quote.toBase58(),dec:item.dec,expectedQuote:item.expectedQuote,
        supply:String(item.supply),virtualA:String(item.virtualA),activation:String(item.activation),
        schedule:item.schedule,periods:String(item.periods),frequency:String(item.frequency),reduction:String(item.reduction),
      }));
    } catch {
      if (step==="empty") toast("Keep this mint address", mint.toBase58(),"",io.account(mint.toBase58()));
    }
  }
  function forget(user) {
    if (user) try { localStorage.removeItem(storageKey(user)); } catch {}
    if (current===user) { pending=null; $("lStatus").textContent=""; }
  }
  const address=mint=>`<a href="${io.account(mint.toBase58())}" class="address" rel="noopener" target="_blank">${mint.toBase58()}</a>`;
  const lock=()=>$("lLock").checked;
  const terms=()=>({...settings.terms(),lock:lock()});
  function validate(f) {
    expect(io.image,"Add an image");
    expect(f.name && f.symbol,"Enter a name and ticker");
    textField(f.name,32,"Name");textField(f.symbol,10,"Ticker");
    const issue = projectProblem(f);
    expect(!issue,issue);
  }
  function facts(t) {
    const name=esc(quoteName(t.quote)),val=plain(t.supply,DECIMALS).replace(/^\d+/,n=>BigInt(n).toLocaleString("en-US"));
    const ending=t.cliff-t.reduction*t.periods;
    const {usd,rate}=settings.valuation(t);
    return fact("Mint and deposit",val+" tokens · 100%")+
      fact("Quote mint",address(t.quote))+
      fact("Your quote deposit","0 "+name)+
      (t.startPrice?fact("Opening price",t.startPrice+" "+name):"")+
      (usd?fact("Starting cap · full supply",usd+" · "+rate.asOf):"")+
      fact("Virtual tokens",plain(t.virtualA,DECIMALS))+
      fact("Virtual quote",plain(t.virtualB,t.dec)+" "+name)+
      fact("Swap fee",t.schedule?pctLine(t.cliff,ending):next.pct(t.cliff))+
      (t.schedule?fact("Linear fee reduction",t.periods+" × "+t.frequency+" seconds"):"")+
      fact("Protocol within fee",t.schedule?pctLine(protocolRate(t.cliff),protocolRate(ending)):next.pct(protocolRate(t.cliff)))+
      fact("Trading opens",t.activation?new Date(Number(t.activation)*1000).toLocaleString():"At creation")+
      fact("Initial liquidity",t.lock?"Permanently locked":"Withdrawable by the NFT holder",t.lock?"":"bad");
  }
  const pctLine=(a,b)=>next.pct(a)+" → "+next.pct(b);
  function render() {
    restore();
    const go=$("lGo"), modern=io.supportsV1, legacy=io.user && !modern;
    const ready=next.state.status==="ready";
    $("newToken").querySelector(".path-action").textContent=pending?"Check your previous launch →":"Set up an instant pool →";
    show("lLegacyChoice",legacy && !pending);
    show("lPending",!!pending); show("lInputs",!pending);
    show("lRestore",io.user && !pending);
    show("lLockWarning",!lock());
    $("lFormat").textContent=pending? "Check your launch" : !io.user?"New token · one transaction":modern?"One transaction · Solana v1":"Two transactions · older wallet";
    $("lNote").textContent=!ready?"Launches are paused until the v2 program can be verified.":
      !io.user?"A Solana v1 wallet can launch in one transaction. Other wallets can launch in two steps.":"";
    $("lFacts").textContent="";
    $("newTokenForm").classList.toggle("lc-pending",!!pending);
    if (pending) {
      $("lBreakdown").open=true;
      $("lPendingMint").innerHTML=address(pending.mint);
      $("lPendingText").textContent=pending.step==="full" ?
        "Check whether this launch confirmed before starting another. An atomic launch cannot leave an empty mint." :
        "Check this mint before continuing. Only an empty mint controlled by your wallet can complete the deposit.";
      $("lFacts").innerHTML=facts(pending);
      go.disabled=checking||!ready;
      go.textContent=checking?"Checking mint…":"Check launch status";
      return;
    }
    if ($("newTokenForm").hidden || $("view-launch").hidden) return;
    let label="Review launch", valid=false;
    try {
      const t=terms();
      $("lFacts").innerHTML=facts(t);
      validate(io.fields());
      if (legacy) { expect($("lLegacy").checked,"Choose the two-step option");label="Review setup · 1 of 2"; }
      valid=true;
    } catch(e){label=next.reason(e);}
    go.textContent=!io.user?"Connect wallet":!ready?"Waiting for v2":label;
    go.disabled=!!io.user && !(ready && valid);
  }
  for (const id of ["lLegacy","lLock"]) $(id).oninput=render;
  $("lClear").onclick=()=>{
    if (!$("lChecked").checked) { $("lStatus").textContent="Check the address on Solscan and confirm the box before clearing.";return; }
    forget(io.user);$("lChecked").checked=false;
    render();
  };
  $("lRecover").onclick=async()=>{
    if (!io.user) return io.connect();
    const user=io.user;
    try {
      const addr=$("lManual").value.trim();
      expect(tokens.isAddress(addr),"Enter the original mint address.");
      const mint=new PublicKey(addr);
      const draft=terms();
      await checkLaunchMint(io.connection,user,mint,draft.quote,draft.expectedQuote);
      remember(user,{...draft,mint,step:"empty"});
      $("lRestore").open=false;
      render();
    } catch (e) { toast("Cannot restore mint",next.reason(e),"bad"); }
  };
  function done(receipt) {
    forget(io.user);io.reset();settings.reset();
    const mint=receipt.mint.toBase58();
    toast("Pool opened","Keep the NFT to manage this position and collect fees.","ok",io.account(receipt.pool.address.toBase58()));
    io.openMarket(mint,String(receipt.pool.address));
  }
  async function resume() {
    const user=io.user, reader=io.connection, t=pending;
    checking=true;render();
    try {
      const mint=t.mint;
      const known=next.state.pools.find(p=>p.mintA.equals(mint) && p.mintB.equals(t.quote));
      if (known) {
        forget(user);
        io.openMarket(mint.toBase58(),String(known.address));
        return;
      }
      if (t.step==="full") {
        const account=await reader.getAccountInfo(mint,"confirmed");
        $("lStatus").textContent=account?"This mint exists. Wait for the pool list to refresh and check the mint on Solscan.":
          "The mint is not confirmed yet. Check the wallet activity and wait for any pending transaction to expire before starting again.";
        return;
      }
      const pair=await checkLaunchMint(reader,user,mint,t.quote,t.expectedQuote);
      expect(!t.activation || t.activation>pair.clock.unixTime,"The scheduled opening passed. Keep this mint address, clear the reminder and resume with a new time.");
      if (user!==io.user || reader!==io.connection || t!==pending) return;
      const zero=t.lock && io.priority>0;
      page.confirm({
        title:"Mint and deposit · 2 of 2",button:$("lGo"),
        details:fact("Mint",address(mint))+facts(t)+fact("Mint authority","Revoked on issuance")+
          (zero?fact("Priority fee","Zero to fit the legacy size limit","warn"):""),
        risks:next.warnings(pair,true),
        consent:"I checked the mint and pool terms."+(t.lock?" The permanent lock cannot be undone.":" The NFT holder can withdraw the liquidity.")+(zero?" I accept zero priority.":""),
        build:(r,u,p)=>launchPoolTx(r,next.program,u,t,zero?0:p,pair),
        after:done,
      });
    } catch(e) {
      if(t===pending) $("lStatus").textContent=next.reason(e);
    } finally {checking=false;render();}
  }
  function start() {
    if(!io.user)return io.connect();
    if (pending) return resume();
    try {
      const t=terms(),f=io.fields(),image=io.image,hosted=io.hosted,atomic=io.supportsV1;
      validate(f);
      expect(atomic||$("lLegacy").checked,"Choose the two-step option first.");
      const priorities=(BigInt(io.priority)*BigInt(LAUNCH_UNITS)+999999n)/1000000n;
      page.confirm({
        title:atomic?"Launch on v2":"Set up the mint · 1 of 2",button:$("lGo"),
        details:fact("Name",esc(f.name))+fact("Ticker",esc(f.symbol))+
          [f.website,f.twitter,f.telegram].filter(Boolean).map(url=>fact("Link",esc(url))).join("")+
          fact("Transactions",atomic?"One · Solana v1":"Two · legacy")+
          fact("Metadata",hosted?esc(hosted.uri):"IPFS · separate upload message")+
          (atomic?facts(t)+fact("Mint authority","Revoked in this transaction")+
            fact("Priority fee",String(priorities)+" lamports"):
            fact("Initial supply","0 · your wallet holds mint authority")+fact("Next step","Mint, revoke authority and deposit")+facts(t))+
          fact("Other costs","Network fees and account rent in SOL"),
        risks:`<div class="launch-summary"><img alt="Token artwork" src="${esc(image)}"><p>${esc(f.description||"No description")}</p></div>
          <p class="sub">${hosted?"This transaction uses your existing IPFS file.":"Sign a wallet message to publish your image and details through Pinata. They can stay public even if you cancel the transaction."} On-chain metadata is fixed.</p>`+
          (t.quoteWarnings.length?`<div class="v-panel"><b>Quote token permissions</b>${t.quoteWarnings.map(note=>`<p>${esc(note)}</p>`).join("")}</div>`:"")+
          (atomic && !t.lock?'<p class="danger-note">The NFT holder can withdraw liquidity immediately.</p>':""),
        consent:!atomic?"I understand this step pays rent for an empty mint. I need a second approval to launch.":
          t.lock?"I reviewed the quote mint, curve and metadata. I permanently lock all initial liquidity. This cannot be undone.":
          "I reviewed the quote mint, curve and metadata and understand the position holder can withdraw the liquidity.",
        build: async (reader,user,priority)=>{
          expect(io.supportsV1===atomic,"Wallet capabilities changed. Review again.");
          const metadata=await io.launchMetadata(f,image,hosted,user);
          const params={...t,name:f.name,symbol:f.symbol,uri:metadata.uri};
          const built=atomic?await atomicLaunchTx(reader,next.program,user,params,priority):
            await launchMintTx(reader,user,params,priority);
          if (atomic) await verifyLaunchSimulation(reader,built,user);
          expect(reader===io.connection && user===io.user,"Wallet or reader changed. Review again.");
          // No signing material is saved. Remember the public mint before the wallet
          // request in case the connection drops during submission.
          remember(user,{...t,mint:built.mint,step:atomic?"full":"empty"});
          built.onRejected=()=>forget(user);
          return {...built,imageUrl:metadata.image};
        },
        after:receipt=>{
          tokens.remember({mint:receipt.mint.toBase58(),symbol:f.symbol,name:f.name,icon:receipt.imageUrl,
            decimals:6,verified:false,trusted:false,tokenProgram:TOKEN.toBase58()});
          if (atomic) return done(receipt);
          toast("Empty mint created","Check the mint and review the deposit to finish.","ok",io.account(receipt.mint.toBase58()));
        },
      });
    } catch(e) { toast("Review launch",next.reason(e),"bad"); }
  }
  return {start,render};
}
