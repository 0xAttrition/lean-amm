import { PublicKey } from "@solana/web3.js";
import * as v2 from "./v2client.js";
import { transferFee } from "./v2.js";
import { live, state, program, verified, warnings, pct, reason, owned } from "./v2bridge.js";
import * as amm from "./amm.js";
import * as tokens from "./tokens.js";
import { parseUnits,plain } from "./trade.js";
import { mountChecks } from "./verification.js";

const $ = id => document.getElementById(id);
const show = (id,enabled) => { $(id).hidden = !enabled; };
const text = (id,value) => { $(id).textContent = value; };
const key = x => x.toBase58();
const link = x => `<a class="address" target="_blank" rel="noopener" href="https://solscan.io/account/${key(x)}">${key(x)}</a>`;
function expect(value,message) { if (!value) throw Error(message); }
const numeric = (id,d=0,optional=false) => {
  const raw = $(id).value.trim();
  if (!raw && optional) return 0n;
  const value = parseUnits(raw,d);
  expect(value !== null,d?"Use a positive decimal amount with at most "+d+" decimal places.":"Enter a whole number in each enabled field.");
  return value;
};
function point(id,time) {
  if (!time) return numeric(id);
  const millis = new Date($(id).value).getTime();
  expect(Number.isFinite(millis) && millis > Date.now(),"Choose a future date and time.");
  return BigInt(Math.floor(millis/1000));
}
const when = (val,byTime) => {
  const date = Number(val)*1000;
  return !val ? "Immediately" : byTime && date < 8.64e15 ? new Date(date).toLocaleString() : (byTime?"Unix time ":"Slot ")+val;
};
const atLeast = (n,slip) => n ? (amm.atLeast(n,slip) || 1n) : 0n;
const label = (p,s) => tokens.label(p["mint"+s]);
const unit = (p,s,n) => plain(n,p["dec"+s]) + " " + label(p,s);
const field = (name,id,initial="",numeric=false) =>
  `<label class="field">${name}<input id="${id}" inputmode="${numeric?"numeric":"decimal"}" autocomplete="off" placeholder="0" value="${initial}"></label>`;
const timeField = (time,id) => time ? `<label class="field">First release, local time<input type="datetime-local" id="${id}" step="1"></label>`
  : field("First release slot",id,"",true);
const choice = (id,text) => `<label class="check"><input type="checkbox" id="${id}">${text}</label>`;

export function setupV2(io) {
  if (!live) return null;
  const {esc, fact, choose, tokenButton, connect, toast} = io;
  const amount = (label,p,s,n) => fact(label,esc(unit(p,s,n)));
  const both = (l,p,a,b) => fact(l,esc(unit(p,"A",a)+" + "+unit(p,"B",b)));
  const balance = (p,s) => io.balance(p["mint"+s],p["prog"+s]);
  const fmtBalance = (p,s) => plain(balance(p,s),p["dec"+s]);
  const pair = {a:amm.WSOL.toBase58(),b:null,info:null,checking:false,error:null,sequence:0};
  let review=null, selected=null, currentReader=null, currentAccount=null, action=null;

  function confirm({title,details,risks,consent,build,after,button,warning=false}) {
    if (!io.user) { connect(); return; }
    if (state.status !== "ready") { toast("V2 unavailable","Wait for the program check before signing.","bad"); return; }
    review = {title,build,after,button,payer:io.user,reader:io.connection,priority:io.priority};
    text("vConfirmTitle",title);
    $("vReview").innerHTML = details + fact("Program",link(program)) +
      fact("Wallet",link(io.user)) + fact("Network","Solana mainnet · real funds");
    $("vReviewRisks").innerHTML = risks || "";
    $("vConsent").checked = false;
    show("vAcknowledge",!!consent);
    text("vConsentText",consent||"");
    $("vApprove").disabled = !!consent;
    $("vApprove").classList.toggle("danger",warning);
    $("vConfirm").showModal();
    $("vConfirm").scrollTop=0;
  }
  $("vConsent").onchange = () => { $("vApprove").disabled = !$("vConsent").checked; };
  $("vApprove").onclick = async () => {
    if (!review || (!$("vAcknowledge").hidden && !$("vConsent").checked)) return;
    const r=review; review=null;
    $("vConfirm").close();
    if (r.payer!==io.user || r.reader!==io.connection || r.priority!==io.priority) { toast("Review again","Wallet or settings changed.","bad"); return; }
    await io.run(r.button,r.title,()=>verified(r.reader,()=>r.build(r.reader,r.payer,r.priority)),r.after);
  };
  $("vConfirm").addEventListener("close",()=>{ if (!$("vConfirm").open) review=null; });

  async function inspect() {
    const id = ++pair.sequence, reader=io.connection;
    pair.info=null; pair.error=null; pair.checking=!!(pair.a && pair.b);
    renderCreate();
    if (!pair.checking) return;
    try {
      const info=await v2.inspectPair(reader,new PublicKey(pair.a),new PublicKey(pair.b));
      if (id!==pair.sequence || reader!==io.connection) return;
      pair.info=info;
      await Promise.allSettled([tokens.lookup([pair.a,pair.b]),io.balances()]);
    } catch(e) { if (id===pair.sequence) pair.error=reason(e); }
    finally { if (id===pair.sequence) { pair.checking=false;renderCreate(); } }
  }
  async function pick(which,other) {
    const m=await choose("Choose token "+which.toUpperCase(),pair[other]||"");
    if (!m || m===pair[other] || !tokens.isAddress(m)) return;
    pair[which]=m;
    $("vAmount"+which.toUpperCase()).value="";
    $("vVirtual"+which.toUpperCase()).value="0";
    await inspect();
  }
  $("vA").onclick=()=>pick("a","b");
  $("vB").onclick=()=>pick("b","a");
  $("vFlip").onclick=()=>{
    if (!pair.b) return;
    [pair.a,pair.b]=[pair.b,pair.a];
    for (const f of ["vAmount","vVirtual"]) [$(f+"A").value,$(f+"B").value]=[$(f+"B").value,$(f+"A").value];
    inspect();
  };
  const readTerms = p => {
    const dynamic=$("vDynamic").checked, byTime=$("vTime").value==="time", mode=Number($("vMode").value);
    const schedule=Number($("vSchedule").value), range=$("vRange").value==="virtual";
    const preview=v2.previewOpen(p,{
      sendA:numeric("vAmountA",p.decA,range),sendB:numeric("vAmountB",p.decB,range),
      virtualA:range?numeric("vVirtualA",p.decA):0n,virtualB:range?numeric("vVirtualB",p.decB):0n,
      byTime, adjustable:$("vAdjustable").checked, cliff:numeric("vFee",7),mode,
      compound:mode===2?Number(numeric("vCompound",2)):0,
      activation:$("vActivation").value==="1"?point(byTime?"vDate":"vSlot",byTime):0n,
      schedule,...(schedule?{periods:numeric("vPeriods"),frequency:numeric("vFrequency"),
        reduction:numeric("vReduction",schedule===1?7:2)}:{}),
      dynamic,...(dynamic?{filter:Number(numeric("vFilter")),decay:Number(numeric("vDecay")),
        dynamicReduction:Number(numeric("vDynamicReduction",2)),maxVolatility:Number(numeric("vMaxVol")),
        control:Number(numeric("vControl"))}:{}),
    });
    const {terms:t,reserveA,reserveB,liquidity}=preview;
    const price=(Number(reserveB+t.virtualB)/Number(reserveA+t.virtualA))*10**(p.decA-p.decB);
    const ending=v2.feeRate({...t,dynamic:false,activation:0n},t.periods*t.frequency);
    const clock=t.byTime?"seconds":"slots";
    const details=both("You deposit",p,t.sendA,t.sendB) + both("Real reserves after fees",p,reserveA,reserveB)
      + (range?both("Virtual reserves",p,t.virtualA,t.virtualB):"")
      + fact("Opening price",esc("1 "+label(p,"A")+" ≈ "+io.num(price)+" "+label(p,"B")))
      + fact("Position",liquidity.toLocaleString("en-US")+" liquidity units")
      + fact("Starting fee",pct(t.cliff)) + fact("Protocol share within fee",pct(v2.protocolRate(t.cliff)))
      + fact("Collection",["Each output token","Token B","Token B · "+t.compound/100+"% of LP fees reinvested"][mode])
      + (schedule?fact("Schedule",(schedule===1?"Linear":"Exponential")+" · "+t.periods+" × "+t.frequency+" "+clock+" · ends at "+pct(ending)):"")
      + (dynamic?fact("Dynamic fee","Filter "+t.filter+" · decay "+t.decay+" "+clock+" · retain "+t.dynamicReduction/100+"% · cap "+t.maxVolatility+" · control "+t.control):"")
      + fact("Activation",esc(when(t.activation,byTime)))
      + fact("Pricing",t.adjustable?"Adjustable · effectively unlocked":"Pool formula",t.adjustable?"bad":"")
      + fact("LP ownership","One transferable position NFT");
    return {t,details};
  };
  function updateCreator() {
    const p=pair.info;
    if (!p || p.blocked || state.status!=="ready") return;
    const time=$("vTime").value==="time",schedule=$("vSchedule").value;
    for (const el of $("vCreator").querySelectorAll("[data-unit]")) el.textContent=time?"seconds":"slots";
    for (const el of $("vCreator").querySelectorAll("[data-fee]")) el.setAttribute("aria-pressed",el.dataset.fee===$("vFee").value);
    show("vCompounding",$("vMode").value==="2");
    show("vVirtual",$("vRange").value==="virtual");
    show("vAdjustWarn",$("vAdjustable").checked);
    show("vWhen",$("vActivation").value==="1");show("vDateLabel",time);show("vSlotLabel",!time);
    show("vScheduleFields",schedule!=="0");show("vDynamicFields",$("vDynamic").checked);
    text("vReductionLabel",schedule==="1"?"Decrease per period, percentage points":"Decrease per period, % of remaining fee");
    const go=$("vOpen");
    text("vOpenError",""); text("vOpenFacts","");
    let ready=false;
    try {
      const {t,details}=readTerms(p);
      $("vOpenFacts").innerHTML=details;
      if (io.user) for (const s of ["A","B"])
        expect(t["send"+s]<=balance(p,s),"Insufficient "+label(p,s)+" for this deposit.");
      ready=true;
    } catch(e) {
      if ($("vAmountA").value || $("vAmountB").value) text("vOpenError",reason(e));
    }
    go.disabled=!!io.user && !ready;
    go.textContent=!io.user?"Connect wallet":ready?"Review pool":"Check deposits and fees";
  }
  function renderCreate() {
    const p=pair.info, ok=state.status==="ready", form=ok && p && !p.blocked;
    tokenButton($("vA"),pair.a,"Token A"); tokenButton($("vB"),pair.b,"Token B");
    $("vFlip").disabled=!pair.b;
    show("vForm",form);
    if (!ok) text("vCheck",state.status==="loading"?"Checking the v2 program…":"V2 is unavailable. Pool creation is paused until the deployed build can be checked.");
    else if (pair.error) text("vCheck",pair.error);
    else if (p) $("vCheck").innerHTML=warnings(p);
    else text("vCheck",pair.checking?"Checking both token accounts…":"Choose two different tokens to continue.");
    if (form) {
      for (const s of ["A","B"]) {
        text("vLabel"+s,"Deposit "+label(p,s)+(io.user?" · available "+fmtBalance(p,s):""));
        $("vCreator").querySelector('[data-max="'+s+'"]').hidden=!io.user;
      }
      updateCreator();
    } else {
      $("vOpen").disabled=!(pair.error && ok);
      text("vOpen",!ok?"Waiting for v2":pair.error?"Retry checks":p?.blocked?"Unsupported pair":"Choose a pair");
    }
  }
  $("vCreator").addEventListener("input",updateCreator);
  $("vCreator").addEventListener("click",e=>{
    const btn=e.target.closest("button");
    if (btn?.dataset.fee) { $("vFee").value=btn.dataset.fee; updateCreator(); }
    const side=btn?.dataset.max;
    if (pair.info && io.user && side) { $("vAmount"+side).value=fmtBalance(pair.info,side); updateCreator(); }
  });
  $("vOpen").onclick=()=>{
    if (pair.error) { inspect();return; }
    if (!io.user) return connect();
    const p=pair.info; if (!p || p.blocked) return;
    try {
      const {t,details}=readTerms(p);
      const nativeAndExtended = [p.mintA,p.mintB].some(m=>m.equals(amm.WSOL)) &&
        [p.progA,p.progB].some(m=>m.equals(amm.TOKEN_2022));
      const noPriority = nativeAndExtended && io.priority>0;
      confirm({title:"Open v2 pool",button:$("vOpen"),
        details:details+(noPriority?fact("Priority fee","Zero for this transaction to fit Solana’s packet limit.","warn"):""),
        risks:warnings({...p,adjustable:t.adjustable},true), warning:t.adjustable,
        consent:"I checked both addresses, fees and the initial price."+(t.adjustable?" I understand the holder can move the price.":"")+(noPriority?" I accept zero priority for this transaction.":""),
        build:(reader,user,prio)=>v2.openPoolTx(reader,program,user,p.mintA,p.mintB,t,noPriority?0:prio,p),
        after:built=>{
          $("vAmountA").value=$("vAmountB").value="";
          toast("Pool opened","Keep the position NFT to manage liquidity and claim fees.","ok",io.account(key(built.pool.address)));
          location.hash="pools";
        }});
    } catch(e) { text("vOpenError",reason(e)); }
  };

  function showPosition(pool,selectedNft) {
    if (state.status!=="ready") return;
    const positions=owned(pool);
    const pos=positions.find(x=>key(x.nft)===selectedNft)||positions[0]||null;
    selected={pool,pos,user:io.user};
    const p=pool;
    text("vPositionTitle",label(p,"A")+" / "+label(p,"B"));
    const pctShare=n=>p.liquidity ? (Number(n)*100/Number(p.liquidity)).toLocaleString("en-US",{maximumFractionDigits:5})+"%" : "–";
    const dropdown=positions.length>1?`<label class="field">Position NFT<select id="vSelectNft">${positions.map((n,i)=>
      `<option value="${key(n.nft)}" ${n===pos?"selected":""}>Position ${i+1} · ${tokens.short(n.nft)}</option>`).join("")}</select></label>`:"";
    const totals=pos?fact("Your share",pctShare(pos.unlocked+pos.vesting+pos.permanent))
      +fact("Available liquidity",pos.available.toLocaleString("en-US")+" units")
      +fact("Permanently locked",pos.permanent.toLocaleString("en-US")+" units")
      +fact("Still vesting",pos.locked.toLocaleString("en-US")+" units")
      +both("Claimable after token fees",p,pos.netClaimA,pos.netClaimB)
      +fact("Position NFT",link(pos.nft)):"";
    $("vPositionInfo").innerHTML=dropdown+`<div class="facts">${fact("V2 pool",link(p.address))}
      ${both("Reserves",p,p.resA,p.resB)}${fact("Pool fee",pct(p.rate))}${totals}</div>${warnings(p)}`;
    if ($("vSelectNft")) $("vSelectNft").onchange=e=>showPosition(p,e.target.value);
    mountChecks($("vPositionInfo"),{pool:p,pools:state.pools,position:pos,connection:()=>io.connection});
    const ops=$("vPositionOps");
    const blocked=p.positionBlocked||p.blocked||p.impaired;
    if (blocked) ops.innerHTML='<p class="danger-note">'+esc(typeof blocked==="string"?blocked:"Position changes are unavailable for this pool.")+'</p>';
    else if (!io.user) {
      ops.innerHTML='<button type="button" id="vLogIn" class="go">Connect wallet</button>';
      $("vLogIn").onclick=()=>{ $("vPosition").close(); connect(); };
    } else if (state.positionError || state.account!==io.user) ops.innerHTML='<p class="warn">Position ownership could not be confirmed. Refresh and try again.</p>';
    else if (!pos && (p.adjustable||!p.liquidity)) ops.innerHTML='<p class="sub">This pool does not accept new positions.</p>';
    else {
      const choices=pos?[["add","Add"],["remove","Withdraw"],["claim","Claim fees"],["lock","Lock"],...(pos.canAdjust?[["adjust","Adjust"]]:[])]:[["new","Open position"]];
      ops.innerHTML=`<div class="seg v-seg" role="group" aria-label="Position actions">${choices.map(([id,title])=>`<button type="button" data-task="${id}">${title}</button>`).join("")}</div>
        <div class="v-stack" id="vActionFields"></div><div class="facts" id="vActionDetails"></div>
        <p class="v-message" id="vActionError" role="status"></p>
        <button type="button" class="go" id="vAct">Review</button>`;
      for (const btn of ops.querySelectorAll("[data-task]")) btn.onclick=()=>pickAction(btn.dataset.task);
      pickAction(choices[0][0]);
    }
    if (!$("vPosition").open) $("vPosition").showModal();
    $("vPosition").scrollTop=0;
  }

  function pickAction(kind) {
    const {pool:p,pos}=selected;
    const title={add:"Deposit",remove:"Withdraw",claim:"Claim fees",lock:"Lock liquidity",adjust:"Adjust reserves",new:"Open position"}[kind];
    for (const b of $("vPositionOps").querySelectorAll("[data-task]")) b.setAttribute("aria-pressed",kind===b.dataset.task);
    const fields=$("vActionFields");
    const amountField=(s,id,initial="",prefix="")=>field(esc(prefix+label(p,s)),id,initial);
    if (kind==="new") fields.innerHTML='<p>Create a transferable position NFT. It controls your liquidity and fees. This step pays account rent. Deposit in a separate transaction.</p>';
    if (kind==="add") fields.innerHTML=`<p>Enter the most you want to send. The pool returns any excess, which may incur token fees.</p>
      ${amountField("A","vaSend",p.resA?"":"0")}${amountField("B","vbSend",p.resB?"":"0")}`;
    if (kind==="remove") fields.innerHTML=`${field("Liquidity units","vRemoveQty","",true)}
      <div class="pcts">${[25,50,75,100].map(n=>`<button type="button" class="pill" data-part="${n}">${n}%</button>`).join("")}</div>
      <p class="sub">Minimums apply to the gross outputs before token fees. You may receive less after fees.</p>`;
    if (kind==="claim") fields.innerHTML='<p>Claim your accrued fees. This keeps your position and its locks in place. Fee growth continues until execution.</p>';
    if (kind==="lock") fields.innerHTML=`<p class="danger-note">A permanent lock cannot be undone. A vesting schedule cannot be shortened. Locking affects the position even if the NFT changes hands.</p>
      ${field("Permanent lock, liquidity units","vForever","0",true)}
      ${pos.locked?"<p>One vesting schedule is already active.</p>":choice("vVest","Add a vesting schedule")+`<div class="v-stack" id="vVesting" hidden>
        ${timeField(p.byTime,"vCliff")}${field("Units released at the first point","vAtCliff","0",true)}
        ${field("Units per subsequent period","vLater","0",true)}
        ${field("Number of subsequent periods","vCount","0",true)}
        ${field("Interval in "+(p.byTime?"seconds":"slots"),"vEvery","0",true)}</div>`}`;
    if (kind==="adjust") fields.innerHTML=`<p class="danger-note">The instruction targets reserves. It sets no maximum debit. A swap before execution can change what the wallet must supply. Token fees reduce incoming amounts.</p>
      ${amountField("A","vaReal",plain(p.resA,p.decA),"Target ")}${amountField("B","vbReal",plain(p.resB,p.decB),"Target ")}
      ${amountField("A","vaVirt",plain(p.virtA,p.decA),"Virtual ")}${amountField("B","vbVirt",plain(p.virtB,p.decB),"Virtual ")}`;
    for (const btn of fields.querySelectorAll("[data-part]")) btn.onclick=()=>{
      $("vRemoveQty").value=String(pos.available*BigInt(btn.dataset.part)/100n); refresh();
    };
    const summarize=()=>{
      const {pool:p,pos}=selected;
      let data={type:kind}, details="",consent="I checked the pool address, position and token permissions.";
      if (kind==="new") {
        details=fact("Position","Empty · one transferable NFT");
        consent="I understand that transferring the position NFT transfers control of the position.";
      } else if (kind==="add") {
        const sendA=numeric("vaSend",p.decA),sendB=numeric("vbSend",p.decB);
        const q=v2.quoteAdd(p,sendA,sendB);
        const minLiquidity=atLeast(q.liquidity,io.slip);
        data={...data,sendA,sendB,minLiquidity};
        details=both("Maximum sent",p,sendA,sendB)+both("Added to reserves",p,q.payA,q.payB)+both("Expected refunds",p,q.refundA,q.refundB)
          +fact("Liquidity units",String(q.liquidity))+fact("Minimum units",String(minLiquidity));
        expect(sendA<=balance(p,"A") && sendB<=balance(p,"B"),"The maximum sent exceeds your balance.");
      } else if (kind==="remove") {
        const liquidity=numeric("vRemoveQty");
        expect(liquidity>0n && liquidity<=pos.available,"Choose an amount within your unlocked liquidity.");
        const q=v2.quoteRemove(p,liquidity);
        expect(q.grossA || q.grossB,"This amount returns no tokens.");
        const minA=atLeast(q.grossA,io.slip),minB=atLeast(q.grossB,io.slip);
        data={...data,liquidity,minA,minB};
        details=fact("Liquidity to burn",String(liquidity))+both("Gross withdrawal",p,q.grossA,q.grossB)+
          both("Gross minimums",p,minA,minB)+both("Estimated after token fees",p,q.netA,q.netB);
        consent="I understand the minimums apply before token fees.";
      } else if (kind==="claim") {
        expect(pos.claimA || pos.claimB,"No fees are available to claim.");
        details=both("Accrued",p,pos.claimA,pos.claimB)+both("Estimated after token fees",p,pos.netClaimA,pos.netClaimB);
      } else if (kind==="lock") {
        const permanent=numeric("vForever"), vest=$("vVest")?.checked;
        const cliffAmount=vest?numeric("vAtCliff"):0n, perPeriod=vest?numeric("vLater"):0n;
        const periods=vest?numeric("vCount"):0n, cliff=vest?point("vCliff",p.byTime):0n, frequency=vest?numeric("vEvery"):0n;
        const sum=cliffAmount+periods*perPeriod;
        if(vest) {
          expect(cliff>v2.pointOf(p) && sum>0n,"Set a future first release and a positive vesting amount.");
          expect(periods<=65535n && (periods?(frequency && perPeriod):(!frequency && !perPeriod)),"Check the vesting count, interval and amount.");
        }
        expect(permanent+sum>0n && permanent+sum<=pos.available,"Choose a positive lock within the available units.");
        data={...data,permanent,cliffAmount,perPeriod,periods,cliff,frequency};
        details=fact("Permanent units",String(permanent),permanent?"bad":"")+fact("Vesting units",String(sum))
          + (vest?fact("First release",cliffAmount+" units · "+esc(when(cliff,p.byTime)))+fact("Subsequent releases",periods+" × "+perPeriod+" every "+frequency+(p.byTime?" seconds":" slots")):"")
          +fact("Left unlocked",String(pos.available-permanent-sum));
        consent="I understand these locks cannot be cancelled and permanently locked liquidity can never be withdrawn.";
      } else if (kind==="adjust") {
        const reserveA=numeric("vaReal",p.decA),reserveB=numeric("vbReal",p.decB);
        const virtualA=numeric("vaVirt",p.decA),virtualB=numeric("vbVirt",p.decB);
        const a=reserveA>p.resA?reserveA-p.resA:0n,b=reserveB>p.resB?reserveB-p.resB:0n;
        expect(reserveA!==p.resA||reserveB!==p.resB||virtualA!==p.virtA||virtualB!==p.virtB,"Change at least one reserve.");
        const x=reserveA-transferFee(a,p.infoA.fee),y=reserveB-transferFee(b,p.infoB.fee);
        expect((x||y) && x+virtualA && y+virtualB,"Keep real liquidity and two positive effective reserves.");
        data={...data,reserveA,reserveB,virtualA,virtualB,acceptVariableDebit:true};
        details=both("Current",p,p.resA,p.resB)+both("Targets",p,reserveA,reserveB)+both("New virtual reserves",p,virtualA,virtualB)
          +both("Estimated wallet debit",p,a,b)+both("Expected real reserves",p,x,y)
          +fact("Debit limit","None. Other trades can change the debit.","bad");
        consent="I accept that the debit can increase before execution and the instruction has no maximum spend.";
      }
      return {data,details,consent};
    };
    function refresh() {
      action=null;
      text("vActionError","");text("vActionDetails","");
      if ($("vVest")) show("vVesting",$("vVest").checked);
      try { action=summarize();$("vActionDetails").innerHTML=action.details; }
      catch(e){text("vActionError",reason(e));}
      $("vAct").disabled=!action;
      text("vAct","Review "+title.toLowerCase());
    }
    fields.oninput=e=>{
      // Auto-fill the proportional amount only for ordinary two-sided deposits.
      if (kind==="add" && p.resA && p.resB && !p.infoA.fee && !p.infoB.fee) {
        const a=e.target.id==="vaSend",x=a?p.resA:p.resB,y=a?p.resB:p.resA;
        const n=parseUnits(e.target.value,a?p.decA:p.decB);
        $(a?"vbSend":"vaSend").value=n?plain((n*y+x-1n)/x,a?p.decB:p.decA):"";
      }
      refresh();
    };
    $("vAct").onclick=()=>{
      refresh();
      if (!action || selected.user!==io.user || selected.pool!==p) return;
      const {details,consent,data}=action;
      confirm({title,button:$("vAct"),details:fact("Pool",link(p.address))+(pos?fact("Position NFT",link(pos.nft)):"")+details,
        risks:warnings(p,true),consent,warning:["adjust","lock"].includes(kind),
        build:(reader,user,prio)=>v2.positionTx(reader,program,p,user,pos,data,prio),
        after:receipt=>{
          $("vPosition").close();
          if (kind==="new") toast("Position created","Choose My positions to deposit into your NFT position.","ok",io.account(key(receipt.position.address)));
        }});
    };
    refresh();
  }
  function renderStatus() {
    if (currentReader!==io.connection || currentAccount!==io.user) {
      currentAccount=io.user;
      if (currentReader!==io.connection) {
        currentReader=io.connection;
        pair.info=null;pair.error=null;pair.checking=false;pair.sequence++;
        if (pair.a && pair.b) inspect();
      }
      $("vPosition").close();$("vConfirm").close();
      review=selected=action=null;
    }
    for(const id of ["vPoolState","vSwapState","vLaunchState"]) {
      const el=$(id);
      if(!el) continue;
      const message=state.status==="unavailable"?"V2 could not be verified. V1 pools are still available."
        :state.status==="loading"?"Checking the v2 program…":(id==="vPoolState" && state.positionError)?"V2 positions could not be read. Retry before changing your position.":"";
      el.hidden=!message;
      el.textContent=message;
    }
    renderCreate();
  }
  return {get info(){return pair.info;},showPosition,renderStatus,confirm,openPair(a,b){pair.a=a;pair.b=b;inspect();}};
}
