// Fixed popular mints shared by the price feed and the token picker.
export const SOL = "So11111111111111111111111111111111111111112";
export const LEAN = "B2HU7PEkoKmhkMhfZa5tFN3YJdwLeLq6Fg85saoo111";

/** Mints this page vouches for: shown by name alone, first in the picker. */
export const TRUSTED = {
  [SOL]: "SOL",
  EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v: "USDC",
  Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB: "USDT",
  [LEAN]: "LEAN",
  LSoLDHpfdqaM4DSe76EX5Yj72ZT14UgLQFb7964QCib: "lSOL",
  JUPyiwrYJFskUPiHa7hkeR8VUtAeFoSYbKedZNsDvCN: "JUP",
  DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263: "BONK",
  J1toso1uCk3RLmjorhTtrVwY9HJ7X8V9yYac6Y7kGCPn: "JitoSOL",
  mSoLzYCxHdYgdzU16g5QSh3i5K3z3KZK7ytfqcJm7So: "mSOL",
  "2b1kV6DkPAnxd5ixfnxCpjxmKwqjjaYmCZfHsFu24GXo": "PYUSD",
};
export const POPULAR = Object.keys(TRUSTED);

function valid(q) {
  return q && Number.isFinite(q.usd) && q.usd>0 && Number.isSafeInteger(q.decimals) && q.decimals>=0 &&
    q.decimals<=18 && Number.isFinite(q.change) && q.change>-100 && q.change<=1e7;
}

// Public mint list only. Bound the observation gap against the provider's SOL
// quote to avoid presenting an old last trade as current day performance.
export function dailyFeed(data, now=Date.now()) {
  const slot=data?.[SOL]?.blockId;
  if (!Number.isSafeInteger(slot) || slot<=0) throw Error("No reference quote");
  const quotes={};
  for(const mint of POPULAR){
    const row=data[mint];
    if (!Number.isSafeInteger(row?.blockId) || row.blockId<=0 ||
        row.blockId>slot+150 || row.blockId<slot-2250) continue;
    const q={usd:row.usdPrice,decimals:row.decimals,change:row.priceChange24h};
    if (valid(q)) quotes[mint]=q;
  }
  if (!quotes[SOL]) throw Error("Incomplete reference quote");
  return {observed:now,quotes};
}

// Never use this optional indicator to change any balance, trade or valuation.
export function dailyChange(feed,asset,now=Date.now()) {
  if (!Object.hasOwn(TRUSTED,asset.mint) || !Number.isSafeInteger(feed?.observed) ||
      now-feed.observed>180000 || feed.observed>now+30000) return null;
  const q=feed.quotes?.[asset.mint];
  return valid(q) && q.decimals===asset.decimals && Number.isFinite(asset.usd) &&
    Math.abs(asset.usd/q.usd-1)<=0.03 ? q.change : null;
}
