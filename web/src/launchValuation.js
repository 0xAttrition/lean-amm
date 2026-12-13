// Indicative USD display only. The market feed contains fixed, public mints.
// No launch parameters, wallet addresses or custom mints are forwarded.
import { SOL, TRUSTED } from "./dayPrices.js";

const mintByName=Object.fromEntries(Object.entries(TRUSTED).map(([mint,name])=>[name,mint]));
const decimals={SOL:9,USDC:6,USDT:6,lSOL:9};
const positive=n=>Number.isFinite(n)&&n>0;
const compact=new Intl.NumberFormat("en-US",{notation:"compact",maximumSignificantDigits:3});
const precise=new Intl.NumberFormat("en-US",{maximumSignificantDigits:6});
const format=(n,prefix="$")=>prefix+(n<1e15?compact.format(n):n.toExponential(2));
const timestamp=observed=>new Date(observed).toISOString().slice(11,16)+" UTC";

let snapshot, pending, retryAt=0;
const listeners=new Set();

// Shared between homepage, Discover and the native launch preview. The page
// renders without waiting. A feed failure cannot block the quote-denominated UI.
export function warmLaunchPrices(onUpdate) {
  if (!pending && Date.now()>=retryAt) {
    retryAt=Date.now()+55000;
    pending=fetch("/api/market?feed=prices",{
      credentials:"omit",redirect:"error",signal:AbortSignal.timeout(6500)
    }).then(r=>r.ok?r.json():null).then(data=>{
      if (Number.isSafeInteger(data?.observed) && (!snapshot || data.observed>=snapshot.observed) &&
          data.observed<=Date.now()+30000) snapshot=data;
    }).catch(()=>{}).finally(()=>{
      pending=null;
      const list=[...listeners];
      listeners.clear();
      for (const refresh of list) refresh();
    });
  }
  if (pending) listeners.add(onUpdate);
}

export function usdRate(mint,dec,stakeRate=null,data=snapshot,now=Date.now()) {
  if (!Number.isSafeInteger(data?.observed) || data.observed<now-180000 || data.observed>now+30000 ||
      !Object.hasOwn(TRUSTED,mint) || !Object.hasOwn(decimals,TRUSTED[mint]) || decimals[TRUSTED[mint]]!==dec) return null;
  let usd,via="Jupiter";
  if (mint===mintByName.lSOL && positive(stakeRate)) {
    const ref=data.quotes?.[SOL];
    if (ref?.decimals!==9 || !positive(ref.usd)) return null;
    usd=ref.usd*stakeRate;
    via="Jupiter SOL price × stake pool rate";
  } else {
    const q=data.quotes?.[mint];
    if (q?.decimals!==dec) return null;
    usd=q.usd;
  }
  return positive(usd)?{usd,asOf:timestamp(data.observed),via}:null;
}

// The sale index computes values from the allocation table and the pool's
// opening ratio. Raised amount, maximum and circulating supply are not FDV.
export function openingValue(sale,data=snapshot,now=Date.now()) {
  const {starting_fdv:f,currency}=sale;
  if (!f || !["SOL","USDC"].includes(currency) || !positive(f.soft) || !positive(f.hard) ||
      f.soft>f.hard || (f.current!=null && (!positive(f.current) || f.current<f.soft || f.current>f.hard))) return null;
  const ref=usdRate(mintByName[currency],decimals[currency],null,data,now);
  const rate=ref?.usd??1,lo=(f.current??f.soft)*rate, hi=(f.current??f.hard)*rate;
  if(!positive(lo)||!positive(hi)) return null;
  const prefix=ref?"$":"",suffix=ref?"":" "+currency;
  const first=format(lo,prefix),last=format(hi,prefix);
  const range=first===last?first:first+"–"+last;
  const basis=f.current!=null?"At currently accepted contributions.":"Soft to hard cap.";
  const source=ref?"Jupiter at "+ref.asOf+" · 1 "+currency+" ≈ $"+precise.format(rate)+".":"USD quote unavailable.";
  return {text:"≈ "+range+suffix,
    title:"Opening pool price × full supply (FDV). "+basis+" "+source};
}

// Value the effective reserves directly, preserving the fraction of a quote
// base unit that can be lost by formatting the opening price or flooring FDV.
export function poolValue(terms,rate) {
  if (!rate || !positive(rate.usd)) return null;
  const {virtualB,supply,virtualA,dec}=terms;
  const quote=Number(virtualB*supply)/Number(supply+virtualA)/10**dec;
  const usd=quote*rate.usd;
  return positive(usd)?"≈ $"+(usd<1e12?precise.format(usd):usd.toExponential(4)):null;
}
