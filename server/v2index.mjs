// Read-only, mainnet-only v2 index. Independent of the v1 in-memory market.
// Starting the v1 backend with the rollout disabled performs no v2 work.
import { V2_ENABLED, V2_PROGRAM, V2_BUILD_SHA256 } from "./v2deployment.mjs";
import { deployment, loadState, isAddress, textAmounts, check } from "./v2state.mjs";
import { loadHistory, volume, candles } from "./v2history.mjs";

// Web trading and publishing historical snapshots are independent decisions.
export const V2_HISTORY_ENABLED = true;
const MAX_AGE = 180000;
const methods = new Set(["getGenesisHash","getProgramAccounts","getMultipleAccounts",
  "getSignaturesForAddress","getTransaction","getBlockTime"]);
const answer = (status,value) => ({ status, body:textAmounts(value) });
const bad = () => answer(400,{ error:"Invalid v2 index parameters" });
const unavailable = () => answer(503,{ error:"Finalized v2 data unavailable" });
const missing = () => answer(404,{ error:"Not found" });
class InvalidQuery extends Error {}
const requireParam = ok => { if (!ok) throw new InvalidQuery(); };

function params(url, allowed) {
  const q = url.searchParams;
  for (const name of q.keys()) requireParam(allowed.includes(name) && q.getAll(name).length === 1);
  return {
    key(name, required = false) {
      const k = q.get(name);
      requireParam((!required && k === null) || isAddress(k));
      return k;
    },
    integer(name, min, max, fallback) {
      if (!q.has(name) && fallback !== undefined) return fallback;
      const s = q.get(name), n = Number(s);
      requireParam(/^(0|[1-9][0-9]{0,15})$/.test(s) && Number.isSafeInteger(n) && n >= min && n <= max);
      return n;
    },
  };
}

function page(rows, q, field) {
  const cursor = q.key("after"), limit = q.integer("limit",1,100,50);
  const rest = cursor ? rows.filter(p => p.address > cursor) : rows;
  const shown = rest.slice(0,limit);
  return { [field]:shown, count:shown.length, total:rows.length, nextAfter:rest.length > limit ? shown.at(-1).address : null };
}

const byAddress = (a,b) => a.address < b.address ? -1 : a.address > b.address ? 1 : 0;

export function createV2Index({ upstream, prices, now = Date.now, enabled = V2_HISTORY_ENABLED }) {
  if (!enabled || !V2_ENABLED) return null;
  let latest = null, history = null, refreshing = null;
  async function rpc(method, args) {
    check(methods.has(method));
    const limit = method === "getProgramAccounts" ? 8 << 20 : 1 << 20;
    const r = await upstream(method,args,1,limit);
    check(r.status === 200);
    const j = JSON.parse(r.body.toString());
    check(j?.jsonrpc === "2.0" && j.id === 1 && !j.error && j.result !== undefined);
    return j.result;
  }
  async function update() {
    try {
      const updated = now();
      const pin = await deployment(rpc);
      const state = await loadState(rpc,prices,pin);
      const prior = pin.deployedSlot === latest?.pin.deployedSlot ? history?.cache : null;
      const next = { ...state, updated, pin, list:[...state.pools.values()].sort(byAddress) };
      next.positions.sort(byAddress);
      let trades = null;
      try {
        trades = { ...await loadHistory(rpc,state,pin,prior ?? new Map()), updated };
      } catch { /* Snapshot remains usable. */ }
      latest = next;
      history = trades; // A history provider outage need not hide current reserves.
    } catch {
      // Never serve a prior deployment after a pin mismatch or expose provider errors.
      latest = history = null;
    }
  }
  function refresh() {
    if (!refreshing) refreshing = update().finally(() => { refreshing = null; });
    return refreshing;
  }
  function route(url) {
    const endpoint = url.pathname;
    if (!["/v2/activity","/v2/pools","/v2/positions","/v2/trades","/v2/chart","/v2/volume"].includes(endpoint)) return missing();
    if (!latest || now()-latest.updated > MAX_AGE) return unavailable();
    const base = { version:2, program:V2_PROGRAM, sha256:V2_BUILD_SHA256, updated:latest.updated,
      verifiedSlot:latest.pin.slot, deployedSlot:latest.pin.deployedSlot,
      programFrozen:latest.pin.programFrozen, upgradeAuthority:latest.pin.upgradeAuthority };
    if (endpoint === "/v2/pools") {
      const q = params(url,["pool","mint","limit","after"]);
      const pool = q.key("pool"), mint = q.key("mint");
      const rows = latest.list.filter(p => (!pool || pool === p.address) && (!mint || mint === p.a.mint || mint === p.b.mint));
      return answer(200,{ ...base, poolScanSlot:latest.poolScanSlot, ...page(rows,q,"pools") });
    }
    if (endpoint === "/v2/positions") {
      const q = params(url,["pool","nft","limit","after"]);
      const pool = q.key("pool"), nft = q.key("nft");
      const rows = latest.positions.filter(p => (!pool || pool === p.pool) && (!nft || nft === p.nft));
      return answer(200,{ ...base, positionScanSlot:latest.positionScanSlot, ...page(rows,q,"positions") });
    }
    if (!history || now()-history.updated > MAX_AGE) return unavailable();
    const coverage = history.coverage;
    const indexed = { ...base, coverage };
    if (endpoint === "/v2/activity") {
      params(url,[]);
      if (!coverage.indexedFrom) return unavailable();
      const list = history.trades.slice(-1024);
      const clipped = list.length < history.trades.length;
      const from = Math.max(history.genesis ? 0 : coverage.indexedFrom,
        clipped ? list[0].t+1 : 0, ...history.gaps.map(t=>t+1));
      return answer(200,{ ...indexed, through:coverage.indexedThrough, from,
        gaps:coverage.unresolved, opened:history.opened,
        trades:list.reverse().map(x=>({ pool:x.pool, user:x.user, sig:x.sig, t:x.t, side:x.side, in:x.in,
          out:x.out, mi:x.mintIn, mo:x.mintOut, vi:x.vi, vo:x.vo, auth:x.auth, decIn:x.decIn, decOut:x.decOut })) });
    }
    if (endpoint === "/v2/volume") {
      const q = params(url,["start","end"]);
      const start = q.integer("start",1,Number.MAX_SAFE_INTEGER);
      const end = q.integer("end",start+1,Number.MAX_SAFE_INTEGER);
      const totals = volume(history,start,end);
      return totals ? answer(200,{ ...indexed, ...totals }) :
        answer(503,{ error:"Incomplete v2 volume for this interval", coverage });
    }
    const chart = endpoint === "/v2/chart";
    const q = params(url,chart ? ["pool","interval","since"] : ["pool","limit"]);
    const pool = q.key("pool",true);
    if (!latest.pools.has(pool)) return missing();
    const rows = history.trades.filter(t => t.pool === pool);
    if (!chart) {
      const limit = q.integer("limit",1,200,50);
      return answer(200,{ ...indexed, pool, trades:rows.slice(-limit).reverse() });
    }
    const interval = q.integer("interval",60,86400,300);
    const since = q.integer("since",0,Number.MAX_SAFE_INTEGER,0);
    if (history.gaps.some(t => t >= since) || (since && (!coverage.indexedFrom || since < coverage.indexedFrom)))
      return answer(503,{ error:"Incomplete v2 chart for this interval", coverage });
    return answer(200,{ ...indexed, pool, interval, candles:candles(rows.filter(t => t.t >= since),interval) });
  }
  function get(url) {
    try { return route(url); }
    catch (e) { return e instanceof InvalidQuery ? bad() : unavailable(); }
  }
  return { refresh, get };
}
