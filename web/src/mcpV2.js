// Opt-in MCP reads. Use the browser's own account checks and pricing arithmetic.
// There is no network, program or deployment override in any tool argument.
import { Buffer } from "node:buffer";
import { createHash } from "node:crypto";
import { PublicKey, SYSVAR_CLOCK_PUBKEY } from "@solana/web3.js";
import { TOKEN, TOKEN_2022, WSOL, ataOf } from "./amm.js";
import { U64, readPool, quoteSwap, protocolRate, previewOpen } from "./v2.js";
import { fetchPool, fetchPools, verifyPool, readLaunchQuote } from "./v2accounts.js";
import { CURVE_PRESETS, launchCurve, targetCurve } from "./v2curve.js";
import { DECIMALS, launchTerms } from "./v2launch.js";
import { V2_ENABLED, V2_PROGRAM, V2_BUILD_SHA256, v2AccountScan } from "./v2deployment.js";
import { readDeployment } from "./v2verify.js";
import { actionTools, actionNames } from "./mcpActions.js";
import { portfolioTool } from "./mcpPortfolio.js";

const address = key => key?.toBase58() ?? null;
const program = new PublicKey(V2_PROGRAM);
const distinct = keys => new Set(keys.map(address)).size === keys.length;
const invalid = "Incomplete or invalid v2 account data. Refresh the pool.";
const version = { cluster: "mainnet-beta", version: "v2", program: V2_PROGRAM };
const hookLimit = "Transfer hooks require wallet-specific simulation. This tool only inspects these pools.";
const classicOnly = "The v2 builder requires two classic SPL mints and existing, unrestricted associated token accounts.";

export const v2About = {
  ...version, expected_sha256: V2_BUILD_SHA256,
  tools: ["list_v2_pools", "get_v2_pool", "quote_v2_swap", "build_v2_swap", "preview_v2_launch", ...actionNames, "get_wallet_portfolio"],
  units: "Token amounts are decimal base-unit strings. Pool rates are parts per billion. Transfer fees and slippage use basis points.",
  scope: "Every v2 operation checks mainnet genesis and finalized program bytes. Hooks are inspection-only. Builders require existing classic SPL accounts. Jupiter prices are indicative and external routes require fresh wallet review on the site. Launch and pool creation are previews.",
  review: "Compare program_sha256, pool, mints and review_sha256. Preserve minimum_out and pass the quote slot as quote_slot. Recheck after any change.",
};

function token(info) {
  const schedule = fee => fee ? { epoch: String(fee.epoch), bps: Number(fee.bps), maximum: String(fee.maximum) } : null;
  return {
    mint: address(info.mint), decimals: info.decimals, token_program: address(info.program),
    mint_authority: address(info.mintAuthority), freeze_authority: address(info.authorities.freeze),
    permanent_delegate: address(info.authorities.permanentDelegate), transfer_hook: address(info.authorities.transferHook),
    pause_authority: address(info.authorities.pause), fee_authority: address(info.feeAuthority),
    flags: info.flags, transfer_fee: schedule(info.fee), upcoming_fee: schedule(info.upcomingFee),
    warnings: info.warnings,
  };
}

function summary(p) {
  const blocked = p.hooks ? hookLimit : p.blocked || (!p.active ? "Swaps have not opened." :
    !p.liquidity ? "The pool has no liquidity." : null);
  return {
    pool: address(p.address), mint_a: address(p.mintA), mint_b: address(p.mintB), decimals_a: p.decA, decimals_b: p.decB,
    reserve_a: String(p.a.reserve), reserve_b: String(p.b.reserve),
    virtual_a: String(p.a.virtual), virtual_b: String(p.b.virtual),
    liquidity: String(p.liquidity), adjustable: p.adjustable, active: p.active, impaired: p.impaired,
    fee_rate_ppb: p.rate == null ? null : String(p.rate), quote_blocked: blocked,
  };
}

function detail(p) {
  const header = summary(p);
  const terms = {
    pool: address(p.address), authority: address(p.auth), vault_a: address(p.vaultA), vault_b: address(p.vaultB),
    token_a: token(p.infoA), token_b: token(p.infoB), adjustable: p.adjustable,
    fee_mode: p.mode, compound_bps: p.compound, schedule: p.schedule, dynamic_fee: p.dynamic,
    dynamic_terms: p.dynamic ? { filter: p.filter, decay: p.decay, reduction: p.dynamicReduction,
      max_volatility: p.maxVolatility, control: String(p.control) } : null,
    activation: { unit: p.byTime ? "unix_seconds" : "slot", value: String(p.activation) },
    initial_rate_ppb: String(p.cliff), periods: String(p.periods), frequency: String(p.frequency), reduction: String(p.reduction),
  };
  // A review fingerprint covers the program, pool identities, token controls and fee settings.
  // Balances and the clock can move between reads. The approved minimum is always checked again.
  const review = createHash("sha256").update(JSON.stringify([V2_PROGRAM, V2_BUILD_SHA256, terms])).digest("hex");
  return {
    ...header, ...terms, review_sha256: review, positions: String(p.positions), permanent_liquidity: String(p.permanent),
    lp_owed_a: String(p.a.owed), lp_owed_b: String(p.b.owed),
    protocol_owed_a: String(p.a.protocol), protocol_owed_b: String(p.b.protocol),
    vault_balance_a: String(p.a.balance), vault_balance_b: String(p.b.balance),
    protocol_rate_ppb: p.rate == null ? null : String(protocolRate(p.rate)),
    warnings: p.hooks ? [hookLimit, ...p.infoA.warnings, ...p.infoB.warnings] : p.warnings,
    builder_eligible: !header.quote_blocked && p.progA.equals(TOKEN) && p.progB.equals(TOKEN),
  };
}

// The v2 connection is deliberately narrow. It implements only the reads needed by
// readDeployment, readLaunchQuote and fetchPool(s), never a general-purpose web3 Connection.
export function v2Tools(rpc, { need, bytes, pk, read, keyArg, unitsArg, tool, sources }) {
  if (!V2_ENABLED) return [];
  function decode(raw) {
    if (raw === null) return null;
    need(typeof raw?.executable === "boolean", invalid);
    return { owner: pk(raw.owner), executable: raw.executable, data: bytes(raw) };
  }

  function snapshotClock(raw, slot) {
    need(raw && !raw.executable && raw.data.length === 40 && raw.data.readBigUInt64LE(0) === BigInt(slot),
      "The confirmed slot and chain clock disagree. Retry the read.");
    return { epoch: String(raw.data.readBigUInt64LE(16)), unix_time: String(raw.data.readBigInt64LE(32)) };
  }

  async function verified() {
    let slot;
    try {
      const proof = await readDeployment({
        getGenesisHash: () => rpc("getGenesisHash", []),
        async getMultipleAccountsInfo(keys, commitment) {
          need(commitment === "finalized" && keys.length === 2 && keys[0].equals(program), invalid);
          const raw = await read(rpc, "getMultipleAccounts", keys.map(address), { commitment });
          slot = raw.slot;
          return raw.value.map(decode);
        },
      });
      need(proof.slot <= BigInt(slot), invalid);
      return { ...version, program_sha256: proof.sha256, program_data: address(proof.programData),
        program_frozen: proof.frozen, upgrade_authority: proof.frozen ? null : address(proof.authority),
        deployment_slot: String(proof.slot), verified_slot: slot };
    } catch {
      need(false, "Could not verify the finalized Lean AMM v2 mainnet build. No pool data returned.");
    }
  }

  async function snapshot(args, { listing = false, wallet = null, select, extra = [], pin:checked, scanPools = rpc } = {}) {
    const { mint, other_mint: other, after, limit = 10 } = args;
    need(!other || (mint && other !== mint), "Use two different mints to filter a pair.");
    const pin = checked || await verified();
    let floor = Math.max(pin.verified_slot, args.quote_slot ?? 0);
    let selected = 0, next = null, skipped = 0, slot = null, clock = null;
    const associated = [], extras = [];
    const connection = {
      async getProgramAccounts(id, scan) {
        const params = [address(id), { ...scan, encoding: "base64" }];
        need(listing && v2AccountScan(params), invalid);
        const rows = await scanPools("getProgramAccounts", params);
        need(Array.isArray(rows), invalid);
        const matches = [], seen = new Set();
        for (const row of rows) {
          try {
            const key = pk(row.pubkey), account = decode(row.account);
            need(account && !account.executable && account.owner.equals(program) && !seen.has(row.pubkey), invalid);
            const p = readPool(account.data, b => new PublicKey(b));
            verifyPool(program, { ...p, program, address: key, mintA: p.a.mint, mintB: p.b.mint, vaultA: p.a.vault, vaultB: p.b.vault });
            seen.add(row.pubkey);
            if (after && row.pubkey <= after) continue;
            if ([mint, other].some(m => m && m !== address(p.a.mint) && m !== address(p.b.mint))) continue;
            matches.push({ pubkey: key, account, mintA:address(p.a.mint), mintB:address(p.b.mint) });
          } catch { skipped++; }
        }
        need(!rows.length || seen.size > 0, invalid);
        matches.sort((x, y) => address(x.pubkey) < address(y.pubkey) ? -1 : 1);
        if (select) {
          const chosen = select(matches);
          need(chosen.length <= 19, invalid);
          selected = chosen.length;
          return chosen;
        }
        selected = Math.min(limit, matches.length);
        if (matches.length > limit) next = address(matches[limit - 1].pubkey);
        return matches.slice(0, selected);
      },
      async getAccountInfo(key, commitment) {
        need(!listing && address(key) === args.pool && commitment === "confirmed", invalid);
        const first = await read(rpc, "getMultipleAccounts", [args.pool], { minContextSlot: floor });
        floor = first.slot;
        const pool = decode(first.value[0]);
        need(pool && !pool.executable && pool.owner.equals(program), "Pool is missing or does not belong to Lean AMM v2.");
        return pool;
      },
      async getMultipleAccountsInfo(keys, config) {
        // The browser can follow an on-chain hook to external program metadata.
        // MCP never resolves that list. inspectPoolHooks marks these pools blocked.
        if (typeof config === "object") throw Error(hookLimit);
        const clockIndex = listing ? 0 : 5;
        need(config === "confirmed" && keys[clockIndex]?.equals(SYSVAR_CLOCK_PUBKEY) &&
          keys.length <= 96 && slot === null, invalid);
        if (wallet) {
          need(!listing && keys.length === 6, invalid);
          associated.push(ataOf(wallet, keys[1], TOKEN), ataOf(wallet, keys[2], TOKEN));
          need(distinct([...keys, wallet, ...associated, program, TOKEN, TOKEN_2022]), invalid);
        }
        const all = [...keys, ...associated, ...extra];
        need(all.length <= 96, invalid);
        const batch = await read(rpc, "getMultipleAccounts", all.map(address), { minContextSlot: floor });
        const result = batch.value.map(decode);
        slot = batch.slot;
        clock = snapshotClock(result[clockIndex], slot);
        if (wallet) for (let i = 0; i < 2; i++) {
          associated[i] = { key: associated[i], account: result[keys.length + i] };
        }
        extras.push(...result.slice(keys.length + associated.length));
        return result.slice(0, keys.length);
      },
      async getMinimumBalanceForRentExemption(size, commitment) {
        need(size === 165 && commitment === "confirmed", invalid);
        return rpc("getMinimumBalanceForRentExemption", [165, { commitment }]);
      },
    };
    if (listing) {
      const pools = await fetchPools(connection, program);
      need(!selected || pools.length > 0, invalid);
      if (select) return { pin, pools, slot, clock, extras, skipped:skipped + selected - pools.length };
      return { ...pin, slot, clock, pools: pools.map(summary), count: pools.length,
        skipped: skipped + selected - pools.length, next_after: next };
    }
    const pool = await fetchPool(connection, program, pk(args.pool));
    return { pool, associated, extras, info: { ...pin, slot, clock, ...detail(pool) } };
  }

  async function previewLaunch(args) {
    const { quote_mint, curve, target_share_bps, steps } = args;
    const manual = args.virtual_a !== undefined, target = args.target_spend !== undefined;
    need(target === (target_share_bps !== undefined) && (curve === "custom" ? manual !== target : !manual && !target),
      "For custom, supply either virtual_a or both target_spend and target_share_bps. Omit all three for presets.");
    const supply = BigInt(args.supply), fdv = BigInt(args.starting_fdv), cliff = BigInt(args.opening_fee_ppb);
    need(supply > 1n, "Supply must contain at least two base units.");
    need(cliff >= 500000n && cliff <= 890000000n, "opening_fee_ppb must be from 500000 to 890000000.");
    const decay = steps !== undefined;
    need(decay === (args.final_fee_ppb !== undefined) && decay === (args.interval_seconds !== undefined),
      "For linear decay, supply final_fee_ppb, steps and interval_seconds together.");
    const end = decay ? BigInt(args.final_fee_ppb) : cliff;
    const periods = BigInt(steps ?? 0), frequency = BigInt(args.interval_seconds ?? 0);
    need(!decay || (end >= 500000n && end < cliff && (cliff - end) % periods === 0n),
      "final_fee_ppb must be at least 500000 and below the opening rate. The difference must divide evenly into steps.");
    need(periods * frequency <= U64, "The decay duration exceeds the clock range.");
    const activation = BigInt(args.activation_unix ?? 0), reduction = decay ? (cliff - end) / periods : 0n;

    const mint = pk(quote_mint), pin = await verified();
    const batch = await read(rpc, "getMultipleAccounts", [quote_mint, address(SYSVAR_CLOCK_PUBKEY)], { minContextSlot: pin.verified_slot });
    const records = batch.value.map(decode), clock = snapshotClock(records[1], batch.slot);
    let info;
    try {
      info = await readLaunchQuote({
        async getMultipleAccountsInfo(keys, commitment) {
          need(commitment === "confirmed" && keys.length === 2 && keys[0].equals(mint) && keys[1].equals(SYSVAR_CLOCK_PUBKEY), invalid);
          return records;
        },
      }, mint);
    } catch {
      need(false, "Could not verify the classic SPL quote mint and chain clock. Check the mint program, decimals and authorities.");
    }
    const base = { supply, fdv, cliff, decimals: DECIMALS, quoteDecimals: info.decimals };
    let c, opening;
    try {
      // Only local, integer-only launch validation errors are shown to the caller.
      c = target ? targetCurve({ ...base, paid: BigInt(args.target_spend), soldBps: target_share_bps })
        : launchCurve({ ...base, preset: curve, virtualA: manual ? BigInt(args.virtual_a) : undefined });
      const terms = launchTerms(c.virtualB, cliff, c.virtualA, supply,
        { activation, schedule: Number(decay), periods, frequency, reduction });
      opening = previewOpen({ infoA: {}, infoB: info, clock: { unixTime: BigInt(clock.unix_time) } }, terms);
    } catch (error) {
      need(false, error.message);
    }
    const receipt = s => ({
      target_share_bps: s.targetBps ?? target_share_bps, sold_bps: s.soldBps,
      amount_in: String(s.paid), pool_fee: String(s.fee), protocol_fee: String(s.protocolFee), lp_fee: String(s.lpFee),
      amount_out: String(s.sold), reserve_a_after: String(s.remaining), reserve_b_after: String(s.net),
      fdv_after_floor: String(s.fdv), price_after: s.price,
    });
    const t = opening.terms;
    return {
      ...pin, slot: batch.slot, clock, preview_only: true, quote_mint, quote_token: token(info), base_decimals: DECIMALS,
      curve, supply: String(supply), starting_fdv: String(fdv), opening_fdv_floor: String(c.actualFdv), opening_price: c.startPrice,
      reserve_a: String(opening.reserveA), reserve_b: String(opening.reserveB), liquidity: String(opening.liquidity),
      virtual_a: String(t.virtualA), virtual_b: String(t.virtualB), adjustable: t.adjustable, fee_mode: t.mode,
      fee_mint: quote_mint, opening_fee_ppb: String(t.cliff), opening_protocol_rate_ppb: String(c.protocolRate),
      activation_unix: String(t.activation), schedule: t.schedule, final_fee_ppb: String(end),
      steps: Number(t.periods), interval_seconds: String(t.frequency), reduction_ppb: String(t.reduction),
      min_amount_in: String(c.minPaid), max_amount_in: String(c.maxPaid),
      samples: c.samples.slice(1).map(receipt), target: c.target ? receipt(c.target) : null,
      warnings: [...info.warnings, ...(c.warning ? [c.warning] : [])],
      scope: "Independent first buys at the opening fee. Prices are rounded quote tokens per whole new token. No mint, pool or instruction is created. Check quote liquidity and token controls independently.",
    };
  }

  function walletBalance({ account }, mint, wallet) {
    need(account?.owner.equals(TOKEN) && !account.executable && account.data.length === 165, classicOnly);
    const d = account.data;
    need(d.subarray(0, 32).equals(mint.toBuffer()) && d.subarray(32, 64).equals(wallet.toBuffer()) &&
      d[108] === 1 && d.readUInt32LE(72) === 0 && d.readUInt32LE(129) === 0 &&
      d.readUInt32LE(109) === (mint.equals(WSOL) ? 1 : 0), classicOnly);
    return d.readBigUInt64LE(64);
  }

  async function swap(args, build) {
    const wallet = build ? pk(args.wallet) : null;
    if (wallet) need(PublicKey.isOnCurve(wallet.toBytes()) && !wallet.equals(PublicKey.default),
      "Expected a wallet signer address.");
    const { pool: p, associated, info } = await snapshot(args, { wallet });
    need(!info.quote_blocked, info.quote_blocked);
    const forward = info.mint_a === args.input_mint;
    need(forward || info.mint_b === args.input_mint, "The input mint is not in this pool.");
    if (build) {
      need(info.builder_eligible, classicOnly);
      need(info.review_sha256 === args.review_sha256, "Pool terms or token controls changed. Review a fresh quote.");
    }
    const amount = BigInt(args.amount_in);
    const q = quoteSwap(p, forward, amount);
    need(q && q.received > 0n, "No positive v2 quote within the current real reserves and token limits.");
    const min = build ? BigInt(args.minimum_out) : q.received * BigInt(10000 - args.slippage_bps) / 10000n;
    need(min > 0n, "This tolerance rounds the minimum output to zero. Use a smaller tolerance.");
    need(min <= q.received, "The current quote is below your approved minimum output.");
    const input = forward ? info.token_a : info.token_b, output = forward ? info.token_b : info.token_a;
    const result = {
      ...info, input_mint: input.mint, output_mint: output.mint, amount_in: args.amount_in,
      input_transfer_fee: String(q.inputFee), vault_input: String(amount - q.inputFee),
      fee_side: q.onInput ? "input" : "output", fee_mint: address(q.feeMint),
      pool_fee: String(q.total), protocol_fee: String(q.protocol), lp_fee_owed: String(q.lp), compounded: String(q.compounded),
      vault_output: String(q.sent), output_transfer_fee: String(q.outputFee),
      amount_out: String(q.received), minimum_out: String(min),
    };
    if (!build) return { ...result, slippage_bps: args.slippage_bps };

    const [a, b] = associated, [src, dst] = forward ? [a, b] : [b, a];
    const [mi, mo, vi, vo] = forward ? [p.mintA, p.mintB, p.vaultA, p.vaultB] : [p.mintB, p.mintA, p.vaultB, p.vaultA];
    need(walletBalance(src, mi, wallet) >= amount, "Insufficient balance in the input token account.");
    need(walletBalance(dst, mo, wallet) + q.received <= U64, "The output would overflow the wallet token account.");
    // Match v2client.swapTx's tag 3 account order. No temporary SOL account,
    // ATA creation, compute-budget instruction, hook extras or signer material.
    const keys = [wallet, p.address, p.auth, mi, mo, vi, vo, src.key, dst.key, TOKEN, TOKEN];
    need(distinct([...keys.slice(0, 10), program, TOKEN_2022]), invalid);
    const data = Buffer.alloc(20);
    data[0] = 3; data[1] = forward ? 0 : 1;
    data.writeBigUInt64LE(amount, 2);
    data.writeBigUInt64LE(min, 10);
    return { ...result, wallet: args.wallet, quote_slot: args.quote_slot,
      instruction: {
        program_id: V2_PROGRAM,
        accounts: keys.map((k, i) => ({ pubkey: address(k), is_signer: i === 0, is_writable: [0, 1, 5, 6, 7, 8].includes(i) })),
        data_base64: data.toString("base64"),
      },
      review: "Unsigned v2 instruction only. Recheck program bytes, wallet, accounts, direction and approved minimum. Simulate independently before wallet approval. No signing, submission or SOL wrapping.",
    };
  }

  const pool = keyArg("Lean AMM v2 pool on mainnet.");
  const exact = { pool, input_mint: keyArg("Mint to spend. WSOL requires wrapped funds."),
    amount_in: unitsArg("Exact positive input in token base units.") };
  return [
    tool("list_v2_pools", "Discover confirmed v2 pools by one mint or an unordered pair. Pages use one clock. Follow next_after as after. Inspect token controls with get_v2_pool.",
      { mint: keyArg("First mint filter."), other_mint: keyArg("Second mint, requires mint."),
        after: keyArg("Pool address from next_after."), limit: { type: "integer", minimum: 1, maximum: 19, default: 10 } },
      args => snapshot(args, { listing: true }), []),
    tool("get_v2_pool", "Inspect v2 real and virtual reserves, LP and protocol obligations, vault balances, token authorities, fees and restrictions at a confirmed slot.",
      { pool }, async args => (await snapshot(args)).info),
    tool("quote_v2_swap", "Quote one v2 pool. amount_out is net of modeled transfer fees. Pool fees use fee_mint and include the protocol cut. Transfer hooks are excluded.",
      { ...exact, slippage_bps: { type: "integer", minimum: 0, maximum: 5000, description: "Whole basis points applied to net output, rounded down." } },
      args => swap(args, false)),
    tool("build_v2_swap", "Construct one unsigned classic SPL v2 instruction from a reviewed quote. Existing associated accounts only. No signing or submission.",
      { ...exact, wallet: keyArg("Public wallet signer address."),
        minimum_out: unitsArg("Approved minimum from quote_v2_swap. Never lower it on retry."),
        quote_slot: { type: "integer", minimum: 0, maximum: Number.MAX_SAFE_INTEGER, description: "Confirmed slot from the reviewed v2 quote." },
        review_sha256: { type: "string", pattern: "^[0-9a-f]{64}$", description: "Copy review_sha256 from that quote." } },
      args => swap(args, true)),
    tool("preview_v2_launch", "Model a one-sided v2 launch. Check the confirmed classic SPL quote mint, initial reserves, independent first buys and fees. No wallet, instruction or transaction.",
      { quote_mint: keyArg("Public classic SPL quote mint address on mainnet."),
        supply: unitsArg("Total new token supply with 6 decimals. Use at least 2 base units."),
        starting_fdv: unitsArg("Opening fully diluted value in quote base units, before fees."),
        opening_fee_ppb: unitsArg("Opening swap rate in parts per billion, 500000 to 890000000."),
        curve: { type: "string", enum: [...CURVE_PRESETS.map(p => p.id), "custom"],
          description: "Custom requires virtual_a or the target_spend and target_share_bps pair. Presets omit these." },
        virtual_a: unitsArg("Custom only. Nonnegative virtual base reserve in new token base units.", true),
        target_spend: unitsArg("Custom only. Gross quote base units for a target first buy, including fees."),
        target_share_bps: { type: "integer", minimum: 1, maximum: 9999, description: "Custom only. Desired share of supply in basis points for target_spend." },
        activation_unix: unitsArg("Unix seconds within 31 days of the confirmed clock. Omit or use 0 for immediate trading.", true),
        final_fee_ppb: unitsArg("Linear decay only. At least 500000 and below the opening rate. Requires steps and interval_seconds."),
        steps: { type: "integer", minimum: 1, maximum: 65535, description: "Linear decay only. Must divide the fee decrease evenly." },
        interval_seconds: unitsArg("Linear decay only. Positive seconds per step.") },
      previewLaunch, ["quote_mint", "supply", "starting_fdv", "opening_fee_ppb", "curve"]),
    ...actionTools({ need, pk, keyArg, unitsArg, tool, sources, snapshot, verified, snapshotClock, walletBalance,
      summary, detail, token, read, rpc, decode }),
    portfolioTool({ rpc, pk, keyArg, tool, snapshot, verified, decode }),
  ];
}
