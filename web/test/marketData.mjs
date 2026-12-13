// Offline tests. All timestamps, trades and mints are local fixtures.
import assert from "node:assert/strict";
import { PublicKey } from "@solana/web3.js";
import { createMarketData, METEORA_POOL } from "../src/marketData.js";
import { WSOL, TOKEN } from "../src/amm.js";
import { remember, LEAN } from "../src/tokens.js";

const key = n => new PublicKey(Buffer.alloc(32, n));
const SOL = WSOL.toBase58(), base = key(1).toBase58();
const time = Math.floor(Date.now() / 1000);
const at = time - time%300 - 300;
const old = { address:key(2), mintA:WSOL, mintB:key(1), decA:9, decB:6,
  resA:2_000_000_000n, resB:100_000_000n, virtA:0n, virtB:0n };
const modern = { version:2, address:key(3), mintA:key(1), mintB:WSOL, decA:6, decB:9,
  resA:100_000_000n, resB:1_000_000_000n, virtA:0n, virtB:1_000_000_000n,
  auth:key(4), vaultA:key(5), vaultB:key(6), infoA:{ supply:1000_000_000n },
  byTime:true, dynamic:false, lastUpdate:BigInt(time-120000), activation:BigInt(time-100000) };
const row = { t:at+10, side:"sell", user:String(key(11)), sig:"1".repeat(88),
  in:"1000000000", out:"50000000", price:0.05 };
const swap = { ...row, side:"buy", mi:SOL, mo:base, decIn:9, decOut:6,
  pool:String(modern.address), auth:String(modern.auth), vi:String(modern.vaultB), vo:String(modern.vaultA) };
const activity = { from:0, through:time, opened:[], trades:[
  { ...swap, t:at+12, out:"25000000" }, swap, { ...swap, t:at-86400, out:"100000000" },
] };
const oldFeed = { pool:String(old.address), indexedThrough:time,
  trades:[row, { ...row, t:at-86400, price:0.1 }] };
const chart = { pool:String(old.address), interval:300, candles:[
  { time:at, open:.1, high:.2, low:.025, close:.05 },
  { time:at-86400, open:.1, high:.1, low:.1, close:.1 },
] };
const gecko = { data:{ attributes:{ address:METEORA_POOL, base_token_price_usd:4, quote_token_price_usd:50,
  base_token_price_quote_token:.08, market_cap_usd:100, price_change_percentage:{ h24:"-2.7" },
  volume_usd:{ h24:"510" }, transactions:{ h24:{ buys:10, sells:2 } } },
  relationships:{ base_token:{ data:{ id:"solana_"+LEAN } }, quote_token:{ data:{ id:"solana_"+SOL } } } } };
const ohlcv = { meta:{ base:{ address:LEAN }, quote:{ address:SOL } },
  data:{ attributes:{ ohlcv_list:[[at,3,5,2,4,90],[at-300,4,7,3,3,50],[at,3,5,2,4,90]] } } };
const external = { data:[{ attributes:{ from_token_address:SOL, to_token_address:LEAN, to_token_amount:"2",
  volume_in_usd:"8", block_timestamp:new Date((at+10)*1000).toISOString() } }] };
const damm = { address:METEORA_POOL, token_x:{ address:LEAN, total_supply:60 }, token_y:{ address:SOL, price:50 },
  current_price:.08, tvl:250, created_at:(time-123)*1000 };
remember({ mint:SOL, usd:50, verified:true });
remember({ mint:base, usd:999, verified:false });
const counts = new Map();
const reader = {
  async getMultipleAccountsInfo(mints) {
    counts.set("mint", (counts.get("mint") ?? 0)+1);
    assert.equal(mints.length, 2);
    return mints.map(m => {
      const data = Buffer.alloc(82);
      data[44] = 6; data[45] = 1;
      data.writeBigUInt64LE((String(m) === base ? 1000n : 60n)*1_000_000n,36);
      return { data, owner:TOKEN };
    });
  },
};
function fixture(overrides = {}) {
  return createMarketData({ api:"https://example.invalid", connection:() => reader, fetcher:async url => {
    counts.set(url, (counts.get(url) ?? 0)+1);
    const tag = url.includes("feed=v2") ? "activity" : url.includes("feed=ages") ? "ages" :
      url.includes("ohlcv?timeframe") ? "alternate" : url.includes("meteora.ag") ? "damm" :
      url.includes("/ohlcv/") ? "ohlcv" :
      url.includes("geckoterminal") ? (url.endsWith("/trades") ? "external" : "gecko") :
      url.includes("/chart?") ? "chart" : "oldFeed";
    const payload = { activity, ages:{ opened:[{ pool:oldFeed.pool, time:at-90000 }] }, damm,
      ohlcv, external, gecko, chart, oldFeed, ...overrides }[tag];
    return payload ? Response.json(payload) : new Response("", { status:503 });
  } });
}

const service = fixture();
const before = service.pairs([old]);
assert.equal(before[0].cap, null);
assert.equal(before[0].base, base);
assert.equal(before[1].id, METEORA_POOL);
assert.equal(before[1].price, null);
const [[v1,v2,lean]] = await Promise.all([service.discover([old,modern]), service.discover([old,modern])]);
assert.ok([...counts.values()].every(n => n === 1), "coalesce simultaneous refreshes");
assert.equal(v1.baseIsA, false);
assert.equal(v1.price, 1);
assert.equal(v1.cap, 1000);
assert.equal(v1.capKind, "supply");
assert.equal(v1.liquidity, 100);
assert.equal(v1.createdAt, at-90000);
assert.equal(v1.trades, 1);
assert.equal(v1.volume, 50);
assert.equal(v1.change, 100);
const history = await service.history(v1,300);
assert.equal(history.currency,"USD");
assert.equal(history.trades[0].side,"buy");
assert.equal(history.trades[0].amount,50);
assert.equal(history.trades[0].price,1);
assert.deepEqual(history.candles.at(-1),{ time:at, open:.5, high:2, low:.25, close:1, volume:50 });
assert.equal(history.partial,false);
const reverse = service.pair(old, SOL);
assert.equal(reverse.baseIsA, true);
assert.equal(reverse.price,null);
assert.equal(reverse.volume,null);
const reversed = await service.history(reverse,300);
assert.equal(reversed.currency,base);
assert.equal(reversed.trades[0].side,"sell");
assert.equal(reversed.trades[0].price,50);
assert.equal(reversed.candles.at(-1).close,50);
assert.equal(v2.price,1);
assert.equal(v2.cap,1000);
assert.equal(v2.createdAt, time-120000, "creation time, independent of scheduled activation");
assert.equal(service.pair({ ...modern,dynamic:true }).createdAt,null);
assert.equal(service.pair({ ...modern,impaired:true }).liquidity,null);
assert.equal(service.pair({ ...modern,impaired:true }).price,null);
assert.equal(v2.liquidity,50, "virtual balances excluded");
assert.equal(v2.volume,100);
assert.equal(v2.change,300);
const v2h = await service.history(v2,300);
assert.deepEqual(v2h.candles.at(-1),{ time:at, open:1, high:2, low:1, close:2, volume:100 });
assert.equal(v2h.candles.length,2,"no invented history between trades");
assert.equal(lean.price,4);
assert.equal(lean.cap,100);
assert.equal(lean.capKind,"market");
assert.equal(lean.trades,12);
assert.equal(lean.volume,510);
assert.equal(lean.supply,60);
assert.equal(lean.createdAt,time-123);
assert.equal(lean.change,-2.7);
for (const sec of [60,300,900,3600,14400,86400]) {
  const h = await service.history(lean,sec);
  assert.deepEqual(h.candles.map(t => t.time), [at-300,at]);
  assert.equal(h.trades[0].price,4);
}
assert.ok([...counts.keys()].some(url => url.includes("ohlcv/hour?aggregate=4")));
assert.ok([...counts.keys()].some(url => url.includes("ohlcv/day?aggregate=1")));
assert.equal((await service.history(lean,99)).unavailable,true);

const limited = fixture({ activity:{ ...activity,from:at+5, trades:[swap] },
  oldFeed:{ ...oldFeed,trades:Array(200).fill(row) }, chart:null, gecko:null, ohlcv:null });
const [busy, partial, fallback] = await limited.discover([old,modern]);
assert.equal(busy.volumeLowerBound,true);
assert.equal(busy.volume,10000);
assert.equal(busy.change,null);
assert.equal(partial.volumeLowerBound,true);
assert.equal(partial.trades,null);
assert.equal(partial.change,null);
assert.equal((await limited.history(partial,300)).partial,true);
assert.equal(fallback.capKind,"supply");
assert.equal(fallback.price,4);
assert.equal((await limited.history(fallback,300)).partial,true);
const boundary = fixture({activity:{...activity,trades:[
  {...swap,t:time}, {...swap,t:time-86400}, {...swap,t:time-86401},
]}});
const [,endpoints] = await boundary.discover([old,modern]);
assert.equal(endpoints.trades,1);
assert.equal(endpoints.volume,50);
const bad = fixture({ activity:{ ...activity, trades:[{ ...swap, vi:String(key(20)) }] },
  oldFeed:null, chart:null, ohlcv:null, external:null });
const [,mismatch] = await bad.discover([old,modern]);
assert.equal(mismatch.volume,null);
assert.equal((await bad.history(mismatch,300)).trades.length,0);
assert.equal((await bad.history(mismatch,300)).partial,true);
assert.ok((await bad.history(v1,300)).unavailable);
assert.ok((await bad.history(lean,300)).unavailable);
const t = Math.floor(at / 900)*900;
const alt = fixture({ ohlcv:null, external:null, alternate:{ timeframe:"5m", data:[
  { timestamp:t, open:1, high:5, low:1, close:4, volume:1 },
  { timestamp:t+300, open:4, high:8, low:3, close:6, volume:1 },
  { timestamp:t+900, open:6, high:6, low:6, close:6, volume:0 },
] } });
const direct = await alt.history(lean,900);
assert.equal(direct.tradesUnavailable,true);
assert.deepEqual(direct.candles,[{ time:t, open:50, high:400, low:50, close:300, volume:null }]);
console.log("Market data checks passed");
