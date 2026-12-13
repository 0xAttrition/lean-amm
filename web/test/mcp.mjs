// Entirely local Solana account fixtures and a stub for the existing AMM relay.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { PublicKey } from "@solana/web3.js";
import * as amm from "../src/amm.js";
import { PROGRAM, ammTools, handleMcp } from "../src/mcp.js";
import { V2_ENABLED } from "../src/v2deployment.js";
import handler from "../api/mcp.js";

const key = (s) => new PublicKey(createHash("sha256").update(s).digest());
const str = (k) => k.toBase58();
const program = new PublicKey(PROGRAM), max = (1n << 64n) - 1n;
let trader = key("wallet");
while (!PublicKey.isOnCurve(trader.toBytes())) trader = key(str(trader));
const acct = (owner, data) => ({ owner: str(owner), executable: false, data: [data.toString("base64"), "base64"] });
const put = (d, off, k) => k.toBuffer().copy(d, off);

function fixture(name = "pair", curve = false, tokenB = amm.TOKEN_2022) {
  const address = key(name), [auth, bump] = amm.authority(program, address);
  const a = amm.WSOL, b = key(name + "mint"), va = key(name + "vaultA"), vb = key(name + "vaultB");
  const x = amm.ataOf(trader, a, amm.TOKEN), y = amm.ataOf(trader, b, tokenB);
  const pool = Buffer.alloc(256);
  amm.MAGIC.copy(pool);
  pool[8] = bump; pool[9] = 9; pool[10] = 6;
  pool.writeUInt16LE(30, 12);
  put(pool, 16, a); put(pool, 48, b); put(pool, 80, va); put(pool, 112, vb); put(pool, 176, auth);
  pool.writeBigUInt64LE(1000000n, 208);
  if (curve) pool.writeBigUInt64LE(700000n, 240);
  else {
    pool.writeBigUInt64LE(3000000n, 216);
    pool.writeBigUInt64LE(1500000n, 224);
    put(pool, 144, key(name + "lp"));
  }
  function mint(decimals, extended) {
    const d = Buffer.alloc(extended ? 234 : 82);
    d[44] = decimals; d[45] = 1;
    if (extended) {
      d[165] = 1; d.writeUInt16LE(18, 166); d.writeUInt16LE(64, 168); // Metadata pointer.
      d.writeUInt32LE(1, 46); put(d, 50, key("freeze"));
    }
    return d;
  }
  function token(mint, owner, amount) {
    const d = Buffer.alloc(165);
    put(d, 0, mint); put(d, 32, owner); d.writeBigUInt64LE(amount, 64); d[108] = 1;
    return d;
  }
  const ma = mint(9, false), mb = mint(6, tokenB.equals(amm.TOKEN_2022));
  const av = token(a, auth, 1000000n), bv = token(b, auth, curve ? 0n : 3000000n);
  const ax = token(a, trader, 123456n), by = token(b, trader, 918273n);
  const accounts = () => new Map([
    [str(address), acct(program, pool)], [str(a), acct(amm.TOKEN, ma)], [str(b), acct(tokenB, mb)],
    [str(va), acct(amm.TOKEN, av)], [str(vb), acct(tokenB, bv)],
    [str(x), acct(amm.TOKEN, ax)], [str(y), acct(tokenB, by)],
  ]);
  const q = { pool: str(address), input_mint: str(a), amount_in: "10001", slippage_bps: 50 };
  const build = { pool: q.pool, input_mint: q.input_mint, amount_in: q.amount_in, minimum_out: "29400", wallet: str(trader) };
  return { address, pool, auth, a, b, va, vb, x, y, ma, mb, av, bv, ax, by, accounts, q, build };
}

const one = fixture(), two = fixture("curve", true);
const reads = [];
function relay(f, amend = () => {}) {
  return async (method, [arg, options]) => {
    reads.push({ method, arg, options });
    const accounts = f.accounts();
    const batch = method === "getMultipleAccounts";
    const result = {
      context: { slot: batch && arg.length === 1 ? 100 : 101 },
      value: batch ? arg.map((k) => accounts.get(k) ?? null) :
        [one, two].map((p) => ({ pubkey: str(p.address), account: acct(program, p.pool) })),
    };
    amend(result, arg);
    return result;
  };
}
const tools = ammTools(relay(one));
async function result(name, args, t = tools) {
  const answer = await t.call(name, args);
  assert.equal(answer.isError, undefined, answer.content[0].text);
  return JSON.parse(answer.content[0].text);
}
async function fails(name, args, t = tools, pattern = /./) {
  const answer = await t.call(name, args);
  assert.equal(answer.isError, true);
  assert.match(answer.content[0].text, pattern);
  assert.doesNotMatch(answer.content[0].text, /redact-this/);
}

const about = await result("about", {});
assert.equal(about.version, "v1");
assert.equal(about.program, PROGRAM);
assert.equal(about.wrapped_sol_mint, str(amm.WSOL));
const v1Names = ["about", "list_pools", "get_pool", "quote_swap", "build_swap"];
const v2Names = ["list_v2_pools", "get_v2_pool", "quote_v2_swap", "build_v2_swap", "preview_v2_launch",
  "get_token", "list_new_pairs", "quote_route", "build_route", "preview_v2_pool", "get_v2_position",
  "quote_v2_liquidity", "build_v2_liquidity", "get_wallet_portfolio"];
assert.deepEqual(tools.list().map((t) => t.name), V2_ENABLED ? [...v1Names, ...v2Names] : v1Names);
assert.deepEqual(about.v2?.tools, V2_ENABLED ? v2Names : undefined);
if (!V2_ENABLED) for (const name of v2Names) await fails(name, {}, tools, /Unknown tool/);
assert(tools.list().every((t) => t.annotations.readOnlyHint && t.inputSchema.additionalProperties === false));
assert.equal(reads.length, 0);
const page = await result("list_pools", { limit: 1 });
assert.equal(page.count, 1);
assert.equal(page.next_after, page.pools[0].pool);
const next = await result("list_pools", { after: page.next_after });
assert.equal(next.count, 1);
assert.equal(next.next_after, null);
assert(page.pools[0].pool < next.pools[0].pool);
assert.deepEqual(reads[0].options, { encoding: "base64", commitment: "confirmed", withContext: true,
  filters: [{ dataSize: 256 }, { memcmp: { offset: 0, bytes: "DkvLjahoKdr" } }] });
assert.equal((await result("list_pools", { mint: str(one.a) })).count, 2);
assert.equal((await result("list_pools", { mint: str(one.b), other_mint: str(one.a) })).count, 1);
assert.equal((await result("list_pools", { mint: str(key("other")) })).count, 0);
const skipped = await result("list_pools", {}, ammTools(relay(one, (r) => { r.value[1].account.owner = str(two.auth); })));
assert.equal(skipped.count, 1); assert.equal(skipped.skipped, 1);
await fails("list_pools", {}, ammTools(relay(one, (r) => { r.value = [{}]; })));
for (const args of [{ limit: 0 }, { limit: 51 }, { limit: 1.1 }, { after: 1 }, { mint: "a" },
  { other_mint: str(one.a) }, { mint: str(one.a), other_mint: str(one.a) }]) await fails("list_pools", args);

const details = await result("get_pool", { pool: one.q.pool });
assert.equal(details.slot, 101);
assert.equal(details.reserve_a, "1000000"); assert.equal(details.reserve_b, "3000000");
assert.equal(details.token_b.token_program, str(amm.TOKEN_2022));
assert.equal(details.token_b.freeze_authority, str(key("freeze")));
assert.equal(details.kind, "constant_product");
assert.equal(details.authority, str(one.auth));
assert.equal(reads.at(-1).options.minContextSlot, 100);
assert.deepEqual(reads.at(-1).arg, [one.address, one.a, one.b, one.va, one.vb].map(str));

const quote = await result("quote_swap", one.q);
const net = (10001n * 9970n) / 10000n;
const output = net * 3000000n / (1000000n + net);
assert.equal(quote.amount_out, String(output));
assert.equal(quote.fee_amount, "31");
assert.equal(quote.minimum_out, String(output * 9950n / 10000n));
assert.equal(quote.slot, 101); assert.equal(quote.fee_bps, 30);
assert.equal(quote.input_decimals, 9); assert.equal(quote.output_decimals, 6);
const updated = await result("quote_swap", one.q, ammTools(relay(one, (r, keys) => {
  if (keys.length === 1) {
    const older = Buffer.from(one.pool); older.writeBigUInt64LE(70000n, 216); r.value[0] = acct(program, older);
  }
})));
assert.equal(quote.amount_out, updated.amount_out);
for (const reverse of [false, true]) {
  const q = { ...one.q, input_mint: str(reverse ? one.b : one.a), slippage_bps: 0 };
  const price = await result("quote_swap", q);
  assert.equal(price.minimum_out, price.amount_out);
  const built = await result("build_swap", { ...one.build, input_mint: q.input_mint, minimum_out: price.minimum_out });
  assert.equal(built.amount_out, price.amount_out);
  const ix = built.instruction;
  assert.equal(ix.program_id, PROGRAM);
  const accounts = [trader, one.address, one.auth, one.a, one.b, one.va, one.vb, one.x, one.y, amm.TOKEN, amm.TOKEN_2022];
  if (reverse) for (const i of [3, 5, 7, 9]) [accounts[i], accounts[i + 1]] = [accounts[i + 1], accounts[i]];
  assert.deepEqual(ix.accounts, accounts.map((k, i) =>
    ({ pubkey: str(k), is_signer: i === 0, is_writable: [1, 5, 6, 7, 8].includes(i) })));
  const raw = Buffer.from(ix.data_base64, "base64");
  assert.equal(raw.length, 18); assert.equal(raw[0], 2); assert.equal(raw[1], Number(reverse));
  assert.equal(raw.readBigUInt64LE(2), 10001n); assert.equal(raw.readBigUInt64LE(10), BigInt(price.minimum_out));
}

// Both sides can also use the same SPL Token program. Those two metas intentionally repeat.
const classic = fixture("classic", false, amm.TOKEN);
const direct = await result("build_swap", classic.build, ammTools(relay(classic)));
assert.deepEqual(direct.instruction.accounts.slice(-2).map((a) => a.pubkey), [str(amm.TOKEN), str(amm.TOKEN)]);
assert.equal(direct.instruction.accounts[8].pubkey, str(classic.y));
const curve = ammTools(relay(two));
const info = await result("get_pool", { pool: two.q.pool }, curve);
assert.equal(info.kind, "launch_curve"); assert.equal(info.lp_mint, null);
assert.equal(info.virtual_b, "700000"); assert.equal(info.reserve_b, "0");
await fails("quote_swap", two.q, curve, /real reserves/);
const buyer = await result("quote_swap", { ...two.q, input_mint: str(two.b) }, curve);
assert.equal(buyer.amount_out, String(net * 1000000n / (700000n + net)));
const curveBuy = await result("build_swap", { ...two.build, input_mint: str(two.b), minimum_out: buyer.minimum_out }, curve);
assert.equal(curveBuy.kind, "launch_curve");
const big = fixture();
big.pool.writeBigUInt64LE(99000000000000000n, 208); big.av.writeBigUInt64LE(99000000000000000n, 64);
const exact = await result("quote_swap", { ...big.q, amount_in: "9007199254740993" }, ammTools(relay(big)));
assert.equal(exact.amount_in, "9007199254740993");
assert.equal(exact.fee_amount, String(9007199254740993n - (9007199254740993n * 9970n / 10000n)));
assert(reads.every(({ method, arg, options }) => options.commitment === "confirmed" && options.encoding === "base64" &&
  ((method === "getProgramAccounts" && arg === PROGRAM) || (method === "getMultipleAccounts" && arg.length <= 9))));

const count = reads.length;
for (const amount_in of [1, true, null, -5, "", "01", ".2", "1e6", "100_000", "0", "-1", String(max + 1n), "9".repeat(500)]) {
  await fails("quote_swap", { ...one.q, amount_in });
}
for (const slippage_bps of [-1, 5001, 1.5, "50", null]) await fails("quote_swap", { ...one.q, slippage_bps });
for (const args of [null, [], { ...one.q, rpc: "redact-this" }, { ...one.q, raw: "redact-this" },
  { ...one.q, pool: "bad" }, { ...one.q, input_mint: ["a"] }, { ...one.q, cluster: "devnet" }]) await fails("quote_swap", args);
await fails("unknown", { name: "redact-this" });
await fails("build_swap", one.q);
await fails("build_swap", { ...one.build, minimum_out: "0" });
await fails("build_swap", { ...one.build, wallet: str(one.auth) });
await fails("build_swap", { ...one.build, wallet: str(PublicKey.default) });
assert.equal(reads.length, count);

await fails("quote_swap", { ...one.q, amount_in: "1" }, tools, /real reserves/);
await fails("quote_swap", { ...one.q, amount_in: "5", input_mint: str(one.b), slippage_bps: 1 }, tools, /rounds/);
await fails("quote_swap", { ...one.q, input_mint: str(key("other")) }, tools, /mint/);
await fails("quote_swap", { ...one.q, amount_in: String(max) }, tools, /reserve limits/);
await fails("build_swap", { ...one.build, minimum_out: String(output + 1n) }, tools, /below/);
await fails("build_swap", { ...one.build, amount_in: "123457" }, tools, /Insufficient/);
await fails("quote_swap", one.q, ammTools(async () => { throw Error("redact-this"); }));
for (const alter of [
  (r) => { r.value = []; },
  (r) => { r.value[0] = null; },
  (r) => { r.value[0].executable = true; },
  (r) => { r.value[0].owner = str(one.auth); },
  (r) => { r.value[0].data = ["redact-this", "base64"]; },
  (r) => { delete r.context; },
  (r) => { if (r.value.length > 1) r.context.slot = 99; },
  (r) => { if (r.value.length > 1) r.value[0] = acct(program, two.pool); },
  (r) => { if (r.value.length > 1) r.value[2] = null; },
  (r) => { if (r.value.length > 1) r.value[3].owner = str(amm.TOKEN_2022); },
  (r) => { if (r.value.length > 1) r.value[5] = null; },
]) await fails("build_swap", one.build, ammTools(relay(one, alter)));
for (const alter of [
  ({ pool }) => { pool[0] = 0; }, ({ pool }) => { pool[8] ^= 1; }, ({ pool }) => { pool[10]++; },
  ({ pool }) => { pool.writeUInt16LE(1001, 12); }, ({ pool }) => { pool.writeBigUInt64LE(max, 240); },
  ({ pool, a }) => { put(pool, 48, a); },
  ({ mb }) => { mb.writeUInt16LE(65, 168); }, // Truncated TLV.
  ({ mb }) => { mb.writeUInt16LE(1, 166); }, // Transfer fee.
  ({ mb }) => { mb.writeUInt16LE(14, 166); }, // Transfer hook.
  ({ ma }) => { ma[45] = 0; }, ({ ma }) => { ma[44] = 8; },
  ({ av }) => { av[72] = 1; }, ({ av }) => { av[129] = 1; },
  ({ av }) => { av.writeBigUInt64LE(999999n, 64); }, ({ bv }) => { bv[108] = 2; },
  ({ bv, a }) => { put(bv, 0, a); }, ({ av }) => { put(av, 32, trader); },
  ({ ax }) => { ax[108] = 2; }, ({ by }) => { by.writeBigUInt64LE(max, 64); },
  ({ ax, b }) => { put(ax, 0, b); }, ({ by, auth }) => { put(by, 32, auth); },
]) {
  const f = fixture();
  alter(f);
  await fails("build_swap", f.build, ammTools(relay(f)));
}

for (const type of [7, 8, 11]) {
  const extra = type === 7 ? [2, 7, 0, 0, 0] : [2, type, 0, 1, 0, 1];
  const withExtension = ammTools(relay(one, (r, keys) => {
    const i = keys.indexOf(str(one.y));
    if (i !== -1) r.value[i] = acct(amm.TOKEN_2022, Buffer.concat([one.by, Buffer.from(extra)]));
  }));
  if (type === 7) await result("build_swap", one.build, withExtension); // ImmutableOwner ATA.
  else await fails("build_swap", one.build, withExtension, /memos or CPI guards/);
}

// Transport tests replace fetch. The endpoint may only call our two read methods on the fixed relay.
const original = globalThis.fetch;
let requestCount = 0;
globalThis.fetch = async (url, opts) => {
  requestCount++;
  const target = new URL(url);
  if (target.protocol !== "https:" || target.pathname !== "/rpc" || target.search || opts.redirect !== "error" ||
    opts.method !== "POST" || !opts.signal) throw Error("Unexpected relay configuration");
  const { method, params } = JSON.parse(opts.body);
  if (!["getMultipleAccounts", "getProgramAccounts"].includes(method)) throw Error("Unexpected RPC");
  const result = await relay(one)(method, params);
  return { ok: true, json: async () => ({ jsonrpc: "2.0", id: 1, result }) };
};

const message = (method, params = {}) => ({ jsonrpc: "2.0", method, params, id: 42 });
async function post(body, opts = {}) {
  const reply = { headers: {} };
  const res = { setHeader(name, value) { reply.headers[name] = value; },
    status(n) { reply.status = n; return this; }, end() {}, json(v) { reply.json = v; } };
  await handler({ method: "POST", headers: { "content-type": "application/json; charset=utf-8" }, body, ...opts }, res);
  assert.equal(reply.headers["Cache-Control"], "no-store");
  assert.doesNotMatch(JSON.stringify(reply), /redact-this/);
  return reply;
}

try {
  assert.equal((await post("{}", { method: "GET" })).status, 405);
  assert.equal((await post("{}", { headers: { origin: "invalid" } })).status, 403);
  assert.equal((await post("{}", { headers: {} })).status, 415);
  const headers = { origin: "https://amm.leanclient.app", "content-type": "application/json", "mcp-protocol-version": "2025-06-18" };
  assert.equal((await post(message("ping"), { headers })).status, 200);
  assert.equal((await post(message("ping"), { headers:{...headers,origin:"https://leanclient.app"} })).status, 200);
  for (const origin of ["https://other.leanclient.app","https://leanclient.app.invalid","http://leanclient.app","null",""]) {
    assert.equal((await post(message("ping"), { headers:{...headers,origin} })).status,403);
  }
  assert.equal((await post(message("ping"), { headers: { ...headers, "mcp-protocol-version": "redact-this" } })).status, 400);
  assert.equal((await post("x".repeat(16385))).status, 413);
  assert.equal((await post("{")).json.error.code, -32700);
  assert.equal((await post([message("ping")])).status, 400);
  assert.equal((await post({ ...message("ping"), id: null })).status, 400);
  assert.equal((await post({ ...message("ping"), id: "x://redact-this" })).status, 400);
  assert.equal((await post({ jsonrpc: "2.0", method: "notifications/initialized" })).status, 202);
  const hello = await post(JSON.stringify(message("initialize", { protocolVersion: "2025-06-18" })));
  assert.equal(hello.status, 200);
  assert.equal(hello.json.result.serverInfo.name, "lean-mcp");
  assert.equal(hello.json.result.protocolVersion, "2025-06-18");
  assert.equal((await post(message("initialize", { protocolVersion: "redact-this" }))).json.result.protocolVersion, "2025-11-25");
  assert.equal((await post(message("ping"))).json.id, 42);
  assert.equal((await post(message("redact-this"))).json.error.code, -32601);
  assert.equal((await post(message("tools/call", null))).json.error.code, -32602);
  assert.equal((await post(message("tools/call", {}))).json.error.code, -32602);
  assert.equal((await post(Buffer.from(JSON.stringify(message("tools/list"))))).json.result.tools.length, tools.list().length);
  const call = (name, args) => post(message("tools/call", { name, arguments: args }));
  assert((await call("unknown", {})).json.result.isError);
  assert((await call("about", { rpc: "redact-this" })).json.result.isError);
  assert.equal(requestCount, 0);
  for (const [name, args] of [["about", {}], ["list_pools", { mint: str(one.a) }], ["get_pool", { pool: one.q.pool }],
    ["quote_swap", one.q], ["build_swap", one.build]]) {
    const response = await call(name, args);
    assert.equal(response.status, 200);
    assert.deepEqual(JSON.parse(response.json.result.content[0].text), await result(name, args));
  }
  assert.equal(requestCount, 7);
  for (const mock of [
    async () => { throw Error("redact-this"); }, async () => ({ ok: false }),
    async () => ({ ok: true, json: async () => ({ error: { message: "redact-this" } }) }),
    async () => ({ ok: true, json: async () => ({ id: 1, jsonrpc: "2.0", result: { context: { slot: 1 }, value: ["redact-this"] } }) }),
  ]) {
    globalThis.fetch = mock;
    assert((await call("get_pool", { pool: one.q.pool })).json.result.isError);
  }
} finally { globalThis.fetch = original; }
assert.equal(await handleMcp(tools, { jsonrpc: "2.0", method: "tools/call", params: { name: "about" } }), null);
console.log("AMM MCP passed: discovery, verified reads, quotes, unsigned instructions, transport and error privacy.");
