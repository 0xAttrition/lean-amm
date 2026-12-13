// Server-only, read-only wallet inventory. Discovery scans are hints. Re-read
// each position, holder and NFT mint with its pool, vaults, mints and clock.
import { PublicKey } from "@solana/web3.js";
import { TOKEN, TOKEN_2022 } from "./amm.js";
import { U64, readPosition, positionState } from "./v2.js";
import { POSITION_SIZE, POSITION_MAGIC, V2_PROGRAM, v2AccountScan } from "./v2deployment.js";

const key = p => p.toBase58();
const fromBytes = b => new PublicKey(b);
const finalized = { commitment: "finalized" };
const programs = [key(TOKEN), key(TOKEN_2022)];
const validSlot = (r, floor) => Number.isSafeInteger(r?.context?.slot) && r.context.slot >= floor;
const byMint = (a, b) => a.mint < b.mint ? -1 : a.mint > b.mint ? 1 : 0;
const check = ok => { if (!ok) throw Error("Invalid portfolio data"); };
const owns = (account, program) => account && !account.executable && key(account.owner) === program;

async function balances(owner, floor, issues, rpc, pk) {
  const [native, ...responses] = await Promise.allSettled([
    rpc("getBalance", [owner, finalized]),
    ...programs.map(programId => rpc("getTokenAccountsByOwner", [owner, { programId }, { encoding:"jsonParsed", ...finalized }])),
  ]);
  const slots = { native:null, spl:null, token2022:null };
  let nativeLamports = null;
  const sol = native.value;
  if (validSlot(sol, floor) && Number.isSafeInteger(sol.value) && sol.value >= 0) {
    nativeLamports = String(sol.value);
    slots.native = sol.context.slot;
  } else issues.add("Native SOL balance unavailable or stale.");

  const byAddress = new Set(), totals = new Map(), invalid = new Set();
  for (const [i, response] of responses.entries()) {
    const result = response.value;
    if (!validSlot(result, floor) || !Array.isArray(result.value)) {
      issues.add(i ? "Token-2022 balances unavailable or stale." : "Classic SPL balances and position discovery unavailable or stale.");
      continue;
    }
    slots[i ? "token2022" : "spl"] = result.context.slot;
    const program = programs[i];
    for (const row of result.value) {
      try {
        const account = row.account, address = key(pk(row.pubkey));
        const parsed = account.data.parsed, info = parsed.info, raw = info.tokenAmount;
        check(account.owner === program && account.executable === false && parsed.type === "account" &&
          info.owner === owner && ["initialized","frozen"].includes(info.state) && !byAddress.has(address));
        const mint = key(pk(info.mint));
        check(typeof raw.amount === "string" && /^(0|[1-9][0-9]{0,19})$/.test(raw.amount) &&
          Number.isInteger(raw.decimals) && raw.decimals >= 0 && raw.decimals <= 255);
        const amount = BigInt(raw.amount);
        check(amount <= U64);
        byAddress.add(address);
        if (!amount) continue;
        const entry = totals.get(mint) ?? { mint, program, address, decimals:raw.decimals, amount:0n, frozen:0n };
        if (entry.program !== program || entry.decimals !== raw.decimals || entry.amount + amount > U64) {
          invalid.add(mint);
          issues.add("Inconsistent token totals omitted.");
          continue;
        }
        entry.amount += amount;
        if (info.state === "frozen") entry.frozen += amount;
        totals.set(mint, entry);
      } catch { issues.add("Duplicate or malformed token accounts skipped. Totals may be partial."); }
    }
  }
  for (const mint of invalid) totals.delete(mint);
  const tokens = [...totals.values()].sort(byMint);
  const candidates = new Map(tokens.filter(t => t.program === programs[0] && !t.decimals && t.amount === 1n && !t.frozen)
    .map(t => [t.mint, t.address]));
  return { nativeLamports, slots, tokens, candidates };
}

async function discover(candidates, issues, rpc, pk, decode) {
  const filters = [{dataSize:POSITION_SIZE}, {memcmp:{offset:0,bytes:POSITION_MAGIC}}];
  if (candidates.size === 1) filters.push({memcmp:{offset:40, bytes:candidates.keys().next().value}});
  const params = [V2_PROGRAM, { encoding:"base64", commitment:"confirmed", filters }];
  check(v2AccountScan(params));
  const rows = await rpc("getProgramAccounts", params);
  check(Array.isArray(rows));
  const found = [], mints = new Set(), positions = new Set();
  for (const row of rows) {
    try {
      const position = key(pk(row.pubkey)), account = decode(row.account);
      check(owns(account, V2_PROGRAM));
      const parsed = readPosition(account.data, fromBytes);
      const mint = key(parsed.nft), pool = key(parsed.pool);
      if (!candidates.has(mint)) continue;
      check(!parsed.nft.equals(PublicKey.default) && !parsed.pool.equals(PublicKey.default));
      if (mints.has(mint) || positions.has(position)) {
        issues.add("Duplicate position records skipped.");
        continue;
      }
      mints.add(mint);
      positions.add(position);
      found.push({ position, mint, pool, nftAccount:candidates.get(mint) });
    } catch { issues.add("Some v2 position records could not be checked."); }
  }
  return found.sort(byMint);
}

function inspect(row, owner, pool, slot, [record, holder, mint], issues) {
  check(pool && owns(record, V2_PROGRAM) && owns(holder, programs[0]) && owns(mint, programs[0]));
  const pos = readPosition(record.data, fromBytes), h = holder.data, m = mint.data;
  check(key(pos.pool) === row.pool && key(pos.nft) === row.mint && pos.permanent <= pool.permanent);
  check(h.length === 165 && h[108] === 1 && h.readBigUInt64LE(64) === 1n &&
    h.subarray(0,32).equals(pos.nft.toBuffer()) && h.subarray(32,64).equals(owner.toBuffer()));
  check(m.length === 82 && m[44] === 0 && m[45] === 1 && !m.readUInt32LE(0) &&
    !m.readUInt32LE(46) && m.readBigUInt64LE(36) === 1n);
  const state = positionState(pool, pos);
  const blocked = !!(pool.blocked || pool.impaired || pool.positionBlocked || pool.hooks ||
    state.claimA > pool.a.owed || state.claimB > pool.b.owed);
  if (blocked) issues.add("Some position fee estimates are unavailable due to pool controls or accounting limits.");
  return { ...row, slot, mintA:key(pool.mintA), mintB:key(pool.mintB), available:String(state.available),
    permanent:String(state.permanent), vesting:String(state.locked),
    feeA:blocked ? null : String(state.claimA), feeB:blocked ? null : String(state.claimB) };
}

// One clock + five accounts per pool + three per position. Pack batches in
// pool order to cap RPC calls. A cached discovery scan never supplies balances.
function batches(rows) {
  const groups = [];
  let current;
  for (const row of rows.sort((a, b) => a.pool < b.pool ? -1 : a.pool > b.pool ? 1 : 0)) {
    if (!current || current.size + (current.pools.has(row.pool) ? 3 : 8) > 96) {
      groups.push(current = { pools:new Set(), items:[], size:1 });
    }
    current.size += current.pools.has(row.pool) ? 3 : 8;
    current.pools.add(row.pool);
    current.items.push(row);
  }
  return groups;
}

export function portfolioTool({ rpc, pk, keyArg, tool, snapshot, verified, decode }) {
  return tool("get_wallet_portfolio",
    "Read finalized native SOL, classic SPL and Token-2022 balances and confirmed v2 positions for a public address. Raw units. Check issues and truncated before using totals. No signing.",
    { owner:keyArg("Public Solana wallet address on mainnet."),
      limit:{ type:"integer", minimum:1, maximum:100, default:30, description:"Maximum tokens and positions each. Up to 19 distinct pools." } },
    async ({owner, limit=30}) => {
      const wallet = pk(owner), pin = await verified(), issues = new Set();
      const { nativeLamports, slots, tokens, candidates } = await balances(owner, pin.verified_slot, issues, rpc, pk);
      const positions = [];
      let truncated = tokens.length > limit;
      if (candidates.size) {
        try {
          const found = await discover(candidates, issues, rpc, pk, decode);
          const selected = [], pools = new Set();
          for (const row of found) {
            if (selected.length >= limit || (pools.size >= 19 && !pools.has(row.pool))) {
              truncated = true;
              continue;
            }
            pools.add(row.pool);
            selected.push(row);
          }
          let headers;
          for (const group of batches(selected)) {
            try {
              const extra = group.items.flatMap(r => [pk(r.position), pk(r.nftAccount), pk(r.mint)]);
              const snap = await snapshot({quote_slot:slots.spl}, {
                pin, listing:true, extra,
                async scanPools(method, params) {
                  headers ??= await rpc(method, params);
                  return headers.filter(r => group.pools.has(r?.pubkey));
                },
                select:matches => matches.filter(r => group.pools.has(key(r.pubkey))),
              });
              const verifiedPools = new Map(snap.pools.map(p => [key(p.address),p]));
              for (const [i, row] of group.items.entries()) {
                try {
                  positions.push(inspect(row, wallet, verifiedPools.get(row.pool), snap.slot,
                    snap.extras.slice(3*i,3*i+3), issues));
                } catch { issues.add("Some positions or NFT ownership changed or could not be verified."); }
              }
            } catch { issues.add("Some confirmed position snapshots were unavailable or stale."); }
          }
        } catch { issues.add("Position discovery unavailable."); }
      }
      return { ...pin, owner, nativeLamports, slots, truncated, issues:[...issues],
        tokens:tokens.slice(0,limit).map(({ mint, amount, decimals, frozen }) =>
          ({ mint, amount:String(amount), decimals, frozen:String(frozen) })),
        positions:positions.sort(byMint),
        scope:"Balances use separate finalized reads. Frozen amounts are included. Position NFTs also appear as tokens. Each position uses a confirmed slot. Available and vesting are liquidity units. Fees are gross estimates before transfer fees. Holdings can change between reads." };
    }, ["owner"]);
}
