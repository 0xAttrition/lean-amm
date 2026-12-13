// Jupiter Aggregator v6 exact-input RouteV2 and SharedAccountsRouteV2.
// Both client and relay validate the *resolved* instruction, including
// each supported DEX's account layout and the associated token accounts.
import { Buffer } from "buffer";
import {
  AddressLookupTableAccount, AddressLookupTableProgram, ComputeBudgetProgram, PublicKey,
  SystemProgram, TransactionInstruction, TransactionMessage, VersionedTransaction,
} from "@solana/web3.js";
import { WSOL, TOKEN, TOKEN_2022, ataOf, createAtaIx } from "./amm.js";

export const JUPITER = new PublicKey("JUP6LkbZbjS1jKKwapdHNy74zcZ3tLUZoi5QNyVTaV4");
export const PLACEHOLDER = new PublicKey("LbUiWL3xVV8hTFYBVdbTNrpDo41NKS6o3LHHuDzjfcY");
const DAMM = "cpamdpZCGKUy5JxQXB4dcpGPiikHawvSWAd6mEn1sGG";
const DLMM = "LBUZKhRxPF3XUpBCjp4YzTKgLccjZhTSDM9YuVaPwxo";
const WHIRL = "whirLbMiicVdio4qvUfM5KAg6Ct8VwpYzGff3uctyCc";
const MEMO = "MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr";
const EVENT = "D8cy77BBepLMngZx6ZukaTff5hCt1HrWyKk3Hnd9oitf";
const MIDS = new Set([WSOL.toBase58(), "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v",
  "Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB"]);
export const check = ok => { if (!ok) throw Error("Unsupported or changed Jupiter route. Review a new quote."); };
const token = p => p.equals(TOKEN) || p.equals(TOKEN_2022);
const key = k => k.toBase58();
export const UNITS = 650000;
const MAX_PRIORITY = 1000000;

function readSteps(data) {
  const discriminator = data.subarray(0,8).toString("hex");
  const shared = discriminator === "d19853937cfed8e9";
  check(shared || discriminator === "bb64facc31c4af14");
  const at = shared ? 9 : 8;
  const amount = data.readBigUInt64LE(at), out = data.readBigUInt64LE(at+8);
  const slip = data.readUInt16LE(at+16), count = data.readUInt32LE(at+22);
  // No platform fee or positive slippage override.
  check(amount && out && slip <= 5000 && data.readUInt32LE(at+18) === 0 && count >= 1 && count <= 4);
  const steps = [];
  let i = at + 26;
  for (let n=0; n<count; n++) {
    const tag = data[i++];
    let direction;
    // No extra account slices (e.g. arbitrary transfer hooks).
    if (tag === 47) { direction = data[i++]; check(direction <= 1 && data[i++] === 0); }
    else if (tag === 75) { check(data.readUInt32LE(i) === 0); i += 4; }
    else check(tag === 108 || tag === 38);
    const bps = data.readUInt16LE(i), src = data[i+2], dst = data[i+3];
    check(bps > 0 && bps <= 10000 && src < dst && dst <= count);
    steps.push({tag, direction, bps, src, dst});
    i += 4;
  }
  check(i === data.length);
  return { steps, shared, at, amount, out, slip };
}

export function decodeRoute(ix, payer) {
  check(ix.programId.equals(JUPITER) && ix.keys.length <= 100);
  const info = readSteps(ix.data);
  const {shared, steps} = info, a = ix.keys.map(k => k.pubkey), names = a.map(key);
  const expected = (i, v) => check(names[i] === (typeof v === "string" ? v : key(v)));
  const endpoint = (m,t,u) => {
    const mint = a[m], program = a[t], account = a[u];
    check(token(program) && (!mint.equals(WSOL) || program.equals(TOKEN)) &&
      account.equals(ataOf(payer,mint,program)) && ix.keys[u].isWritable);
    return {mint, program, account};
  };
  const input = shared ? endpoint(6,8,2) : endpoint(3,5,1);
  const output = shared ? endpoint(7,9,5) : endpoint(4,6,2);
  check(!input.mint.equals(output.mint));
  const userIndex = shared ? 1 : 0;
  expected(userIndex, payer);
  check(ix.keys[userIndex].isSigner && ix.keys.every(k => !k.isSigner || k.pubkey.equals(payer)));
  const authority = shared ? PublicKey.findProgramAddressSync(
    [Buffer.from("authority"), ix.data.subarray(8,9)], JUPITER)[0] : payer;
  if (shared) {
    expected(0,authority);
    expected(3,ataOf(authority,input.mint,input.program));
    expected(4,ataOf(authority,output.mint,output.program));
  } else expected(7,JUPITER);
  let cursor = shared ? 12 : 10;
  expected(cursor-2,EVENT);
  expected(cursor-1,JUPITER);
  // Only direct paths (possibly split) or two stages through the same
  // classic SPL bridge mint. Jupiter may route via a shared ATA or the
  // user's own ATA, always derived locally from the reviewed mint.
  const nodes = new Map([[0,input], [steps.length,output]]);
  const totals = new Map();
  const userKeys = new Set([key(payer),key(input.account),key(output.account)]);
  for (const step of steps) {
    const {tag,src,dst,direction} = step;
    const mark = cursor, reserved = new Set();
    const at = (i, v) => { expected(mark+i,v); reserved.add(i); };
    const [x,y,px,py] = tag === 47 ? [6,7,1,2] : tag === 108 ? [7,8,10,11] : [7,8,12,13];
    const from = nodes.get(src);
    check(from && names[mark+x] !== names[mark+y]);
    const forward = names[mark+x] === key(from.mint);
    at(forward?x:y,from.mint);
    at(forward?px:py,from.program);
    const next = a[mark+(forward?y:x)];
    if (!nodes.has(dst)) {
      check(nodes.size === 2 && MIDS.has(key(next)) &&
        !next.equals(input.mint) && !next.equals(output.mint));
      const account = ataOf(authority,next,TOKEN);
      nodes.set(dst,{mint:next,program:TOKEN,account});
      if (!shared) userKeys.add(key(account));
    }
    const to = nodes.get(dst);
    at(forward?y:x,to.mint);
    at(forward?py:px,to.program);
    const source = ataOf(authority,from.mint,from.program), dest = ataOf(authority,to.mint,to.program);
    if (tag === 47) {
      check(Boolean(direction) === forward);
      at(0,WHIRL); at(3,MEMO); at(4,authority);
      at(8,forward ? source : dest); at(10,forward ? dest : source);
      cursor += 16;
      step.label = "Whirlpool";
    } else if (tag === 108) {
      at(0,DAMM); at(3,source); at(4,dest); at(9,authority);
      at(12,DAMM); at(14,DAMM); at(15,JUPITER);
      cursor += 16;
      step.label = "Meteora DAMM v2";
    } else {
      at(0,DLMM); at(5,source); at(6,dest); at(10,DLMM); at(11,authority);
      if (tag === 75) at(14,MEMO);
      const extra = tag === 75 ? 17 : 16;
      at(extra-1,DLMM);
      cursor = names.indexOf(key(JUPITER),mark+extra) + 1;
      check(cursor > mark+extra+1 && cursor <= mark+extra+10);
      step.label = "Meteora DLMM";
    }
    check(cursor <= names.length);
    for (let i=mark; i<cursor; i++) check(reserved.has(i-mark) || !userKeys.has(names[i]));
    step.pool = names[mark+(tag===47 ? 5 : tag===108 ? 2 : 1)];
    step.inputMint = key(from.mint);
    step.outputMint = key(to.mint);
    totals.set(src,(totals.get(src) || 0) + step.bps);
  }
  check(cursor === names.length && totals.size === nodes.size-1 &&
    [...totals.values()].every(x => x === 10000) && new Set(steps.map(s=>s.pool)).size === steps.length);
  const intermediate = nodes.size === 3 ? [...nodes.values()][2] : null;
  const via = intermediate ? key(intermediate.mint) : null;
  if (via) check(steps.every(s => s.inputMint === via || s.outputMint === via));
  return { ...info, input, output, via, bridge:!shared && intermediate };
}

// The only non-Jupiter instructions allowed are locally constructed. Never
// execute setup, cleanup, tips, budget or ancillary instructions from HTTP.
export function swapInstructions(payer, ix, priority) {
  const {input,output,amount,bridge} = decodeRoute(ix,payer);
  check(Number.isSafeInteger(priority) && priority >= 0 && priority <= MAX_PRIORITY);
  const list = [ComputeBudgetProgram.setComputeUnitLimit({units:UNITS})];
  if (priority) list.push(ComputeBudgetProgram.setComputeUnitPrice({microLamports:priority}));
  const native = (keys, op) => new TransactionInstruction({programId:TOKEN, keys, data:Buffer.from([op])});
  const write = pubkey => ({pubkey, isSigner:false, isWritable:true});
  if (input.mint.equals(WSOL)) {
    list.push(createAtaIx(payer,payer,WSOL,TOKEN),
      SystemProgram.transfer({fromPubkey:payer,toPubkey:input.account,lamports:amount}),
      native([write(input.account)],17));
  }
  if (bridge) list.push(createAtaIx(payer,payer,bridge.mint,bridge.program));
  list.push(createAtaIx(payer,payer,output.mint,output.program),ix);
  if (input.mint.equals(WSOL) || output.mint.equals(WSOL)) {
    list.push(native([write(ataOf(payer,WSOL,TOKEN)),write(payer),
      {pubkey:payer,isSigner:true,isWritable:false}],9));
  }
  return list;
}

export function readTables(keys, rows) {
  check(keys.length === rows.length && keys.length <= 4 && new Set(keys.map(key)).size === keys.length);
  return keys.map((address,i) => {
    const row = rows[i];
    check(row?.owner.equals(AddressLookupTableProgram.programId) && !row.executable && row.data.length <= 8248);
    const table = new AddressLookupTableAccount({ key:address, state:AddressLookupTableAccount.deserialize(row.data) });
    check(table.isActive());
    return table;
  });
}

// Wallets such as Phantom recompile a v0 message before signing (their own key
// and lookup-table order) and append Lighthouse guard instructions. Compare
// what each instruction calls: the program, each account (a static key or a
// table slot) with its signer and writable flags, and the data. Only trailing
// Lighthouse instructions may be added.
const LIGHTHOUSE = "L2TExMFKdjpN9kozasaurPirfHy9P8sbXoAN1qA3S95";
function calls(m) {
  const ids = m.staticAccountKeys.map(key), lookups = m.addressTableLookups;
  for (const l of lookups) ids.push(...l.writableIndexes.map(i=>key(l.accountKey)+"#"+i));
  for (const l of lookups) ids.push(...l.readonlyIndexes.map(i=>key(l.accountKey)+"#"+i));
  return m.compiledInstructions.map(ix=>[ids[ix.programIdIndex],
    ...ix.accountKeyIndexes.map(i=>ids[i]+":"+(+m.isAccountSigner(i))+(+m.isAccountWritable(i))),
    Buffer.from(ix.data).toString("hex")].join(" "));
}
export function sameCalls(reviewed, signed) {
  const a = calls(reviewed), b = calls(signed);
  while (b.length > a.length && b.at(-1).startsWith(LIGHTHOUSE+" ")) b.pop();
  return signed.header.numRequiredSignatures === 1 && signed.recentBlockhash === reviewed.recentBlockhash &&
    signed.staticAccountKeys[0].equals(reviewed.staticAccountKeys[0]) &&
    a.length === b.length && a.every((x,i)=>x === b[i]);
}

export function packet(payer, instructions, tables, recentBlockhash) {
  const message = new TransactionMessage({payerKey:payer,instructions,recentBlockhash}).compileToV0Message(tables);
  const tx = new VersionedTransaction(message);
  check(message.header.numRequiredSignatures === 1 && tx.serialize().length <= 1232);
  return tx;
}
