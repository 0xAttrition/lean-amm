// V2-only trade ledger. Keep cost, proceeds and inventory in integer atoms.
// Never use an external quote or a cross-market price to fill in missing basis.
import { localTrade, localPair } from "./marketData.js";
import { U64, quoteSwap } from "./v2.js";

const validAmount=x=>typeof x==="string" && /^[1-9]\d{0,19}$/.test(x) && BigInt(x)<=U64;
const signature=x=>typeof x==="string" && /^[1-9A-HJ-NP-Za-km-z]{64,88}$/.test(x);
export function tradingResults({feed,owner,pools,held,now=Math.floor(Date.now()/1000),sell=quoteSwap}) {
  if (!feed || !Array.isArray(feed.trades) || !Array.isArray(feed.opened) ||
      !Number.isSafeInteger(feed.through) || !Number.isSafeInteger(feed.from) || feed.from<0 ||
      feed.from>feed.through || !Number.isSafeInteger(feed.gaps) || feed.gaps<0) return null;
  const fresh=feed.through<=now+30 && feed.through>=now-300;
  const pairs=new Map(pools.map(p=>localPair(p)).filter(p=>p.version==="v2").map(p=>[p.id,p]));
  const ledger=new Map(), touched=new Map(), seen=new Set(), recent=[];
  let invalid=false, last=0;
  for (let i=feed.trades.length-1;i>=0;i--) {
    const row=feed.trades[i];
    if (!row || typeof row.user!=="string") { invalid=true; continue; }
    if (row.user!==owner) continue;
    const pair=pairs.get(row.pool);
    const trade=pair && localTrade(row,pair);
    const fingerprint=JSON.stringify([row.sig,row.pool,row.side,row.in,row.out]);
    if (!trade || !signature(row.sig) || !Number.isSafeInteger(row.t) || row.t<last || row.t>feed.through ||
        !validAmount(row.in) || !validAmount(row.out) || seen.has(fingerprint)) {
      invalid=true; continue;
    }
    last=row.t;
    seen.add(fingerprint);
    const buy=trade.side==="buy";
    const size=BigInt(buy ? row.out : row.in), value=BigInt(buy ? row.in : row.out);
    const {base,quote,id,pool:p,baseIsA}=pair;
    const bd=baseIsA ? p.decA : p.decB, qd=baseIsA ? p.decB : p.decA;
    const entry=ledger.get(id) ?? {base,quote,id,bd,qd,count:0,qty:0n,cost:0n,realized:0n,
      missing:!fresh || !(feed.from===0 && feed.gaps===0 || feed.from>0 &&
        feed.opened.some(o=>o?.pool===id && Number.isSafeInteger(o.time) && o.time>=feed.from && o.time<=row.t))};
    const ids=touched.get(base) ?? new Set();
    ids.add(id); touched.set(base,ids);
    entry.count++;
    if (buy) {
      entry.qty+=size;
      entry.cost+=value;
    } else if (size<=entry.qty) {
      const basis=entry.cost*size/entry.qty;
      entry.cost-=basis;
      entry.qty-=size;
      entry.realized+=value-basis;
    } else entry.missing=true;
    ledger.set(id,entry);
    recent.push({sig:row.sig,time:row.t,side:trade.side,size,value,base,quote,bd,qd});
  }
  for (const item of ledger.values()) {
    const {pool,baseIsA}=pairs.get(item.id);
    const balance=held.balances.get(item.base);
    item.missing ||= invalid || touched.get(item.base).size!==1 || !!held.issues.length ||
      (balance?.amount ?? 0n)!==item.qty || (balance && balance.decimals!==item.bd) || false;
    item.unrealized=null;
    if (item.missing) {
      item.realized=item.cost=item.qty=null;
    } else if (item.qty>0n && !balance?.frozen) {
      try {
        const out=sell(pool,baseIsA,item.qty)?.received;
        if (typeof out==="bigint" && out>0n) item.unrealized=out-item.cost;
      } catch { /* No executable quote for this size. */ }
    }
  }
  return {results:[...ledger.values()],recent:recent.reverse(),through:feed.through,
    partial:invalid || !fresh || feed.gaps>0 || feed.from>0};
}
