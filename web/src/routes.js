import { Buffer } from "buffer";
import { PublicKey, TransactionInstruction, VersionedTransaction } from "@solana/web3.js";
import { WSOL, ataOf } from "./amm.js";
import { readMint } from "./v2accounts.js";
import { V2_GENESIS } from "./v2deployment.js";
import { check, decodeRoute, packet, PLACEHOLDER, readTables, sameCalls, swapInstructions, UNITS } from "./routePacket.js";
export { viaStakeV2, buildStakeV2 } from "./routeStake.js";
export { viaPoolsV2, buildPoolsV2 } from "./routePools.js";

const TTL = 30000;
const details = new WeakMap();
const key = x => x.toBase58();
const pub = s => {
  check(typeof s === "string" && s.length <= 44);
  const k = new PublicKey(s);
  check(key(k) === s);
  return k;
};
function amountOf(s) {
  check(typeof s === "string" && /^[1-9]\d{0,19}$/.test(s) && BigInt(s) < 2n**64n);
  return BigInt(s);
}

function readPair(mints, rows) {
  const [a,b] = mints.map((mint,i) => {
    // Reject nonzero transfer fees in either fee schedule, custom display
    // amounts, active transfer hooks, and other unsupported extensions.
    const m = readMint(mint,rows[i],0n);
    check(!m.blocked && !m.authorities.permanentDelegate && !m.fee?.bps && !m.upcomingFee?.bps);
    return m;
  });
  return { decIn:a.decimals, decOut:b.decimals, progIn:a.program, progOut:b.program };
}

export function jupiterRoute(raw, request, pair, started) {
  const {from,to,amount,slip} = request;
  check(raw.inputMint === from && raw.outputMint === to && raw.inAmount === String(amount) &&
    Number.isInteger(slip) && slip >= 1 && slip <= 5000 && raw.slippageBps === slip &&
    Array.isArray(raw.tables) && raw.tables.length <= 4);
  const out = amountOf(raw.outAmount), min = amountOf(raw.otherAmountThreshold);
  check(min === out - out * BigInt(slip) / 10000n);
  const {programId,accounts,data} = raw.swapInstruction;
  check(Array.isArray(accounts) && accounts.length <= 100 && typeof data === "string" && data.length <= 256);
  const ix = new TransactionInstruction({
    programId:pub(programId), data:Buffer.from(data,"base64"),
    keys:accounts.map(({pubkey,isWritable,isSigner}) => {
      check(typeof isWritable === "boolean" && typeof isSigner === "boolean");
      return { pubkey:pub(pubkey),isWritable,isSigner };
    }),
  });
  check(ix.data.toString("base64") === data);
  const info = decodeRoute(ix, PLACEHOLDER);
  const {input,output,via,steps} = info;
  check(info.amount === amount && info.out === out && info.slip === slip && key(input.mint) === from &&
    key(output.mint) === to && input.program.equals(pair.progIn) && output.program.equals(pair.progOut));
  check(Array.isArray(raw.routePlan) && steps.length === raw.routePlan.length);
  const flow = new Map([[from,amount],[to,-out]]);
  steps.forEach((step,i) => {
    const {swapInfo:s,bps} = raw.routePlan[i];
    check(bps === step.bps && s.label === step.label && s.ammKey === step.pool &&
      s.inputMint === step.inputMint && s.outputMint === step.outputMint);
    flow.set(s.inputMint,(flow.get(s.inputMint) || 0n) - amountOf(s.inAmount));
    flow.set(s.outputMint,(flow.get(s.outputMint) || 0n) + amountOf(s.outAmount));
  });
  check([...flow.values()].every(n => n === 0n));
  check(typeof raw.priceImpactPct === "string" && /^-?\d{1,5}(?:\.\d{1,48})?$/.test(raw.priceImpactPct));
  const impact = Math.max(0, Number(raw.priceImpactPct));
  const label = [...new Set(steps.map(s => s.label))].join(" + ");
  const route = Object.freeze({kind:"jupiter", from,to,amount,out,min,slip,impact,label,via,
    ...pair, expires:started+TTL});
  details.set(route,{ix,info,tables:raw.tables.map(pub)});
  return route;
}

// Only one active request. A response to an earlier amount, slippage,
// network or pair can never replace the route on the current card.
export function createJupiter(render) {
  let pair, active, timer, refresh;
  function clear() {
    clearTimeout(timer); clearTimeout(refresh);
    active?.controller.abort();
    active = null;
  }
  async function request(state) {
    const {from,to,amount,slip,controller} = state;
    const started = Date.now();
    const timeout = setTimeout(() => controller.abort(),6500);
    try {
      const get = suffix => fetch("/api/jupiter"+suffix, {
        method:"POST", signal:controller.signal, redirect:"error", cache:"no-store",
        headers:{"Content-Type":"application/json"},
        body:JSON.stringify({inputMint:from,outputMint:to,amount:String(amount),slippageBps:slip}),
      });
      const reply = await get("");
      if (reply.status === 404) state.status = "none";
      else {
        check(reply.ok);
        const raw = await reply.json();
        if (state !== active) return;
        try {
          state.route = jupiterRoute(raw,state,pair.meta,started);
        } catch (error) {
          // Some multi-hop quotes include a legacy venue layout. Never
          // execute one we cannot verify. Request one constrained alternate.
          if(!Array.isArray(raw.routePlan) || !raw.routePlan.some(s=>s?.swapInfo?.label!=="Meteora DAMM v2"))throw error;
          const fallback=await get("?venue=damm");
          check(fallback.ok);
          const direct=await fallback.json();
          if(state!==active)return;
          check(direct.routePlan?.every(s=>s.swapInfo.label==="Meteora DAMM v2"));
          state.route=jupiterRoute(direct,state,pair.meta,started);
        }
        state.status = "ready";
      }
    } catch { state.status = "unavailable"; }
    finally { clearTimeout(timeout); }
    if (state !== active) return;
    state.until = state.route?.expires || Date.now() + 15000;
    if (state.route) refresh = setTimeout(render, Math.max(1,state.until-Date.now()+1));
    render();
  }
  function read({connection,from,to,amount,slip,enabled}) {
    if (!enabled || !from || !to || from === to) { clear(); pair=null; return {status:"idle"}; }
    const now = Date.now();
    if (!pair || pair.from !== from || pair.to !== to || pair.connection !== connection || pair.until <= now) {
      clear();
      const here = pair = {from,to,connection,status:"loading"};
      Promise.resolve().then(async () => {
        const mints = [pub(from),pub(to)];
        const rows = await connection.getMultipleAccountsInfo(mints,"confirmed");
        here.meta = readPair(mints,rows);
        here.status = "idle";
        here.until = Date.now() + 120000;
      }).catch(() => {
        here.status = "unavailable";
        here.until = Date.now() + 15000;
      }).then(() => { if (pair === here) render(); });
    }
    if (!pair.meta || !amount || amount <= 0n) {
      clear();
      return { ...pair.meta, status:amount ? pair.status : "idle" };
    }
    if (!active || amount !== active.amount || slip !== active.slip || active.until <= now) {
      clear();
      const state = active = {from,to,amount,slip,status:"loading",controller:new AbortController()};
      timer = setTimeout(() => request(state), 380);
    }
    return {...pair.meta, status:active.status, route:active.route};
  }
  function peek(connection,from,to) {
    return pair?.connection === connection && pair?.from === from && pair?.to === to
      ? pair.meta || {} : {};
  }
  return {read,peek, reset() { clear(); pair=null; }};
}

function bindPayer(payer, {ix,info}, min) {
  // Replace only the placeholder taker and its two independently derived
  // ATAs. Recheck the resulting instruction under the actual payer.
  const replacements = new Map([[key(PLACEHOLDER),payer]]);
  for (const side of [info.input,info.output,info.bridge].filter(Boolean)) {
    replacements.set(key(side.account),ataOf(payer,side.mint,side.program));
  }
  const keys = ix.keys.map(k => ({...k,pubkey:replacements.get(key(k.pubkey)) || k.pubkey}));
  // Express the reviewed integer minimum directly with zero additional
  // tolerance. No second rounding or repricing between review and signature.
  const data = Buffer.from(ix.data);
  data.writeBigUInt64LE(min,info.at+8);
  data.writeUInt16LE(0,info.at+16);
  return new TransactionInstruction({programId:ix.programId,keys,data});
}

// Simulation providers return either null or an empty system account
// after CloseAccount. Neither may retain lamports, data or a token owner.
function isClosed(row) {
  return row===null || (row?.lamports===0 && row.owner===PublicKey.default.toBase58() &&
    row.executable===false && (row.space===undefined || row.space===0) &&
    Array.isArray(row.data) && row.data.length===2 && row.data[0]==="" && row.data[1]==="base64");
}

function balance(row, side, payer) {
  if (!row) return 0n;
  const data = Array.isArray(row.data) ? Buffer.from(row.data[0],"base64") : Buffer.from(row.data);
  check(!row.executable && new PublicKey(row.owner).equals(side.program) && data.length >= 165 &&
    new PublicKey(data.subarray(0,32)).equals(side.mint) &&
    new PublicKey(data.subarray(32,64)).equals(payer) && data[108] === 1);
  return data.readBigUInt64LE(64);
}

export async function buildJupiter(connection,payer,q,priority) {
  const b = q.best, plan = details.get(b);
  const valid = () => {
    if (!plan || Date.now() >= b.expires || b.amount !== q.amount || b.out !== q.out || b.min !== q.min ||
        b.decIn !== q.decIn || b.decOut !== q.decOut) throw Error("Review a fresh Jupiter quote before signing.");
  };
  valid();
  const swap = bindPayer(payer,plan,b.min);
  const {input,output,bridge} = decodeRoute(swap,payer);
  const mints = [input.mint, output.mint];
  const accounts = [payer,input.account,output.account];
  if (bridge) accounts.push(bridge.account);
  const [genesis,rows] = await Promise.all([
    connection.getGenesisHash(),
    connection.getMultipleAccountsInfo([...mints,...accounts,...plan.tables],"confirmed")
  ]);
  check(genesis === V2_GENESIS);
  const pair = readPair(mints,rows);
  check(pair.decIn === b.decIn && pair.decOut === b.decOut &&
    pair.progIn.equals(b.progIn) && pair.progOut.equals(b.progOut));
  const tables = readTables(plan.tables,rows.slice(2+accounts.length));
  const instructions = swapInstructions(payer,swap,priority);
  const tx = packet(payer,instructions,tables,PublicKey.default.toBase58());
  const beforeIn = balance(rows[3],input,payer), beforeOut = balance(rows[4],output,payer);
  const {value} = await connection.simulateTransaction(tx, {
    commitment:"confirmed", replaceRecentBlockhash:true, sigVerify:false,
    accounts:{encoding:"base64",addresses:accounts.map(key)}
  });
  if (value.err || value.accounts?.length !== accounts.length) throw Error("Jupiter simulation failed. Review a fresh quote.");
  const [wallet,paid,received,middle] = value.accounts;
  const nativeIn = input.mint.equals(WSOL), nativeOut = output.mint.equals(WSOL);
  check(Number.isSafeInteger(rows[2]?.lamports) && Number.isSafeInteger(wallet?.lamports));
  const delta = BigInt(wallet.lamports) - BigInt(rows[2].lamports);
  const fee = 5000n + (BigInt(UNITS) * BigInt(priority) + 999999n)/1000000n;
  let rent = !rows[4] && received ? BigInt(received.lamports) : 0n;
  if (bridge) {
    check(middle && balance(middle,bridge,payer) >= balance(rows[5],bridge,payer));
    if (!rows[5]) rent += BigInt(middle.lamports);
  }
  check(rent >= 0n && rent <= 10000000n);
  // Closing WSOL returns its previous lamports, including rent.
  const closed = nativeIn ? rows[3] : nativeOut ? rows[4] : null;
  const native = delta + fee + rent - BigInt(closed?.lamports || 0);
  check(nativeIn ? isClosed(paid) && native === -q.amount : beforeIn - balance(paid,input,payer) === q.amount);
  check(nativeOut ? isClosed(received) && native >= q.min : balance(received,output,payer) - beforeOut >= q.min);
  if (!nativeIn && !nativeOut) check(native === 0n);
  valid();
  return { tx, signers:[], beforeSign:valid };
}

// Check the v0 message (exact, or the same calls recompiled by the wallet with
// only Lighthouse guards appended) and its sole Ed25519 signature before
// returning bytes to the application's existing send path.
export async function verifyJupiter(tx, signed) {
  const bytes = Buffer.from(signed), message = bytes.subarray(65);
  let same = false;
  try {
    const got = VersionedTransaction.deserialize(bytes);
    same = Buffer.from(got.serialize()).equals(bytes) && bytes.length <= 1232 &&
      (message.equals(Buffer.from(tx.message.serialize())) || (got.version === 0 && sameCalls(tx.message,got.message)));
  } catch {}
  if (tx.version !== 0 || bytes[0] !== 1 || !same)
    throw Error("The wallet changed the reviewed Jupiter transaction.");
  const api = globalThis.crypto?.subtle;
  if (!api) throw Error("This browser cannot verify the wallet signature.");
  const payer = tx.message.staticAccountKeys[0];
  const pk = await api.importKey("raw",payer.toBytes(),"Ed25519",false,["verify"]);
  check(await api.verify("Ed25519",pk,bytes.subarray(1,65),message));
  return Uint8Array.from(bytes);
}
