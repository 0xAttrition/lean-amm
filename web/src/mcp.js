// Read-only Lean AMM tools. V2 is gated separately from the existing v1 interface.
// Quantities on the wire are unsigned decimal strings in token base units.
import { Buffer } from "node:buffer";
import { PublicKey } from "@solana/web3.js";
import * as amm from "./amm.js";
import { poolable } from "./tokens.js";
import { V2_ENABLED } from "./v2deployment.js";
import { v2About, v2Tools } from "./mcpV2.js";

export const PROGRAM = "AMXwyCL9aEBrbEWdMEi1ro89VCwPhNrQPdeRkGCf9n8E";
const program = new PublicKey(PROGRAM);
const network = { cluster: "mainnet-beta", version: "v1", program: PROGRAM };
const MAX = (1n << 64n) - 1n;
const AUTH = Buffer.from("auth");
const ADDRESS = "^[1-9A-HJ-NP-Za-km-z]{32,44}$";
const AMOUNT = "^[1-9][0-9]{0,19}$";
const NONNEGATIVE = "^(0|[1-9][0-9]{0,19})$";
const addressPattern = new RegExp(ADDRESS), amountPattern = new RegExp(AMOUNT);
const READ = { encoding: "base64", commitment: "confirmed" };

class ToolError extends Error {}
function need(ok, reason) { if (!ok) throw new ToolError(reason); }
const record = (x) => x != null && typeof x === "object" && !Array.isArray(x);
const pk = (value) => {
  try {
    if (typeof value === "string" && addressPattern.test(value)) {
      const k = new PublicKey(value);
      if (k.toBase58() === value) return k;
    }
  } catch { /* Invalid length or encoding. */ }
  throw new ToolError("Expected a base58 Solana address.");
};
const address = (k) => k.toBase58();
const distinct = (keys) => new Set(keys.map(address)).size === keys.length;
const owns = (info, owner) => info?.owner === address(owner) && info.executable === false;
const invalid = "Invalid account data. Refresh the pool and try again.";

function bytes(info) {
  const d = info?.data;
  need(Array.isArray(d) && d[1] === "base64" && typeof d[0] === "string", invalid);
  const b = Buffer.from(d[0], "base64");
  need(b.toString("base64") === d[0], invalid);
  return b;
}

function parse(addressKey, account) {
  need(owns(account, program), "Pool is missing or does not belong to Lean AMM v1.");
  const p = amm.parsePool(addressKey, bytes(account));
  need(p && p.fee <= 1000 && distinct([p.address, p.auth, p.mintA, p.mintB, p.vaultA, p.vaultB]), invalid);
  // A pool may use any valid bump. Re-derive the authority with the recorded one.
  let authority;
  try { authority = PublicKey.createProgramAddressSync([AUTH, addressKey.toBuffer(), Buffer.from([p.bump])], program); }
  catch { /* Invalid seed. */ }
  need(authority?.equals(p.auth), "Pool authority does not match its address and bump.");
  return p;
}

function describe(p) {
  return {
    pool: address(p.address), kind: amm.isCurve(p) ? "launch_curve" : "constant_product", fee_bps: p.fee,
    mint_a: address(p.mintA), mint_b: address(p.mintB), decimals_a: p.decA, decimals_b: p.decB,
    reserve_a: String(p.resA), reserve_b: String(p.resB),
    virtual_a: String(p.virtA), virtual_b: String(p.virtB),
  };
}

async function read(rpc, method, keys, options) {
  const answer = await rpc(method, [keys, { ...READ, ...options }]);
  const slot = answer?.context?.slot;
  need(Number.isSafeInteger(slot) && slot >= (options.minContextSlot ?? 0) && Array.isArray(answer.value),
    "Missing or stale chain response. Retry the request.");
  if (Array.isArray(keys)) need(answer.value.length === keys.length, invalid);
  return { slot, value: answer.value };
}

async function listPools(rpc, { mint, other_mint: other, after, limit = 20 }) {
  need(!other || (mint && other !== mint), "Use two different mints to filter a pair.");
  const { slot, value } = await read(rpc, "getProgramAccounts", PROGRAM, {
    withContext: true, filters: [{ dataSize: amm.POOL_SIZE }, { memcmp: { offset: 0, bytes: "DkvLjahoKdr" } }],
  });
  const matches = [], filters = [mint, other].filter(Boolean).map(pk);
  let skipped = 0;
  for (const row of value) {
    try {
      const p = parse(pk(row.pubkey), row.account);
      if (after && row.pubkey <= after) continue;
      if (filters.some((k) => !p.mintA.equals(k) && !p.mintB.equals(k))) continue;
      matches.push(describe(p));
    } catch { skipped++; } // Exclude old records with invalid authorities, just like the UI.
  }
  need(!value.length || skipped !== value.length, "No valid pool records could be decoded.");
  matches.sort((a, b) => a.pool < b.pool ? -1 : a.pool > b.pool ? 1 : 0);
  const pools = matches.slice(0, limit);
  return { ...network, slot, pools, count: pools.length, skipped, next_after: matches.length > limit ? pools.at(-1).pool : null };
}

// poolable() checks v1's mint extension allowlist. Validate the record framing too.
// The single-instruction builder has no provision for a separate memo or a CPI guard.
function checkLayout(data, token, isMint, building = false) {
  if (data.length === (isMint ? 82 : 165)) return;
  need(token.equals(amm.TOKEN_2022) && data.length >= 166 && data[165] === (isMint ? 1 : 2), invalid);
  for (let off = 166; off + 4 <= data.length;) {
    const type = data.readUInt16LE(off), size = data.readUInt16LE(off + 2);
    if (type === 0) break;
    need(off + 4 + size <= data.length, invalid);
    if (building && (type === 8 || type === 11))
      need(size === 1 && data[off + 4] === 0, "The builder does not support token accounts with required memos or CPI guards.");
    off += 4 + size;
  }
}

function mintInfo(info, decimals) {
  need(owns(info, amm.TOKEN) || owns(info, amm.TOKEN_2022), "Missing or unsupported mint.");
  const owner = pk(info.owner), data = bytes(info);
  checkLayout(data, owner, true);
  const mint = poolable({ owner, data });
  need(mint.ok && mint.decimals === decimals, "Mint extensions or decimals are incompatible with this v1 pool.");
  function authority(offset) {
    const flag = data.readUInt32LE(offset);
    need(flag === 0 || flag === 1, invalid);
    return flag === 1 ? address(new PublicKey(data.subarray(offset + 4, offset + 36))) : null;
  }
  return { token_program: info.owner, mint_authority: authority(0), freeze_authority: authority(46) };
}

function balance(info, token, mint, owner, { vault = false, building = true } = {}) {
  const why = vault ? "Expected an initialized pool vault." : "Both wallet token accounts must already exist and be initialized.";
  need(owns(info, token), why);
  const data = bytes(info);
  need(data.length >= 165 && data[108] === 1 && data.subarray(0, 32).equals(mint.toBuffer())
    && data.subarray(32, 64).equals(owner.toBuffer()), why);
  checkLayout(data, token, false, building);
  if (vault) need(data.readUInt32LE(72) === 0 && data.readUInt32LE(129) === 0,
    "Vault has a delegate or close authority.");
  return data.readBigUInt64LE(64);
}

// First learn the account addresses. Then fetch the pool again together with all associated
// accounts at one confirmed slot. Ignore any reserve values from the discovery read.
async function snapshot(rpc, pool, wallet) {
  const key = pk(pool);
  const first = await read(rpc, "getMultipleAccounts", [pool], {});
  const start = parse(key, first.value[0]);
  const keys = [key, start.mintA, start.mintB, start.vaultA, start.vaultB];
  // The mint owners are discovered in the same read. Request both possible ATAs per side.
  if (wallet) for (const mint of [start.mintA, start.mintB])
    for (const token of [amm.TOKEN, amm.TOKEN_2022]) keys.push(amm.ataOf(wallet, mint, token));
  need(distinct(keys), invalid);
  const names = keys.map(address);
  const { slot, value } = await read(rpc, "getMultipleAccounts", names, { minContextSlot: first.slot });
  const [poolAccount, mintA, mintB, vaultA, vaultB] = value;
  const p = parse(key, poolAccount);
  need(p.mintA.equals(start.mintA) && p.mintB.equals(start.mintB) && p.vaultA.equals(start.vaultA)
    && p.vaultB.equals(start.vaultB) && p.auth.equals(start.auth), "Pool changed. Request another quote.");
  const a = mintInfo(mintA, p.decA), b = mintInfo(mintB, p.decB);
  p.progA = pk(a.token_program);
  p.progB = pk(b.token_program);
  const vault = { vault: true, building: !!wallet };
  const heldA = balance(vaultA, p.progA, p.mintA, p.auth, vault);
  const heldB = balance(vaultB, p.progB, p.mintB, p.auth, vault);
  need(heldA >= p.resA && heldB >= p.resB, "A vault holds less than the recorded reserve.");
  const info = { ...network, slot, ...describe(p), authority: address(p.auth), vault_a: address(p.vaultA),
    vault_b: address(p.vaultB), lp_mint: amm.isCurve(p) ? null : address(p.lpMint), shares: String(p.shares),
    token_a: a, token_b: b, vault_balance_a: String(heldA), vault_balance_b: String(heldB) };
  return { p, info, heldA, heldB, get: (k) => value[names.indexOf(address(k))] };
}

async function swap(rpc, args, build) {
  const wallet = build ? pk(args.wallet) : null;
  if (build) need(PublicKey.isOnCurve(wallet.toBytes()) &&
    distinct([wallet, PublicKey.default, program, amm.TOKEN, amm.TOKEN_2022]), "Expected a wallet signer address.");
  const { p, info, heldA, heldB, get } = await snapshot(rpc, args.pool, wallet);
  const input = pk(args.input_mint), amount = BigInt(args.amount_in);
  const forward = input.equals(p.mintA);
  need(forward || input.equals(p.mintB), "The input mint is not in this pool.");
  // The on-chain swapStep checks effective reserves and the full input sum as u64.
  need(p.resA + p.virtA + (forward ? amount : 0n) <= MAX && p.resB + p.virtB + (forward ? 0n : amount) <= MAX
    && (forward ? heldA : heldB) + amount <= MAX, "This amount exceeds the pool's reserve limits.");
  const out = amm.poolSwapOut(p, forward, amount);
  need(out > 0n, "No nonzero output from the real reserves for this amount.");
  const min = build ? BigInt(args.minimum_out) : amm.atLeast(out, args.slippage_bps);
  need(min > 0n, "This tolerance rounds the minimum output to zero. Use a smaller tolerance.");
  need(min <= out, "The current quote is below your minimum output.");
  const fee = amount - (amount * BigInt(10000 - p.fee)) / 10000n;
  const quote = { ...network, slot: info.slot, pool: args.pool, kind: info.kind,
    input_mint: args.input_mint, output_mint: forward ? info.mint_b : info.mint_a,
    input_decimals: forward ? p.decA : p.decB, output_decimals: forward ? p.decB : p.decA,
    amount_in: String(amount), fee_bps: p.fee, fee_amount: String(fee),
    amount_out: String(out), minimum_out: String(min),
    input_token: forward ? info.token_a : info.token_b, output_token: forward ? info.token_b : info.token_a };
  if (!build) return { ...quote, slippage_bps: args.slippage_bps };
  const accs = amm.userAccounts(p, wallet);
  const a = balance(get(accs.a), p.progA, p.mintA, wallet);
  const b = balance(get(accs.b), p.progB, p.mintB, wallet);
  need((forward ? a : b) >= amount, "Insufficient balance in the input token account.");
  need((forward ? b : a) + out <= MAX, "The output would overflow the wallet token account.");
  const ix = amm.swapIx(program, p, wallet, accs, forward, amount, min);
  need(distinct([...ix.keys.slice(0, 9).map((k) => k.pubkey), amm.TOKEN, amm.TOKEN_2022]), invalid);
  return { ...quote, wallet: args.wallet, instruction: { program_id: address(ix.programId),
    accounts: ix.keys.map(({ pubkey, isSigner, isWritable }) =>
      ({ pubkey: address(pubkey), is_signer: isSigner, is_writable: isWritable })),
    data_base64: ix.data.toString("base64") },
    review: "Unsigned v1 instruction only. Check the program, mints, wallet accounts and minimum. Simulate locally and obtain wallet approval. No token account creation or SOL wrapping is included." };
}

const keyArg = (description) => ({ type: "string", pattern: ADDRESS, description });
const unitsArg = (description, allowZero = false) => ({ type: "string", pattern: allowZero ? NONNEGATIVE : AMOUNT, description });
const pool = keyArg("Lean AMM v1 pool address on mainnet.");
const amountArgs = { pool, input_mint: keyArg("Mint to spend. Use the wrapped SOL mint for WSOL."),
  amount_in: unitsArg("Exact positive input in base units, up to u64 max.") };

function tool(name, description, properties, run, required = Object.keys(properties)) {
  return { name, description, inputSchema: { type: "object", properties, required, additionalProperties: false },
    annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: name !== "about" }, run };
}

function validate(schema, args) {
  need(record(args) && Object.keys(args).every((k) => Object.hasOwn(schema.properties, k)), "Only the listed arguments are accepted.");
  for (const k of schema.required) need(Object.hasOwn(args, k), "Missing argument " + k + ".");
  for (const [k, v] of Object.entries(args)) {
    const rule = schema.properties[k];
    if (rule.pattern === ADDRESS) pk(v);
    else if (rule.pattern === AMOUNT || rule.pattern === NONNEGATIVE) {
      const zero = rule.pattern === NONNEGATIVE;
      need(typeof v === "string" && ((zero && v === "0") || amountPattern.test(v)) && BigInt(v) <= MAX,
        k + " must be a " + (zero ? "nonnegative" : "positive") + " u64 decimal string in base units.");
    } else if (rule.enum) {
      need(rule.enum.includes(v), k + " must be one of " + rule.enum.join(", ") + ".");
    } else if (k === "review_sha256") {
      need(typeof v === "string" && /^[0-9a-f]{64}$/.test(v), "Expected the lowercase review_sha256 from the matching quote.");
    } else {
      need(Number.isInteger(v) && v >= rule.minimum && v <= rule.maximum,
        k + " must be an integer from " + rule.minimum + " to " + rule.maximum + ".");
    }
  }
}

export function ammTools(rpc, v2Rpc = rpc, sources = {}) {
  const entries = [
    tool("about", "Program, token units, data sources, scope and wallet review.", {}, () => ({
      ...network, main_mcp: "https://leanclient.app/mcp", site: "https://amm.leanclient.app/", docs: "https://amm.leanclient.app/agents", wrapped_sol_mint: address(amm.WSOL),
      units: "Amounts are decimal strings of token base units. Fees and slippage are in basis points. 100 bps equals 1%.",
      source: "Confirmed account reads through the Lean AMM relay. Each quote reports the slot it used.",
      projects: [
        { name:"lean-amm", url:"https://amm.leanclient.app/mcp", scope:"Pools, market reads, quotes and unsigned instructions." },
        { name:"lean-launch", url:"https://launch.leanclient.app/mcp", scope:"Fair presale discovery, planning and participation." },
        { name:"lean-proofs", url:"https://proofs.leanclient.app/mcp", scope:"Proof statements, bounties and verification." },
      ],
      scope: V2_ENABLED ? "list_pools, get_pool, quote_swap and build_swap are v1 only. Use quote_route for v2 paths and Jupiter price comparison. All AMM instruction builders require funded token accounts, including WSOL."
        : "One v1 pool per swap, including launch curves. No v2, multihop routing, staking or native SOL wrapping. The builder excludes token accounts with required memos or CPI guards.",
      ...(V2_ENABLED ? { v2: v2About } : {}),
      limits: "These reads check accounts against a pinned program address. Program upgrades, mint controls and reserves can change after a read.",
      review: "Select mints by address and inspect mint and freeze authorities. Use the same pool and input for quote and build. Keep the approved minimum output. Verify and simulate the instruction before wallet approval.",
      privacy: "Only a public wallet address is needed for build_swap. Never send credentials. This server neither signs nor submits transactions.",
    })),
    tool("list_pools", "Discover v1 pools by one mint or an unordered pair. Use next_after as after for the next page. Inspect a pool before trading.",
      { mint: keyArg("Filter to pools containing this mint."), other_mint: keyArg("Second mint, requires mint."),
        limit: { type: "integer", minimum: 1, maximum: 50, default: 20 }, after: keyArg("Pool address returned as next_after.") },
      (a) => listPools(rpc, a), []),
    tool("get_pool", "Read a v1 pool, its authority, recorded reserves, virtual reserves, mints and vaults at one slot.",
      { pool }, async (a) => (await snapshot(rpc, a.pool)).info),
    tool("quote_swap", "Quote exact input through one v1 pool at the reported slot. The fee is in input units. The minimum rounds down.",
      { ...amountArgs, slippage_bps: { type: "integer", minimum: 0, maximum: 5000, description: "Whole basis points. Use 0 for the full quoted output." } },
      (a) => swap(rpc, a, false)),
    tool("build_swap", "Return one unsigned v1 swap instruction with ordered accounts and base64 data. Requires existing associated token accounts and funded input, including WSOL. Verify and simulate before wallet approval.",
      { ...amountArgs, wallet: keyArg("Public address of the wallet signer."),
        minimum_out: unitsArg("Positive minimum in output base units approved from the quote. Never loosen it on retry.") },
      (a) => swap(rpc, a, true)),
    ...(V2_ENABLED ? v2Tools(v2Rpc, { need, bytes, pk, read, keyArg, unitsArg, tool, sources }) : []),
  ];
  return {
    list: () => entries.map(({ run, ...schema }) => schema),
    async call(name, args = {}) {
      const entry = entries.find((t) => t.name === name);
      try {
        need(entry, "Unknown tool. Request tools/list.");
        validate(entry.inputSchema, args);
        return { content: [{ type: "text", text: JSON.stringify(await entry.run(args)) }] };
      } catch (error) {
        // Neither provider error bodies nor user-supplied strings belong in agent output.
        return { isError: true, content: [{ type: "text", text: error instanceof ToolError
          ? error.message : "The chain read failed. Refresh the pool and try again." }] };
      }
    },
  };
}

export const protocols = Object.freeze(["2025-11-25", "2025-06-18", "2025-03-26"]);
export async function handleMcp(tools, message) {
  const { method, id, params } = message || {};
  const validId = Number.isSafeInteger(id) || (typeof id === "string" && id.length <= 128 && !id.includes("://"));
  const answer = (result) => ({ jsonrpc: "2.0", id, result });
  const fail = (code, message) => ({ jsonrpc: "2.0", id: validId ? id : null, error: { code, message } });
  if (!record(message) || message.jsonrpc !== "2.0" || typeof method !== "string" || (id !== undefined && !validId))
    return fail(-32600, "Invalid JSON-RPC request");
  if (id === undefined) return null;
  if (params !== undefined && !record(params)) return fail(-32602, "Expected an object for params");
  switch (method) {
    case "initialize":
      return answer({ protocolVersion: protocols.includes(params?.protocolVersion) ? params.protocolVersion : protocols[0],
        capabilities: { tools: {} }, serverInfo: { name: "lean-mcp", title: "Lean MCP", version: "1.1.0" },
        instructions: V2_ENABLED ? "Start with about for project endpoints. Inspect mints, reserves and controls. Compare quotes with quote_route. Use matching build_args from a reviewed quote, simulate locally and request wallet approval. No credentials, signing or submission."
          : "Start with about. Select a v1 pool by its mints. Read get_pool and quote_swap before build_swap. No credentials, signing or submission. Review and simulate locally." });
    case "ping": return answer({});
    case "tools/list": return answer({ tools: tools.list() });
    case "tools/call":
      if (typeof params?.name !== "string") return fail(-32602, "Expected a tool name");
      return answer(await tools.call(params.name, params.arguments));
    default: return fail(-32601, "Method not found");
  }
}
