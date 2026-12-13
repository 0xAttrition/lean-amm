// V2 does not emit the historical fee split. A swap's TransferChecked CPIs
// establish gross transfers. Token-2022 needs additional evidence of settlement.
import { V2_PROGRAM } from "./v2deployment.mjs";
import { TOKEN, TOKEN_2022, check, positive, isAddress, decode } from "./v2state.mjs";

const WINDOW = 256, MAX_NEW = 64;
const amount = value => {
  check(typeof value === "string" && /^(0|[1-9][0-9]{0,19})$/.test(value));
  const result = BigInt(value);
  check(result < (1n << 64n));
  return result;
};

function delta(meta, index, side) {
  function balance(list) {
    const rows = list.filter(x => x.accountIndex === index);
    const x = rows[0];
    check(rows.length === 1 && x.mint === side.mint && x.programId === side.tokenProgram &&
      x.uiTokenAmount.decimals === side.decimals);
    return amount(x.uiTokenAmount.amount);
  }
  return balance(meta.postTokenBalances) - balance(meta.preTokenBalances);
}

// Each v2 TransferChecked has exactly the source, mint, destination and
// authority here. Hook invocations and other extra accounts are outside
// this decoder. Never infer a previous epoch's fee from the current mint.
function transfer(tx, all, root, ix, side, src, dst, auth) {
  check(ix?.program === side.tokenProgram && ix.keys.length === 4 &&
    ix.keys[0] === src && ix.keys[1] === side.mint && ix.keys[2] === dst && ix.keys[3] === auth);
  const data = decode(ix.data);
  check(data.length === 10 && data[0] === 12 && data[9] === side.decimals);
  const sent = data.readBigUInt64LE(1);
  check(sent > 0n);
  if (side.tokenProgram === TOKEN) return { sent, received:sent };
  // Aggregate balance deltas are attributable to this instruction only
  // when no other instruction can have moved either account's tokens.
  check(side.tokenProgram === TOKEN_2022 && !all.some(x =>
    x !== root && x !== ix && (x.keys.includes(src) || x.keys.includes(dst))));
  const received = delta(tx.meta,ix.accounts[2],side);
  check(delta(tx.meta,ix.accounts[0],side) === -sent && received > 0n && received <= sent);
  return { sent, received };
}

function swap(tx, all, i, data, pools, sig) {
  const root = all[i], keys = root.keys;
  const [user,pool,auth,mi,mo,vi,vo,ui,uo,pi,po] = keys;
  const p = pools.get(pool);
  check(p && data.length === 20 && data[1] <= 1 && !data[18] && !data[19] &&
    keys.length === 11 && new Set(keys.slice(0,9)).size === 9 && auth === p.auth);
  const forward = data[1] === 0;
  const [input,output] = forward ? [p.a,p.b] : [p.b,p.a];
  check(input.mint === mi && input.vault === vi && input.tokenProgram === pi &&
    output.mint === mo && output.vault === vo && output.tokenProgram === po);
  const [first,second,next] = all.slice(i+1,i+4);
  check(root.depth > 0 && first?.depth === root.depth+1 && second?.depth === root.depth+1 &&
    (!next || (next.depth > 0 && next.depth <= root.depth)));
  const paid = transfer(tx,all,root,first,input,ui,vi,user);
  const got = transfer(tx,all,root,second,output,vo,uo,auth);
  check(paid.sent === data.readBigUInt64LE(2) && got.received >= data.readBigUInt64LE(10));
  // Executed B per A in whole-token units, including any transfer costs
  // borne by the trader. Never reconstruct a reserve ratio from vault deltas.
  const baseA = forward ? paid.sent : got.received, baseB = forward ? got.received : paid.sent;
  const numerator = baseB * 10n**BigInt(p.a.decimals), denominator = baseA * 10n**BigInt(p.b.decimals);
  const price = Number(numerator) / Number(denominator);
  check(Number.isFinite(price) && price > 0);
  return { t:tx.blockTime, slot:tx.slot, sig, instruction:i, user, pool, side:forward ? "sell" : "buy",
    mintIn:mi, mintOut:mo, in:paid.sent, vaultIn:paid.received, vaultOut:got.sent, out:got.received,
    inputTransferFee:paid.sent-paid.received, outputTransferFee:got.sent-got.received,
    price, numerator, denominator, auth, vi, vo, decIn:input.decimals, decOut:output.decimals };
}

export function swaps(tx, pools, sig, opened = []) {
  check(tx?.meta?.err === null && positive(tx.blockTime) && positive(tx.slot) &&
    tx.transaction.signatures[0] === sig && Array.isArray(tx.meta.innerInstructions));
  const m = tx.transaction.message, lookup = tx.meta.loadedAddresses;
  const ids = [...m.accountKeys,...(lookup?.writable ?? []),...(lookup?.readonly ?? [])];
  check(ids.length <= 256 && ids.every(isAddress) && new Set(ids).size === ids.length);
  const all = [];
  const add = (ix,depth) => {
    check(ids[ix.programIdIndex] && Array.isArray(ix.accounts) && ix.accounts.every(k => ids[k]));
    all.push({ program:ids[ix.programIdIndex], keys:ix.accounts.map(k => ids[k]), accounts:ix.accounts, data:ix.data, depth });
  };
  const groups = new Map();
  for (const group of tx.meta.innerInstructions) {
    check(Number.isInteger(group.index) && group.index >= 0 && group.index < m.instructions.length && !groups.has(group.index));
    groups.set(group.index,group.instructions);
  }
  m.instructions.forEach((ix,i) => {
    add(ix,1);
    for (const child of groups.get(i) ?? []) add(child, child.stackHeight);
  });
  const list = [];
  for (let i = 0; i < all.length; i++) {
    if (all[i].program !== V2_PROGRAM) continue;
    const data = decode(all[i].data);
    check(data.length > 0);
    if (data[0] === 0) {
      const keys = all[i].keys;
      check(data.length === 96 && keys.length === 15);
      if (pools.has(keys[1])) opened.push({ pool:keys[1], time:tx.blockTime });
    }
    if (data[0] === 3) list.push(swap(tx,all,i,data,pools,sig));
  }
  return list;
}

// Recent, bounded history. An unresolved transaction is a gap, never an
// invented zero-volume block. Each refresh advances into older cache misses
// at a limited rate. No request to the public index triggers an RPC call.
export async function loadHistory(rpc, state, pin, cache) {
  const until = await rpc("getBlockTime", [pin.slot]);
  const rows = await rpc("getSignaturesForAddress", [V2_PROGRAM,
    { limit:WINDOW, commitment:"finalized", minContextSlot:pin.slot }]);
  check(positive(until) && Array.isArray(rows) && rows.length <= WINDOW);
  const trades = [], gaps = [], opened = [], kept = new Map(), visited = new Set();
  let genesis = false, previous = Infinity, from = null, reads = 0;
  for (const row of rows) {
    const { slot, signature:sig, blockTime:t } = row;
    check(positive(slot) && slot <= previous && decode(sig).length === 64 && !visited.has(sig));
    previous = slot;
    visited.add(sig);
    if (slot > pin.slot) continue;
    if (slot <= pin.deployedSlot) {
      const deployed = await rpc("getBlockTime",[pin.deployedSlot]);
      check(positive(deployed));
      from = deployed+1;
      genesis = true;
      break;
    }
    check(positive(t) && t <= until && row.err !== undefined);
    if (row.err === null) {
      let item = cache.get(sig);
      if (!item) {
        if (reads >= MAX_NEW) break;
        reads++;
        try {
          const tx = await rpc("getTransaction",[sig,{ encoding:"json", maxSupportedTransactionVersion:1, commitment:"finalized" }]);
          check(tx?.slot === slot && tx.blockTime === t);
          const starts = [];
          item = { slot, t, trades:swaps(tx,state.pools,sig,starts), opened:starts };
        } catch { gaps.push(t); }
      }
      if (item) {
        check(item.slot === slot && item.t === t);
        kept.set(sig,item);
        // RPC gives newest signatures first, instructions within a signature oldest first.
        opened.push(...item.opened);
        trades.push(...item.trades.slice().reverse());
      }
    }
    // There may be unseen signatures with this same second.
    from = t+1;
  }
  trades.reverse();
  trades.sort((a,b) => a.t-b.t || a.slot-b.slot);
  return { trades, gaps, opened, genesis, cache:kept, coverage:{
    indexedFrom:from, indexedThrough:until, finalizedSlot:pin.slot,
    unresolved:gaps.length, priceBasis:"executed B per A in whole tokens" } };
}

export function volume(history, start, end) {
  const { indexedFrom,indexedThrough } = history.coverage;
  if (indexedFrom === null || start < indexedFrom || end > indexedThrough ||
      history.gaps.some(t => t >= start && t < end)) return null;
  const volume = {}, vaultIn = {}, vaultOut = {}, received = {}, inputTransferFees = {}, outputTransferFees = {};
  const add = (totals,k,n) => { totals[k] = (totals[k] ?? 0n) + n; };
  let swaps = 0;
  for (const x of history.trades) {
    if (x.t < start || x.t >= end) continue;
    swaps++;
    add(volume,x.mintIn,x.in); add(vaultIn,x.mintIn,x.vaultIn);
    add(vaultOut,x.mintOut,x.vaultOut); add(received,x.mintOut,x.out);
    add(inputTransferFees,x.mintIn,x.inputTransferFee); add(outputTransferFees,x.mintOut,x.outputTransferFee);
  }
  return { start,end,swaps,volume,vaultIn,vaultOut,received,inputTransferFees,outputTransferFees,ammFees:null };
}

export function candles(rows, interval) {
  const out = [];
  for (const {t,price} of rows) {
    const time = Math.floor(t/interval)*interval;
    const last = out.at(-1);
    if (last?.time === time) {
      last.high = Math.max(last.high,price); last.low = Math.min(last.low,price);
      last.close = price; last.trades++;
    } else out.push({ time, open:price, high:price, low:price, close:price, trades:1 });
  }
  return out;
}
