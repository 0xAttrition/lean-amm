import { Buffer } from "buffer";
import { ComputeBudgetProgram, PublicKey, Transaction, TransactionInstruction } from "@solana/web3.js";
import { TOKEN, WSOL, ATA, ataOf, createAtaIx } from "./amm.js";
import { V2_PROGRAM } from "./v2deployment.js";

const key = k => k.toBase58();
const side = (leg,input) => leg.p[leg.aToB === input ? "mintA" : "mintB"];
const impact = (leg,amount) => {
  const {p,q,aToB} = leg;
  const x = aToB ? p.resA+p.virtA : p.resB+p.virtB;
  const net = amount-q.inputFee-(q.onInput ? q.total : 0n);
  return Number(net)/Number(x+net);
};
const supported = leg => leg.kind === "v2" && !leg.p.hooks && !leg.p.impaired &&
  !leg.p.blocked && leg.p.active && leg.p.liquidity;
const bounded = (n,bps) => n - n*BigInt(bps)/10000n;

// Only two distinct, live, hook-free pools. Quote both stages for the
// wallet's actual credited amounts, including both token transfer fees.
// Split the tolerance across stages, bounding the final minimum against
// what swapping *all* the estimated proceeds would have paid.
export function viaPoolsV2(from,to,amount,slip,pools,direct) {
  if (!from || !to || from === to || !Number.isInteger(slip) || slip < 1 || slip > 5000) return [];
  const starts = new Set(), ends = new Set(), routes = [];
  for (const p of pools) {
    const a = key(p.mintA), b = key(p.mintB);
    if (a === from || b === from) starts.add(a === from ? b : a);
    if (a === to || b === to) ends.add(a === to ? b : a);
  }
  for (const via of starts) {
    if (!ends.has(via) || via === from || via === to) continue;
    for (const first of direct(from,via,amount).filter(supported)) {
      if (amount && (!first.q || !first.out)) continue;
      const midOut = first.out, mid = bounded(midOut,Math.floor(slip/2));
      const seconds = direct(via,to,mid || null).filter(supported);
      const full = new Map((mid === midOut ? seconds : direct(via,to,midOut))
        .map(r => [key(r.p.address),r.out]));
      for (const leg of seconds) {
        if (leg.p.address.equals(first.p.address) || !first.progOut.equals(leg.progIn) ||
            first.decOut !== leg.decIn || !side(first,false).equals(side(leg,true))) continue;
        const fullOut = full.get(key(leg.p.address));
        if (amount && (!leg.q || !leg.out || !fullOut)) continue;
        const min = amount ? bounded(fullOut,slip) : 0n;
        if (amount && min > leg.out) continue;
        const firstImpact = amount ? impact(first,amount) : 0;
        const lastImpact = amount ? impact(leg,mid) : 0;
        routes.push({ ...leg,kind:"hopV2",first,leg,p2:first.p,via,mid,midOut,min,amount,
          decIn:first.decIn,progIn:first.progIn,decMid:first.decOut,firstImpact,lastImpact,
          impact:1-(1-firstImpact)*(1-lastImpact) });
      }
    }
  }
  return routes;
}

const check = ok => { if (!ok) throw Error("The two-pool route changed. Review a fresh quote."); };
function parts(built,user,leg,amount,min) {
  const list = built.tx.instructions.filter(i=>!i.programId.equals(ComputeBudgetProgram.programId));
  const input = side(leg,true), output = side(leg,false);
  const nativeIn = input.equals(WSOL), nativeOut = output.equals(WSOL);
  const native = nativeIn || nativeOut;
  // The v2 client creates an isolated native account for a SOL endpoint.
  check(!built.hookSimulation && built.signers.length === Number(native) &&
    list.length === (nativeIn ? 7 : nativeOut ? 4 : 2));
  const ix = list.at(native ? -2 : -1), data = Buffer.from(ix.data);
  check(key(ix.programId) === V2_PROGRAM && data.length === 20 && data[0] === 3 &&
    data[1] === (leg.aToB ? 0 : 1) && data.readBigUInt64LE(2) === amount &&
    data.readBigUInt64LE(10) === min && !data[18] && !data[19] && ix.keys.length === 11 &&
    ix.keys[0].pubkey.equals(user) && ix.keys[1].pubkey.equals(leg.p.address) &&
    ix.keys[3].pubkey.equals(input) && ix.keys[4].pubkey.equals(output));
  const account = (mint,program) => mint.equals(WSOL)
    ? built.signers[0].publicKey : ataOf(user,mint,program);
  check(ix.keys[7].pubkey.equals(account(input,leg.progIn)) &&
    ix.keys[8].pubkey.equals(account(output,leg.progOut)));
  if (native) {
    const close = list.at(-1);
    check(close.programId.equals(TOKEN) && close.data[0] === 9 &&
      close.keys[0].pubkey.equals(built.signers[0].publicKey) && close.keys[1].pubkey.equals(user));
  }
  return {list, ix, signers:built.signers};
}

export async function buildPoolsV2(connection,user,q,priority,swap) {
  const {best:b,amount,min} = q, {first,leg,mid} = b;
  check(b.kind === "hopV2" && b.amount === amount && b.min === min && min > 0n && mid > 0n &&
    mid <= first.out && min <= leg.out && !first.p.address.equals(leg.p.address) &&
    supported(first) && supported(leg) && first.progOut.equals(leg.progIn) &&
    key(side(first,false)) === b.via && key(side(leg,true)) === b.via &&
    !side(first,true).equals(side(leg,false)) && Number.isSafeInteger(priority) && priority >= 0);
  // Each recheck verifies the deployment, mint authorities, current fee
  // and minimum separately. Failure on either side prevents wallet review.
  const [a,z] = await Promise.all([
    swap(connection,user,{best:first,amount,min:mid},priority).then(x=>parts(x,user,first,amount,mid)),
    swap(connection,user,{best:leg,amount:mid,min},priority).then(x=>parts(x,user,leg,mid,min)),
  ]);
  const tx = new Transaction({feePayer:user}).add(ComputeBudgetProgram.setComputeUnitLimit({units:600000}));
  if (priority) tx.add(ComputeBudgetProgram.setComputeUnitPrice({microLamports:priority}));
  const signers = [...a.signers];
  if (b.via === key(WSOL)) {
    // Carry the first leg's temporary WSOL account into the next swap.
    // Omit the second account and funding transfer, then return rent and
    // any unused SOL to this payer by closing the original account.
    // The account builder visits mint A then mint B. If SOL is mint B,
    // the output ATA precedes the temporary SOL setup instead of following it.
    const outputAta = createAtaIx(user,user,side(leg,false),leg.progOut);
    const candidates = z.list.filter(ix=>ix.programId.equals(ATA));
    check(candidates.length===1 && outputAta.keys[1].pubkey.equals(z.ix.keys[8].pubkey));
    const [actual] = candidates;
    check(outputAta.data.equals(actual.data) && outputAta.keys.length===actual.keys.length &&
      outputAta.keys.every(({pubkey,isSigner,isWritable},i)=>{
        const k=actual.keys[i];
        return pubkey.equals(k.pubkey) && isSigner===k.isSigner && isWritable===k.isWritable;
      }));
    const keys = z.ix.keys.map((k,i)=>i === 7 ? {...k,pubkey:a.ix.keys[8].pubkey} : k);
    const second = new TransactionInstruction({programId:z.ix.programId,keys,data:z.ix.data});
    tx.add(...a.list.slice(0,-1),outputAta,second,a.list.at(-1));
  } else {
    check(a.ix.keys[8].pubkey.equals(z.ix.keys[7].pubkey));
    tx.add(...a.list,...z.list);
    signers.push(...z.signers);
  }
  const message = new Transaction({feePayer:user,recentBlockhash:PublicKey.default.toBase58()})
    .add(...tx.instructions).compileMessage();
  const size = 1 + 64*message.header.numRequiredSignatures + message.serialize().length;
  check(size <= 1232 && message.header.numRequiredSignatures === signers.length+1);
  return {tx,signers,size};
}
