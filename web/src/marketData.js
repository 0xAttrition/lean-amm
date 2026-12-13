// Display only. These reads never participate in routing, quotes or signing.
// Times are Unix seconds. Prices and amounts are for whole tokens. Unknown
// numbers (including volume without coverage) are null, never invented zeroes.
import { PublicKey } from "@solana/web3.js";
import { TOKEN, TOKEN_2022, WSOL } from "./amm.js";
import { info, LEAN } from "./tokens.js";

export const METEORA_POOL = "6VxucyJRTbi6WzX3wSZe4bpW5eHHC4EeJrCcsJXhynPw";
const GECKO = "https://api.geckoterminal.com/api/v2/networks/solana/pools/" + METEORA_POOL;
const METEORA = "https://damm-v2.datapi.meteora.ag/pools/" + METEORA_POOL;
const SOL = WSOL.toBase58();
const QUOTES = [
  "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v",
  "Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB",
  SOL, "LSoLDHpfdqaM4DSe76EX5Yj72ZT14UgLQFb7964QCib",
];
const INTERVALS = new Map([[60,"minute"],[300,"minute"],[900,"minute"],
  [3600,"hour"],[14400,"hour"],[86400,"day"]]);
const DAY = 86400, LIMIT = 200;
const key = value => typeof value === "string" ? value : value?.toBase58();
const isKey = s => typeof s === "string" && /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(s);
const numeric = x => typeof x === "string" && x.trim() ? Number(x) : x;
const finite = x => Number.isFinite(numeric(x)) ? numeric(x) : null;
const positive = x => finite(x) > 0 ? Number(x) : null;
const nonnegative = x => finite(x) != null && x >= 0 ? Number(x) : null;
const timestamp = n => Number.isSafeInteger(n) && n > 0 && n <= Date.now()/1000+300 ? n : null;
const whole = (n, d) => positive(Number(n) / 10**d);
const check = valid => { if (!valid) throw Error("Incomplete market response"); };
const trustedPrice = mint => {
  const t = info(mint);
  return t.verified || t.trusted ? positive(t.usd) : null;
};

function orient(pool, preferredMint) {
  const a = key(pool.mintA), b = key(pool.mintB);
  if (preferredMint === a || preferredMint === b) return preferredMint === a;
  // Launch curves issue A against B. Otherwise prefer common quote mints,
  // including when A is SOL and B is the token of interest.
  if (pool.virtB > 0n && (!pool.virtA || (pool.byTime && pool.mode === 1))) return true;
  const score = x => QUOTES.includes(x) ? QUOTES.indexOf(x) : trustedPrice(x) ? 4 : 5;
  return score(a) >= score(b);
}

export function localPair(p, preferredMint, supplies=new Map()) {
  const baseIsA = orient(p, preferredMint);
  const a = key(p.mintA), b = key(p.mintB);
  const [base, quote] = baseIsA ? [a,b] : [b,a];
  const quoteUsd = trustedPrice(quote);
  const x = Number(p.resA) + Number(p.virtA ?? 0), y = Number(p.resB) + Number(p.virtB ?? 0);
  const bPerA = y/x * 10**(p.decA-p.decB);
  const quotePrice = p.impaired || p.liquidity === 0n ? null : positive(baseIsA ? bPerA : 1/bPerA);
  const price = positive(quotePrice * quoteUsd);
  const supply = (baseIsA ? whole(p.infoA?.supply, p.decA) : whole(p.infoB?.supply, p.decB))
    ?? supplies.get(base) ?? null;
  const cap = positive(supply * price);
  // Same conservative TVL basis as Pools. Do not mark an unpriced token
  // using a price set by its own creator, or count either virtual reserve.
  const usdA = trustedPrice(a), usdB = trustedPrice(b);
  const liquidity = !p.impaired && (usdA || usdB) ?
    nonnegative(Number(p.resA) / 10**p.decA * usdA + Number(p.resB) / 10**p.decB * usdB) : null;
  const trades = nonnegative(p.trades24h);
  // V2 Program.lean initializes pLastUp to the chain's Unix time at creation.
  // Only dynamic fee swaps can rewrite it. Activation may be scheduled later.
  const opened = p.version === 2 && p.dynamic === false ? timestamp(Number(p.lastUpdate)) : null;
  return { id:key(p.address), base, quote, baseIsA, pool:p, version:p.version === 2 ? "v2" : "v1",
    external:false, price, quotePrice, quoteUsd, supply, cap, capKind:cap ? "supply" : null,
    liquidity, createdAt:timestamp(p.created) ?? opened, trades, volume:trades === 0 ? 0 : null,
    change:trades === 0 && p.lastTrade ? 0 : null, volumeLowerBound:false };
}

function externalPair(gecko, damm, supplies) {
  const a = gecko?.data.attributes;
  const quoteUsd = positive(a?.quote_token_price_usd) ?? positive(damm?.token_y?.price);
  const quotePrice = positive(a?.base_token_price_quote_token) ?? positive(damm?.current_price);
  const price = positive(a?.base_token_price_usd) ?? positive(quotePrice * quoteUsd);
  const supply = positive(damm?.token_x?.total_supply) ?? supplies.get(LEAN) ?? null;
  const reported = positive(a?.market_cap_usd);
  const cap = reported ?? positive(price * supply);
  const count = a?.transactions?.h24;
  return { id:METEORA_POOL, base:LEAN, quote:SOL, baseIsA:true, pool:null, version:"meteora",
    external:true, price, quotePrice, quoteUsd, supply, cap, capKind:reported ? "market" : cap ? "supply" : null,
    liquidity:nonnegative(a?.reserve_in_usd) ?? nonnegative(damm?.tvl),
    createdAt:timestamp(Date.parse(a?.pool_created_at) / 1000) ?? timestamp(damm?.created_at / 1000),
    trades:Number.isSafeInteger(count?.buys) && Number.isSafeInteger(count?.sells) ? count.buys + count.sells : null,
    volume:nonnegative(a?.volume_usd?.h24) ?? nonnegative(damm?.volume?.["24h"]),
    change:finite(a?.price_change_percentage?.h24), volumeLowerBound:false };
}

// V1's indexed side is relative to mint A. V2's transfer amounts are bound
// to the verified pool, mints, vaults and decimals before being displayed.
export function localTrade(row, pair) {
  const p = pair.pool, bToA = row?.side === "buy";
  if (!timestamp(row?.t) || (!bToA && row.side !== "sell")) return null;
  if (pair.version === "v2" && (row.pool !== pair.id || row.auth !== key(p.auth) ||
      row.mi !== key(bToA ? p.mintB : p.mintA) || row.mo !== key(bToA ? p.mintA : p.mintB) ||
      row.vi !== key(bToA ? p.vaultB : p.vaultA) || row.vo !== key(bToA ? p.vaultA : p.vaultB) ||
      row.decIn !== (bToA ? p.decB : p.decA) || row.decOut !== (bToA ? p.decA : p.decB))) return null;
  const buy = pair.baseIsA === bToA;
  const amount = whole(buy ? row.out : row.in, pair.baseIsA ? p.decA : p.decB);
  const quote = whole(buy ? row.in : row.out, pair.baseIsA ? p.decB : p.decA);
  const total = positive(quote * (pair.quoteUsd ?? 1));
  if (!amount || !total || !positive(total / amount)) return null;
  return { time:row.t, side:buy ? "buy" : "sell", price:total / amount, amount, total,
    user:row.user, sig:row.sig };
}

function externalTrade(row) {
  const a = row?.attributes;
  if (!a || a.is_anomalous) return null;
  const buy = a.from_token_address === SOL && a.to_token_address === LEAN;
  if (!buy && !(a.from_token_address === LEAN && a.to_token_address === SOL)) return null;
  const time = timestamp(Date.parse(a.block_timestamp) / 1000);
  const total = positive(a.volume_in_usd), amount = positive(buy ? a.to_token_amount : a.from_token_amount);
  if (!time || !amount || !total || !positive(total / amount)) return null;
  const price = positive(buy ? a.price_to_in_usd : a.price_from_in_usd) ?? total / amount;
  return { time, amount, total, price, side:buy ? "buy" : "sell",
    sig:a.tx_hash, user:a.tx_from_address };
}

function rawPrice(pair, x) {
  const p = pair.pool, bPerA = Number(x) * 10**(p.decA-p.decB);
  return positive((pair.baseIsA ? bPerA : 1 / bPerA) * (pair.quoteUsd ?? 1));
}

function candle(time, open, high, low, close, volume) {
  if (!timestamp(time) || ![open, high, low, close].every(x => positive(x))) return null;
  return { time, open, high:Math.max(high, low, open, close), low:Math.min(low, high, open, close),
    close, volume:nonnegative(volume) };
}

function bars(trades, interval) {
  const out = [];
  for (const { time, price, total } of [...trades].reverse()) {
    const bucket = Math.floor(time / interval) * interval, last = out.at(-1);
    if (bucket === last?.time) {
      last.high = Math.max(last.high, price);
      last.low = Math.min(last.low, price);
      last.close = price;
      last.volume += total;
    } else out.push(candle(bucket, price, price, price, price, total));
  }
  return out;
}

function localWindow(pair, feed) {
  const v2 = pair.version === "v2";
  const rows = v2 ? feed.trades.filter(x => x.pool === pair.id) : feed.trades;
  const trades = rows.map(x => localTrade(x, pair)).filter(Boolean).sort((a,b) => b.time-a.time);
  const through = v2 ? feed.through : feed.indexedThrough;
  const complete = trades.length === rows.length;
  const from = v2 ? feed.from : rows.length < LIMIT ? 0 : rows.at(-1).t + 1;
  return { trades, rows, from, through, complete };
}

function summarize(pair, feed, chart) {
  if (!feed) return;
  const { rows, trades, through, from, complete } = localWindow(pair, feed);
  const start = through - DAY;
  if (!timestamp(through) || through < Date.now()/1000 - 300) return;
  // The v2 volume endpoint covers [start, through). The last finalized
  // second can still gain another block before the next index refresh.
  const day = trades.filter(x => x.time >= start &&
    (pair.version === "v2" ? x.time < through : x.time <= through));
  const covered = complete && (from <= start || (pair.createdAt && from <= pair.createdAt));
  if (covered) pair.trades = day.length;
  if ((covered || day.length) && pair.quoteUsd) {
    pair.volume = nonnegative(day.reduce((sum,t) => sum + t.total, 0));
    pair.volumeLowerBound = !covered;
  }
  // Compare the same pool and denomination at both times. V1 records the
  // post-swap price. V2 only has execution prices, so compare executions.
  let before, after;
  if (pair.version === "v1") {
    before = rows.find(x => x.t <= start)?.price;
    if (!before && chart) {
      const older = chart.candles.filter(x => x.time + chart.interval <= start);
      before = older.at(-1)?.close;
    }
    before = rawPrice(pair, before);
    after = rawPrice(pair, rows[0]?.price);
  } else if (covered) {
    before = trades.find(x => x.time <= start)?.price;
    after = trades[0]?.price;
  }
  if (before && after) pair.change = finite((after / before - 1) * 100);
}

async function parallel(items, width, task) {
  const queue = items.values();
  await Promise.all(Array.from({ length:width }, async () => {
    for (const item of queue) await task(item);
  }));
}

export function createMarketData({ api = "", connection, fetcher = globalThis.fetch } = {}) {
  const cache = new Map(), supplies = new Map();
  const peek = k => {
    const item = cache.get(k);
    return item?.expires > Date.now() ? item.value : null;
  };
  function load(k, ttl, read) {
    const prior = cache.get(k);
    if (prior?.pending) return prior.pending;
    if (prior?.next > Date.now()) return Promise.resolve(peek(k));
    const entry = prior ?? {};
    if (!prior && cache.size >= 96) cache.delete(cache.keys().next().value);
    cache.set(k, entry);
    entry.pending = Promise.resolve().then(read).then(value => {
      entry.value = value;
      entry.received=Date.now();
      entry.stale=false;
      entry.next = Date.now() + ttl * 1000;
      entry.expires = entry.next + 30000;
      return value;
    }).catch(() => {
      entry.stale=true;
      entry.next = Date.now() + 12000;
      return peek(k);
    }).finally(() => { entry.pending = null; });
    return entry.pending;
  }
  const get = (url, ttl, validate, select = x => x) => load(url, ttl, async () => {
    const r = await fetcher(url, { headers:{ Accept:"application/json" }, credentials:"omit",
      referrerPolicy:"no-referrer", signal:AbortSignal.timeout(8500) });
    check(r.ok && !(Number(r.headers?.get("content-length")) > 6 * 1024 * 1024));
    const data = await r.json();
    check(validate(data));
    return select(data);
  });
  const v2 = "/api/market?feed=v2", ages = "/api/market?feed=ages";
  const tradesUrl = id => api + "/trades?pool=" + id + "&limit=" + LIMIT;
  const chartUrl = (id, interval) => {
    const since = Math.max(0, Math.floor(Date.now()/3600000)*3600 - 20000*interval);
    return api + "/chart?pool=" + id + "&interval=" + interval + "&since=" + since;
  };
  const readV2 = () => get(v2, 12, x => timestamp(x?.through) && nonnegative(x.from) != null &&
    Array.isArray(x.opened) && Array.isArray(x.trades));
  const readTrades = id => api && isKey(id) ? get(tradesUrl(id), 12, x =>
    x?.pool === id && Array.isArray(x.trades) && x.trades.length <= LIMIT) : null;
  const readChart = (id, interval) => api && isKey(id) ? get(chartUrl(id, interval), 12, x =>
    x?.pool === id && x.interval === interval && Array.isArray(x.candles),
    x => ({ interval, candles:x.candles.slice(-2000), truncated:x.candles.length > 2000 })) : null;

  // Share external prices with the market list. A failed refresh may keep
  // a previous display value but must never trigger a new alert.
  async function externalSpot(force=false) {
    if(force)for(const url of [GECKO,METEORA]) {
      const prior=cache.get(url);
      if(prior&&!prior.pending)prior.next=0;
    }
    await Promise.all([
      get(GECKO, 40, x => x?.data?.attributes?.address === METEORA_POOL &&
        x.data.relationships?.base_token?.data?.id === "solana_" + LEAN &&
        x.data.relationships?.quote_token?.data?.id === "solana_" + SOL),
      get(METEORA, 60, x => x?.address === METEORA_POOL && x.token_x?.address === LEAN &&
        x.token_y?.address === SOL)
    ]);
    const fresh=url=>cache.get(url)?.stale?null:peek(url);
    return externalPair(fresh(GECKO),fresh(METEORA),supplies);
  }

  function pair(pool, preferredMint) {
    const out = localPair(pool, key(preferredMint), supplies);
    const modern = out.version === "v2", feed = peek(modern ? v2 : tradesUrl(out.id));
    const opened = modern ? feed?.opened : peek(ages)?.opened;
    out.createdAt ??= timestamp(opened?.find(x => x.pool === out.id)?.time);
    summarize(out, feed, peek(chartUrl(out.id, 60)));
    return out;
  }
  const pairs = pools => [...pools.map(p => pair(p)), externalPair(peek(GECKO), peek(METEORA), supplies)];

  async function readSupplies(list) {
    if (!connection) return;
    const mints = new Map([[LEAN, 6]]);
    for (const p of list) {
      if (p.external || p.base === SOL || p.version === "v2" || !isKey(p.base)) continue;
      if (mints.size >= 100) break;
      mints.set(p.base, p.baseIsA ? p.pool.decA : p.pool.decB);
    }
    const ids = [...mints.keys()];
    // One batched, read-only mint query. Never assume a launch supply for
    // an ordinary pool, or infer circulating amounts from vault balances.
    await load("supply:" + ids.sort().join(","), 90, async () => {
      const reader = connection();
      const accounts = await reader.getMultipleAccountsInfo(ids.map(m => new PublicKey(m)), "confirmed");
      if (reader !== connection()) throw Error("Changed reader");
      for (const [i, a] of accounts.entries()) {
        const mint = ids[i], d = a?.data;
        if (!a || a.executable || d?.length < 82 || d[45] !== 1 || d[44] !== mints.get(mint) ||
            !(a.owner.equals(TOKEN) || a.owner.equals(TOKEN_2022))) continue;
        const raw = new DataView(d.buffer, d.byteOffset, d.byteLength).getBigUint64(36, true);
        supplies.set(mint, whole(raw, d[44]));
      }
      return true;
    });
  }

  async function discover(pools) {
    const native = pools.map(p => pair(p)), old = native.filter(p => p.version === "v1");
    // Old, inactive launches already have their trade counts in /pools.
    // Bound fan-out on the list. Selecting any individual pool still loads it.
    const active = old.filter(p => p.pool.trades24h !== 0).slice(0, 16);
    await Promise.all([
      readSupplies(native),
      native.length !== old.length && readV2(),
      old.some(p => !p.createdAt) && get(ages, 600, x => Array.isArray(x?.opened)),
      externalSpot(),
      parallel(active, 4, async p => {
        const data = await readTrades(p.id);
        if (data?.trades.length === LIMIT && data.trades.at(-1).t > data.indexedThrough - DAY)
          await readChart(p.id, 60);
      }),
    ]);
    return pairs(pools);
  }

  // GeckoTerminal may throttle a public reader. Meteora also publishes
  // pool OHLC prices directly in SOL, with a smaller set of granularities.
  async function meteoraHistory(interval) {
    const frame = ({ 300:"5m", 900:"5m", 3600:"1h", 14400:"4h", 86400:"24h" })[interval];
    if (!frame) return null;
    const step = interval === 900 ? 300 : interval;
    const end = Math.floor(Date.now() / 1000 / step)*step;
    const url = METEORA + "/ohlcv?timeframe=" + frame + "&start_time=" + (end-80*step) + "&end_time=" + end;
    const response = await get(url, 60, x => x?.timeframe === frame && Array.isArray(x.data));
    if (!response) return null;
    const rate = positive(peek(METEORA)?.token_y?.price) ?? trustedPrice(SOL);
    const candles = [];
    for (const k of response.data) {
      if (!timestamp(k?.timestamp) || !(k.volume > 0)) continue;
      const time = Math.floor(k.timestamp / interval)*interval;
      const item = candle(time,...[k.open,k.high,k.low,k.close].map(x => x*(rate ?? 1)),null);
      if (!item) continue;
      const last = candles.at(-1);
      if (last?.time === time) {
        last.high = Math.max(last.high,item.high);
        last.low = Math.min(last.low,item.low);
        last.close = item.close;
      } else candles.push(item);
    }
    if (!candles.length) return null;
    return { candles, trades:[], sampled:cache.get(url)?.received,stale:cache.get(url)?.stale,
      source:rate ? "Meteora · current SOL conversion" : "Meteora",
      currency:rate ? "USD" : SOL, unavailable:false, tradesUnavailable:true, partial:true };
  }

  async function externalHistory(interval) {
    const period = INTERVALS.get(interval);
    const multiple = interval / ({ minute:60, hour:3600, day:DAY })[period];
    const url = GECKO + "/ohlcv/" + period + "?aggregate=" + multiple + "&limit=500&currency=usd&token=base";
    const [chart, recent] = await Promise.all([
      get(url, 35, x => x?.meta?.base?.address === LEAN && x.meta.quote?.address === SOL &&
        Array.isArray(x.data?.attributes?.ohlcv_list)),
      get(GECKO + "/trades", 24, x => Array.isArray(x?.data)),
    ]);
    if (!chart && !recent) {
      const alternate = await meteoraHistory(interval);
      if (alternate) return alternate;
    }
    const trades = recent?.data.map(externalTrade).filter(Boolean).sort((a,b) => b.time-a.time) ?? [];
    const candles = chart?.data.attributes.ohlcv_list.filter(Array.isArray)
      .map(k => candle(...k.map(finite))).filter(Boolean) ?? bars(trades, interval);
    return { candles, trades, source:"GeckoTerminal · Meteora", currency:"USD",
      sampled:cache.get(recent?GECKO+"/trades":url)?.received,
      stale:!!(chart&&cache.get(url)?.stale||recent&&cache.get(GECKO+"/trades")?.stale),
      partial:!chart || !recent, unavailable:!chart && !recent, tradesUnavailable:!recent };
  }

  async function localHistory(p, interval) {
    const modern = p.version === "v2", currency = p.quoteUsd ? "USD" : p.quote;
    const [feed, chart] = await Promise.all(modern ? [readV2()] : [readTrades(p.id), readChart(p.id, interval)]);
    const { trades, complete, from } = feed ? localWindow(p, feed) : { trades:[], complete:false };
    const volumes = bars(trades, interval);
    let candles = volumes;
    if (chart) {
      const amounts = new Map(volumes.filter(x => x.time >= from).map(x => [x.time,x.volume]));
      candles = chart.candles.map(k => candle(k.time, rawPrice(p, k.open), rawPrice(p, k.high),
        rawPrice(p, k.low), rawPrice(p, k.close), complete ? amounts.get(k.time) : null)).filter(Boolean);
    }
    const tradeEntry=cache.get(modern?v2:tradesUrl(p.id)),chartEntry=cache.get(chartUrl(p.id,interval));
    return { candles, trades, currency, source:modern ? "Solana · finalized swaps" : "Lean AMM v1",
      sampled:(feed?tradeEntry:chartEntry)?.received,
      through:timestamp(modern?feed?.through:feed?.indexedThrough),
      stale:!!(feed&&tradeEntry?.stale||chart&&chartEntry?.stale),
      partial:!complete || from > 0 || (!modern && (!chart || chart.truncated)),
      unavailable:!feed && !chart, tradesUnavailable:!feed };
  }

  async function history(p, interval) {
    try {
      check(INTERVALS.has(interval));
      const result = p.external ? await externalHistory(interval) : await localHistory(p, interval);
      // lightweight-charts requires strictly increasing unique timestamps.
      result.candles = [...new Map(result.candles.map(x => [x.time,x])).values()].sort((a,b) => a.time-b.time);
      // A chart can lag its trade feed. Append only entirely new buckets,
      // never count the same trade on top of an existing aggregate.
      const last=result.candles.at(-1)?.time||0;
      const tail=bars(result.trades,interval).filter(b=>b&&b.time>last);
      if(tail.length){result.candles.push(...tail);result.partial=true;}
      result.trades = result.trades.sort((a,b) => b.time-a.time).slice(0,100);
      return result;
    } catch {
      return { candles:[], trades:[], currency:p.quoteUsd || p.external ? "USD" : p.quote,
        source:"", partial:true, unavailable:true, tradesUnavailable:true };
    }
  }
  return { pair, pairs, discover, history, externalSpot, v2History:readV2 };
}
