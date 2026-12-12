// Bound the comparison to one confirmed account batch, using the browser's
// v2 quote and two-pool planner. External prices never produce instructions.
import { TOKEN, WSOL, atLeast } from "./amm.js";
import { quoteSwap, U64 } from "./v2.js";
import { viaPoolsV2 } from "./routePools.js";
import { jupiterRoute } from "./routes.js";

const other = (row,mint) => row.mintA === mint ? row.mintB : row.mintB === mint ? row.mintA : null;
function candidates(rows,from,to) {
  const src = rows.filter(r=>other(r,from)), dst = rows.filter(r=>other(r,to));
  const left = new Set(src.map(r=>other(r,from))), right = new Set(dst.map(r=>other(r,to)));
  return [...src.filter(r=>other(r,from)===to),
    ...src.filter(r=>right.has(other(r,from))), ...dst.filter(r=>left.has(other(r,to)))];
}

function localRoutes(pools,from,to,amount,slip) {
  function direct(x,y,n) {
    const found = [];
    for (const p of pools) {
      const aToB = p.mintA.toBase58()===x;
      if (p.hooks || p.impaired || p.blocked || !p.active || !p.liquidity ||
          (aToB?p.mintB:p.mintA).toBase58() !== y || (aToB?p.mintA:p.mintB).toBase58() !== x) continue;
      let q;
      try { q = quoteSwap(p,aToB,n); } catch { continue; }
      if (!q?.received) continue;
      const net = n-q.inputFee-(q.onInput ? q.total : 0n);
      const reserve = aToB ? p.resA+p.virtA : p.resB+p.virtB;
      found.push({kind:"v2",p,aToB,q,out:q.received,min:atLeast(q.received,slip),
        impact:Number(net)/Number(reserve+net),decIn:aToB?p.decA:p.decB,decOut:aToB?p.decB:p.decA,
        progIn:aToB?p.progA:p.progB,progOut:aToB?p.progB:p.progA});
    }
    return found;
  }
  return [...direct(from,to,amount),...viaPoolsV2(from,to,amount,slip,pools,direct)].filter(r=>r.min>0n);
}

export function routeTools(ctx) {
  const {need,key,pk,summary,detail,verified,mints,token,sources,tool,keyArg,unitsArg,integer,approval,
    signer,approved,review,instruction,digest,ata,walletBalance,snapshot,site} = ctx;
  const quoteFields = {input_mint:keyArg("Mint to spend. Use WSOL for wrapped SOL."),
    output_mint:keyArg("Mint to receive."),amount_in:unitsArg("Exact input in token base units."),
    slippage_bps:integer(1,5000,"Total slippage in whole basis points.")};
  const bound = (args,legs) => digest(["lean-v2-route",args.input_mint,args.output_mint,args.amount_in,
    args.slippage_bps,args.quote_slot,args.minimum_out,args.via_mint,args.amount_mid,
    legs.map(leg=>[detail(leg.p).review_sha256,leg.aToB,String(leg.q.rate)])]);

  function describe(leg,amount,min) {
    const {p,q,aToB} = leg;
    return {...summary(p),input_mint:key(aToB?p.mintA:p.mintB),output_mint:key(aToB?p.mintB:p.mintA),
      amount_in:String(amount),amount_out:String(q.received),minimum_out:String(min),
      input_transfer_fee:String(q.inputFee),output_transfer_fee:String(q.outputFee),
      fee_mint:key(q.feeMint),pool_fee:String(q.total),protocol_fee:String(q.protocol),
      warnings:p.warnings};
  }

  function lean(r,a,slot) {
    const legs = r.first ? [r.first,r.leg] : [r];
    const params = {input_mint:a.input_mint,output_mint:a.output_mint,amount_in:a.amount_in,
      slippage_bps:a.slippage_bps,pool:key(legs[0].p.address),quote_slot:slot,minimum_out:String(r.min)};
    if (r.first) Object.assign(params,{second_pool:key(r.p.address),via_mint:r.via,amount_mid:String(r.mid)});
    const eligible = legs.every(l=>detail(l.p).builder_eligible);
    return {venue:"lean",amount_out:String(r.out),minimum_out:String(r.min),
      impact_bps:Math.ceil(r.impact*10000),via_mint:r.via ?? null,
      estimated_remainder:r.first ? String(r.midOut-r.mid) : null,
      legs:legs.map((l,i)=>describe(l,i?r.mid:BigInt(a.amount_in),r.first&&!i?r.mid:r.min)),
      build_args:eligible ? {...params,review_sha256:bound(params,legs)} : null};
  }

  async function external(a,pin,floor) {
    const {input_mint:from,output_mint:to,amount_in,slippage_bps:slip}=a;
    const {slot,infos:[x,y]} = await mints({...pin,verified_slot:Math.max(pin.verified_slot,floor)},[from,to]);
    need([x,y].every(m=>!m.blocked && !m.authorities.permanentDelegate && !m.fee?.bps && !m.upcomingFee?.bps),
      "External quotes do not support these token controls.");
    const pair = {decIn:x.decimals,decOut:y.decimals,progIn:x.program,progOut:y.program};
    const started = Date.now();
    const request = {inputMint:from,outputMint:to,amount:amount_in,slippageBps:slip};
    for (const direct of [false,true]) {
      const raw = await sources.jupiter(request,direct);
      if (!raw) return null;
      let r;
      try { r = jupiterRoute(raw,{from,to,amount:BigInt(amount_in),slip},pair,started); }
      catch (err) { if (!direct && raw.routePlan?.some(s=>s?.swapInfo?.label !== "Meteora DAMM v2")) continue; throw err; }
      need(!direct || r.label==="Meteora DAMM v2","Unsupported alternate route.");
      need(r.expires>Date.now(),"Jupiter quote expired.");
      return {venue:"jupiter",markets:r.label,amount_out:String(r.out),minimum_out:String(r.min),
        via_mint:r.via,impact_bps:Math.ceil(r.impact*10000),mint_slot:slot,
        input_token:token(x),output_token:token(y),expires_at_unix:Math.floor(r.expires/1000),
        build_args:null,review_url:site+"?t="+(to===key(WSOL)?from:to)+"#token",
        scope:"External indication only. Select the same mints and amount, refresh and simulate on the site."};
    }
  }

  async function quote(a) {
    const {input_mint:from,output_mint:to,venue="all"}=a;
    need(from!==to,"Choose two different mints.");
    const pin=await verified(), routes=[];
    let omitted=0,slot=null,skipped=0,market="not_requested";
    if (venue!=="jupiter") {
      const result=await snapshot({}, {pin,listing:true,select:matches=>{
        const all=candidates(matches,from,to);
        omitted=Math.max(0,all.length-19);
        return all.slice(0,19);
      }});
      slot=result.slot;
      skipped=result.skipped;
      for (const route of localRoutes(result.pools,from,to,BigInt(a.amount_in),a.slippage_bps))
        routes.push(lean(route,a,slot));
    }
    if (venue!=="lean") {
      try {
        const indication=await external(a,pin,slot ?? 0);
        if (indication) routes.push(indication);
        market=indication ? "quoted" : "no_route";
      } catch { market="unavailable"; }
    }
    routes.sort((x,y)=>BigInt(x.amount_out)===BigInt(y.amount_out) ? 0 : BigInt(x.amount_out)>BigInt(y.amount_out) ? -1 : 1);
    const shown=routes.slice(0,8);
    // Keep the external comparison accessible even in a dense local graph.
    const jup=routes.find(r=>r.venue==="jupiter");
    if (jup && !shown.includes(jup)) shown.push(jup);
    return {...pin,slot,input_mint:from,output_mint:to,amount_in:a.amount_in,slippage_bps:a.slippage_bps,
      routes:shown,compared:routes.length,omitted_pools:omitted,skipped,jupiter:market,
      scope:"Ranked by net output, before network fees. Up to 19 eligible Lean v2 candidates in one read. Use build_args only after review. External pricing and Token-2022 paths require site review."};
  }

  async function build(a) {
    const two=!!a.second_pool;
    need(two===!!a.via_mint && two===!!a.amount_mid && a.pool!==a.second_pool,"Keep every reviewed route leg.");
    const names=[a.input_mint,...(two?[a.via_mint]:[]),a.output_mint];
    need(new Set(names).size===names.length,"Route mints must be distinct.");
    const user=signer(a.wallet),mintKeys=names.map(pk),accounts=mintKeys.map(k=>ata(user,k));
    const ids=two?[a.pool,a.second_pool]:[a.pool];
    const snap=await snapshot({quote_slot:a.quote_slot},{listing:true,extra:accounts,
      select:matches=>matches.filter(r=>ids.includes(key(r.pubkey)))});
    need(snap.pools.length===ids.length,"A reviewed pool is missing.");
    const amount=BigInt(a.amount_in),minimum=BigInt(a.minimum_out);
    const amounts=two?[amount,BigInt(a.amount_mid)]:[amount];
    const minima=two?[amounts[1],minimum]:[minimum];
    const legs=ids.map((id,i)=>{
      const p=snap.pools.find(p=>key(p.address)===id);
      need(p && detail(p).builder_eligible,"Use two active classic SPL mints without transfer hooks.");
      const aToB=p.mintA.equals(mintKeys[i]);
      need((aToB?p.mintA:p.mintB).equals(mintKeys[i]) && (aToB?p.mintB:p.mintA).equals(mintKeys[i+1]),
        "The pool does not match the reviewed route.");
      const q=quoteSwap(p,aToB,amounts[i]);
      need(q && q.received>=minima[i],"A swap no longer meets its approved minimum.");
      return {p,q,aToB};
    });
    approved(a,snap.slot,bound(a,legs));
    const balances=accounts.map((k,i)=>walletBalance({account:snap.extras[i]},mintKeys[i],user));
    need(balances[0]>=amount,"Insufficient input token balance.");
    const instructions=legs.map(({p,aToB,q},i)=>{
      need(balances[i+1]+q.received<=U64,"The swap would overflow a wallet balance.");
      const vaults=aToB?[p.vaultA,p.vaultB]:[p.vaultB,p.vaultA];
      return instruction([user,p.address,p.auth,mintKeys[i],mintKeys[i+1],...vaults,accounts[i],accounts[i+1],TOKEN,TOKEN],
        [0,1,5,6,7,8],3,[amounts[i],minima[i]],aToB?0:1);
    });
    return {...snap.pin,slot:snap.slot,wallet:a.wallet,quote_slot:a.quote_slot,review_sha256:a.review_sha256,
      legs:legs.map((leg,i)=>describe(leg,amounts[i],minima[i])),instructions,
      atomic:true,review:"Keep the instructions in order in one transaction. "+review};
  }
  return [
    tool("quote_route","Compare exact-input Lean v2 direct and two-pool swaps with supported Jupiter quotes. Only supported Lean paths include build_args.",
      {...quoteFields,venue:{type:"string",enum:["all","lean","jupiter"],default:"all"}},quote,Object.keys(quoteFields)),
    tool("build_route","Recheck a reviewed classic SPL Lean route. Pass the returned build_args and wallet. Keep the unsigned instructions in one transaction.",
      {...quoteFields,pool:keyArg("First reviewed pool."),second_pool:keyArg("Second reviewed pool, if present."),
        via_mint:keyArg("Intermediate mint for two swaps."),amount_mid:unitsArg("Minimum first output and exact second input."),
        minimum_out:unitsArg("Approved final minimum."),...approval},build,
      [...Object.keys(quoteFields),"pool","minimum_out",...Object.keys(approval)]),
  ];
}
