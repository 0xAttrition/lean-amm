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

const quantity=value=>typeof value==="string" && /^\d{1,22}(?:\.\d{1,20})?$/.test(value) && positive(Number(value));

// Restrict feed additions to public labels and amounts only. Never pass
// program IDs, authorities or instructions to the receipt builder.
export function launchTerms(s) {
  const wallet=quantity(s.wallet_cap) ? s.wallet_cap : null;
  const bps=Number.isInteger(s.wallet_cap_bps)&&s.wallet_cap_bps>0&&s.wallet_cap_bps<=10000?s.wallet_cap_bps:0;
  const rate=Number.isInteger(s.trade_fee_ppb)&&s.trade_fee_ppb>=500000&&s.trade_fee_ppb<=890000000?s.trade_fee_ppb:0;
  const features=[];
  if(s.custom_token===true)features.push(s.mint_mode==="retain"?"Mint authority retained":"Custom token controls");
  if(s.virtual_curve===true)features.push("Virtual reserves");
  if(s.adjustable===true)features.push("Adjustable pool");
  if(rate)features.push(rate/10000000+(s.variable_fee===true?"% starting base fee":"% swap fee"));
  if(wallet&&["SOL","USDC"].includes(s.currency))
    features.push((bps?bps/100+"% per wallet · ":"")+wallet+" "+s.currency+(bps?" now":" per wallet"));
  return features;
}

// A pool with virtual reserves or a taxed deposit can open at a different
// price to the sale. Never substitute the sale FDV for a missing pool quote.
export function openingValue(sale,data=snapshot,now=Date.now()) {
  const {currency}=sale;
  const separate=sale.virtual_curve===true||sale.custom_token===true;
  const f=sale.opening_pool_fdv??(separate?null:sale.starting_fdv);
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
  const supply=quantity(sale.token_supply)?Number(sale.token_supply):null;
  let price;
  if (supply && sale.opening_pool_fdv) {
    const quote=n=>Number((n/supply).toPrecision(5)).toString();
    const a=quote(f.current??f.soft), b=quote(f.current??f.hard);
    price=(a===b?a:a+"–"+b)+" "+currency+" per token";
  }
  return {text:"≈ "+range+suffix, price,
    title:"Opening pool price × full supply (FDV). "+basis+" "+
      (separate?"Includes virtual reserves and current transfer taxes where applicable. The sale price can differ. ":"")+source};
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
