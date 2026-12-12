// Position operations are bounded by a pool/position snapshot. The server
// never creates a signer, unlocks a position or accepts arbitrary payloads.
import { PublicKey } from "@solana/web3.js";
import { TOKEN } from "./amm.js";
import { V2_PROGRAM } from "./v2deployment.js";
import { positionState, readPosition, quoteAdd, quoteRemove, U64 } from "./v2.js";

export function liquidityTools(ctx) {
  const {need,key,pk,tool,keyArg,unitsArg,integer,approval,signer,approved,snapshot,
    walletBalance,instruction,digest,review} = ctx;
  const pair = {pool:keyArg("Lean v2 pool."),position:keyArg("Position account address, distinct from its NFT mint.")};
  const terms = {...pair,action:{type:"string",enum:["add","remove","claim"]},
    send_a:unitsArg("Maximum A deposit, including any transfer fee.",true),
    send_b:unitsArg("Maximum B deposit, including any transfer fee.",true),
    liquidity:unitsArg("Unlocked liquidity units to remove."),
    slippage_bps:integer(0,5000,"Required for add or remove. Withdrawal minima are gross.")};
  const cut = (n,bps) => n-n*BigInt(bps)/10000n;

  async function owned(a,build) {
    const user=build ? signer(a.wallet) : null;
    const extra=[pk(a.position)];
    if (build) extra.push(pk(a.nft_account));
    const {pool:p,info,associated,extras}=await snapshot(a,{wallet:user,extra});
    const [account,nft]=extras;
    need(account && !account.executable && key(account.owner)===V2_PROGRAM,"Position is missing or belongs to another program.");
    let pos;
    try {
      const record=readPosition(account.data,bytes=>new PublicKey(bytes));
      pos=positionState(p,record);
    } catch { need(false,"Invalid position account or inconsistent liquidity."); }
    need(key(pos.pool)===a.pool && !pos.nft.equals(PublicKey.default),"Position does not belong to this pool.");
    const classic=p.progA.equals(TOKEN) && p.progB.equals(TOKEN) && !p.positionBlocked && !p.blocked && !p.impaired && !p.hooks;
    if (build) {
      need(classic,"Use an eligible pool with two classic SPL tokens.");
      need(walletBalance({account:nft},pos.nft,user)===1n,"The wallet does not hold the reviewed position NFT.");
    }
    const result={...info,position:a.position,nft_mint:key(pos.nft),builder_eligible:classic,
      unlocked:String(pos.unlocked),available:String(pos.available),locked:String(pos.locked),
      permanent:String(pos.permanent),cliff:String(pos.cliff),frequency:String(pos.frequency),
      periods:String(pos.periods),per_period:String(pos.perPeriod),can_adjust:pos.canAdjust,
      claim_a:String(pos.claimA),claim_b:String(pos.claimB),net_claim_a:String(pos.netClaimA),net_claim_b:String(pos.netClaimB),
      ownership_checked:build};
    return {result,p,pos,user,associated};
  }

  async function operate(a,build) {
    const {action,send_a,send_b,liquidity,slippage_bps:bps}=a;
    const add=action==="add",remove=action==="remove";
    need(add === (send_a!==undefined) && add === (send_b!==undefined) &&
      remove === (liquidity!==undefined) && (add || remove) === (bps!==undefined),
      "For add supply send_a, send_b and slippage_bps. Remove requires liquidity and slippage_bps. Claim takes none of these.");
    const {result,p,pos,user,associated}=await owned(a,build);
    need(!p.hooks && !p.blocked && !p.positionBlocked && !p.impaired,"This position has incompatible controls or unavailable reserves.");
    const args={pool:a.pool,position:a.position,action,quote_slot:a.quote_slot ?? result.slot};
    let quote, amounts, op;
    if (add) {
      const x=BigInt(send_a),y=BigInt(send_b);
      let q;
      try { q=quoteAdd(p,x,y); } catch { need(false,"Deposit is outside the pool limits or too small for a liquidity unit."); }
      const minimum=cut(q.liquidity,bps);
      need(minimum>0n,"Minimum liquidity must be positive.");
      quote={liquidity:String(q.liquidity),minimum_liquidity:String(minimum),pay_a:String(q.payA),pay_b:String(q.payB),
        refund_a:String(q.refundA),refund_b:String(q.refundB)};
      Object.assign(args,{send_a,send_b,slippage_bps:bps});
      amounts=[x,y,minimum]; op=1;
    } else if (remove) {
      const n=BigInt(liquidity);
      need(n<=pos.available,"Withdrawal exceeds the available unlocked position.");
      let q;
      try { q=quoteRemove(p,n); } catch { need(false,"Withdrawal would return no tokens or exceeds the pool limits."); }
      const x=cut(q.grossA,bps),y=cut(q.grossB,bps);
      quote={liquidity,gross_a:String(q.grossA),gross_b:String(q.grossB),net_a:String(q.netA),net_b:String(q.netB),
        minimum_gross_a:String(x),minimum_gross_b:String(y)};
      Object.assign(args,{liquidity,slippage_bps:bps});
      amounts=[n,x,y]; op=2;
    } else {
      need((pos.netClaimA || pos.netClaimB) && pos.claimA<=p.a.owed && pos.claimB<=p.b.owed,
        "No claimable fees, or fees exceed the recorded LP balance.");
      quote={gross_a:String(pos.claimA),gross_b:String(pos.claimB),net_a:String(pos.netClaimA),net_b:String(pos.netClaimB)};
      amounts=[]; op=4;
    }
    const reviewHash=digest(["lean-v2-liquidity",result.review_sha256,result.nft_mint,args,quote]);
    const receipt={...result,action,quote,pool_review_sha256:result.review_sha256,review_sha256:reviewHash,
      scope:add ? "Maximum token debits and minimum liquidity are encoded on chain." :
        remove ? "The program enforces gross output minima before token transfer fees." :
        "Claim has no amount minimum. Accrued fees can change before execution."};
    if (!build) return {...receipt,build_args:result.builder_eligible ? {...args,review_sha256:reviewHash} : null};
    approved(a,result.slot,reviewHash);
    const [left,right]=associated;
    const x=walletBalance(left,p.mintA,user),y=walletBalance(right,p.mintB,user);
    if (add) need(x>=amounts[0] && y>=amounts[1],"Insufficient token balances for this deposit.");
    else need(x+BigInt(quote.net_a)<=U64 && y+BigInt(quote.net_b)<=U64,"A wallet token account would overflow.");
    const keys=[user,p.address,p.auth,pk(a.position),pk(a.nft_account),p.mintA,p.mintB,p.vaultA,p.vaultB,
      left.key,right.key,TOKEN,TOKEN];
    return {...receipt,wallet:a.wallet,nft_account:a.nft_account,quote_slot:a.quote_slot,
      instruction:instruction(keys,[0,1,3,7,8,9,10],op,amounts),review};
  }

  return [
    tool("get_v2_position","Read an existing position's NFT mint, unlocked, locked and permanent liquidity and accrued token fees. Does not establish ownership.",
      pair,async a=>(await owned(a,false)).result),
    tool("quote_v2_liquidity","Preview an add, remove or claim on an existing position. Use build_args after reviewing pool and mint controls.",
      terms,a=>operate(a,false),["pool","position","action"]),
    tool("build_v2_liquidity","Verify the position NFT and funded accounts and return one unsigned classic SPL instruction. Use unchanged build_args, wallet and nft_account.",
      {...terms,...approval,nft_account:keyArg("Existing wallet token account containing exactly one position NFT.")},
      a=>operate(a,true),["pool","position","action",...Object.keys(approval),"nft_account"]),
  ];
}
