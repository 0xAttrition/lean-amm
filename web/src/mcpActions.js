// MCP operations use the same pinned deployment, confirmed snapshots and
// integer math as the browser. No tool takes raw instructions or signatures.
import { Buffer } from "node:buffer";
import { createHash } from "node:crypto";
import { PublicKey, SYSVAR_CLOCK_PUBKEY } from "@solana/web3.js";
import { TOKEN, ataOf } from "./amm.js";
import { V2_PROGRAM, v2PageCall } from "./v2deployment.js";
import { readMint } from "./v2accounts.js";
import { previewOpen, protocolRate } from "./v2.js";
import { TRUSTED } from "./tokens.js";
import { routeTools } from "./mcpRoutes.js";
import { liquidityTools } from "./mcpLiquidity.js";

export const actionNames = ["get_token","list_new_pairs","quote_route","build_route","preview_v2_pool",
  "get_v2_position","quote_v2_liquidity","build_v2_liquidity"];
const key = k => k.toBase58();
const clockOwner = "Sysvar1111111111111111111111111111111111111";
const site = "https://amm.leanclient.app/";
const review = "Unsigned instructions only. Check the wallet, mints, accounts, amounts and minima. Simulate the entire transaction locally before wallet approval. WSOL requires existing wrapped funds.";
const digest = value => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const integer = (minimum,maximum,description) => ({type:"integer",minimum,maximum,description});
const approval = {
  quote_slot:integer(0,Number.MAX_SAFE_INTEGER,"Confirmed slot in the reviewed quote. Request a new quote after 150 slots."),
  review_sha256:{type:"string",pattern:"^[0-9a-f]{64}$",description:"Copy from the reviewed build_args."},
};

export function actionTools(ctx) {
  const { need, pk, keyArg, unitsArg, tool, sources, snapshot, verified, snapshotClock,
    summary, token, read, rpc, decode } = ctx;
  async function mints(pin, addresses) {
    const {slot,value} = await read(rpc,"getMultipleAccounts",[...addresses,key(SYSVAR_CLOCK_PUBKEY)],
      {minContextSlot:pin.verified_slot});
    const raw = value.map(decode), time = raw.pop();
    need(time && key(time.owner) === clockOwner, "Missing Solana clock.");
    const clock = snapshotClock(time,slot);
    const infos = addresses.map((address,i) => {
      try { return readMint(pk(address),raw[i],BigInt(clock.epoch)); }
      catch { need(false,"Expected an initialized SPL or Token-2022 mint."); }
    });
    return {slot,clock,infos};
  }

  const signer = address => {
    const k = pk(address);
    need(PublicKey.isOnCurve(k.toBytes()) && !k.equals(PublicKey.default) && address !== V2_PROGRAM,
      "Expected a public wallet signer address.");
    return k;
  };
  const approved = (args,slot,hash) => {
    need(slot >= args.quote_slot && slot - args.quote_slot <= 150,"Quote expired. Request a new quote.");
    need(hash === args.review_sha256,"The reviewed terms or amounts changed. Review a fresh quote.");
  };
  // Use the page relay's call-shape validator in addition to the checks
  // on funds, token controls, address identity and NFT ownership.
  const instruction = (keys,writable,op,amounts,direction=0) => {
    const data = Buffer.alloc((op === 3 ? 4 : 3) + 8 * amounts.length);
    data[0] = op;
    data[1] = direction;
    amounts.forEach((n,i) => data.writeBigUInt64LE(n,(op === 3 ? 2 : 1) + i*8));
    const names = keys.map(key), indices = names.map(k=>names.indexOf(k));
    need(!names.includes(V2_PROGRAM) && v2PageCall(data,Buffer.from(indices),keys.length,1),
      "Unsupported accounts for this instruction.");
    return {program_id:V2_PROGRAM,accounts:names.map((pubkey,i) => ({
      pubkey,is_signer:i===0,is_writable:writable.includes(i),
    })),data_base64:data.toString("base64")};
  };
  const shared = {...ctx, mints, signer, approved, instruction, key, digest, review, integer, site,
    approval:{...approval,wallet:keyArg("Public wallet address. Never provide a signing key.")},
    ata:(user,mint)=>ataOf(user,mint,TOKEN)};

  async function inspect({mint}) {
    const pin = await verified();
    const {slot,clock,infos:[info]} = await mints(pin,[mint]);
    return {...pin,slot,clock,...token(info),supply:String(info.supply),
      known_symbol:Object.hasOwn(TRUSTED,mint) ? TRUSTED[mint] : null,
      blocked:info.blocked, token_page:site+"?t="+mint+"#token",
      source:"Confirmed mint account. Known symbols are from the site's fixed mint list."};
  }

  async function recent({limit=10}) {
    const pin = await verified();
    let feed;
    try { feed = await sources.history(); } catch { /* Report absent history below. */ }
    need(Array.isArray(feed?.opened) && Number.isSafeInteger(feed.from) && Number.isSafeInteger(feed.through) &&
      Number.isSafeInteger(feed.gaps),"Finalized creation history is unavailable. Use list_v2_pools for discovery.");
    const times = new Map();
    for (const item of feed.opened) {
      if (Number.isSafeInteger(item.time) && item.time > 0 && item.time <= feed.through)
        times.set(item.pool,item.time);
    }
    const result = await snapshot({}, {pin,listing:true, select:matches=>matches
      .filter(row=>times.has(key(row.pubkey)))
      .sort((l,r)=>times.get(key(r.pubkey))-times.get(key(l.pubkey))).slice(0,limit)});
    const pairs = result.pools.map(p=>({...summary(p),created_at_unix:times.get(key(p.address)),
      token_page:site+"?t="+key(p.mintA)+"&market="+key(p.address)+"#token"}));
    return {...pin,slot:result.slot,pairs,count:pairs.length,skipped:result.skipped,
      history:{from_unix:feed.from,through_unix:feed.through,gaps:feed.gaps},
      scope:"Recent finalized Lean v2 pool creations with verified current accounts. Limited history. Pools with unknown creation times are omitted."};
  }

  async function preview(a) {
    need(a.mint_a!==a.mint_b,"Choose two different mints.");
    const pin = await verified();
    const {slot,clock,infos:[infoA,infoB]} = await mints(pin,[a.mint_a,a.mint_b]);
    need(!infoA.blocked && !infoB.blocked,"Unsupported mint controls. Inspect both tokens first.");
    const fields = {sendA:BigInt(a.send_a),sendB:BigInt(a.send_b),cliff:BigInt(a.opening_fee_ppb),
      virtualA:BigInt(a.virtual_a ?? 0),virtualB:BigInt(a.virtual_b ?? 0),
      activation:BigInt(a.activation_unix ?? 0),byTime:true,mode:a.fee_mode ?? 0,
      compound:a.compound_bps ?? 0,adjustable:a.adjustable ?? false};
    let opened;
    try { opened = previewOpen({infoA,infoB,clock:{unixTime:BigInt(clock.unix_time)}},fields); }
    catch (e) { need(false,e.message); }
    const {reserveA,reserveB,liquidity} = opened;
    return {...pin,slot,clock,preview_only:true,token_a:token(infoA),token_b:token(infoB),
      send_a:a.send_a,send_b:a.send_b,reserve_a:String(reserveA),reserve_b:String(reserveB),
      transfer_fee_a:String(fields.sendA-reserveA),transfer_fee_b:String(fields.sendB-reserveB),
      virtual_a:String(fields.virtualA),virtual_b:String(fields.virtualB),liquidity:String(liquidity),
      opening_fee_ppb:a.opening_fee_ppb,protocol_rate_ppb:String(protocolRate(fields.cliff)),
      fee_mode:fields.mode,compound_bps:fields.compound,adjustable:fields.adjustable,activation_unix:String(fields.activation),
      warnings:[...infoA.warnings,...infoB.warnings,...(fields.adjustable ?
        ["The sole fully unlocked position can change the reserves and price."] : [])],
      review_url:site+"#create",scope:"Flat-rate pool preview. Creation needs wallet-generated accounts on the site."};
  }

  return [
    tool("get_token","Inspect a confirmed SPL or Token-2022 mint, raw supply, decimals, controls, transfer fees and restrictions.",
      {mint:keyArg("Token mint address.")},inspect),
    tool("list_new_pairs","Recent finalized Lean v2 pool openings, newest first, with verified current reserves and a coverage window.",
      {limit:integer(1,19,"Maximum number of pairs. Defaults to 10.")},recent,[]),
    ...routeTools(shared),
    tool("preview_v2_pool","Preview creation of a two-mint v2 pool at a flat rate. No mint or pool is created.",
      {mint_a:keyArg("First token mint."),mint_b:keyArg("Different second mint."),
        send_a:unitsArg("Token A deposit in base units.",true),send_b:unitsArg("Token B deposit in base units.",true),
        opening_fee_ppb:unitsArg("Parts per billion from 500000 through 890000000."),
        virtual_a:unitsArg("Virtual A reserve.",true),virtual_b:unitsArg("Virtual B reserve.",true),
        activation_unix:unitsArg("Unix seconds within 31 days. Omit or use 0 for immediate swaps.",true),
        fee_mode:integer(0,2,"0 for output fees, 1 for token B fees, 2 for compounding."),
        compound_bps:integer(0,10000,"LP fee fraction reinvested in mode 2."),
        adjustable:{type:"boolean",enum:[false,true],description:"Allow reserve changes by the sole unlocked position."}},
      preview,["mint_a","mint_b","send_a","send_b","opening_fee_ppb"]),
    ...liquidityTools(shared),
  ];
}
