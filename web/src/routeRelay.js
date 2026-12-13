// Server-only. Resolve lookup tables through our own confirmed reader and
// accept only a complete, canonical page-built v0 Jupiter transaction.
import { verify } from "node:crypto";
import { PublicKey, TransactionMessage, VersionedTransaction } from "@solana/web3.js";
import { check, decodeRoute, JUPITER, packet, readTables, sameCalls, swapInstructions } from "./routePacket.js";

const exact = (obj,fields) => obj && Object.keys(obj).length === fields.length &&
  fields.every(k => Object.hasOwn(obj,k));

export async function jupiterPacket(params, simulation, read) {
  try {
    check(Array.isArray(params) && params.length === 2);
    const [encoded,options] = params;
    check(typeof encoded === "string" && encoded.length <= 1644 && options.encoding === "base64");
    const bytes = Buffer.from(encoded,"base64");
    check(bytes.length <= 1232 && bytes[0] === 1 && bytes[65] === 128 && bytes.toString("base64") === encoded);
    const {message:m,signatures} = VersionedTransaction.deserialize(bytes);
    const payer = m.staticAccountKeys[0];
    check(m.header.numRequiredSignatures === 1 && m.header.numReadonlySignedAccounts === 0 &&
      m.addressTableLookups.length <= 4 && m.compiledInstructions.length <= 13 &&
      m.compiledInstructions.filter(i=>m.staticAccountKeys[i.programIdIndex]?.equals(JUPITER)).length === 1);
    if (simulation) {
      check(exact(options,["encoding","commitment","replaceRecentBlockhash","sigVerify","accounts"]) &&
        options.commitment === "confirmed" && options.replaceRecentBlockhash === true && options.sigVerify === false &&
        exact(options.accounts,["encoding","addresses"]) && options.accounts.encoding === "base64" &&
        Array.isArray(options.accounts.addresses) && m.recentBlockhash === PublicKey.default.toBase58() &&
        !signatures[0].some(Boolean));
    } else {
      const prefix = Buffer.from("302a300506032b6570032100","hex");
      check(m.recentBlockhash !== PublicKey.default.toBase58() && verify(null,bytes.subarray(65),{
        key:Buffer.concat([prefix,payer.toBuffer()]),format:"der",type:"spki",
      },signatures[0]));
    }
    const addresses = m.addressTableLookups.map(a=>a.accountKey);
    const rows = addresses.length ? await read(addresses.map(x=>x.toBase58())) : [];
    const tables = readTables(addresses,rows.map(row => {
      check(row && row.data[1] === "base64" && row.data[0].length <= 11000);
      return {owner:new PublicKey(row.owner),executable:row.executable,data:Buffer.from(row.data[0],"base64")};
    }));
    const {instructions} = TransactionMessage.decompile(m,{addressLookupTableAccounts:tables});
    const swap = instructions.find(i=>i.programId.equals(JUPITER));
    const {input,output,bridge,slip} = decodeRoute(swap,payer);
    check(slip === 0);
    const priority = instructions[1].data[0] === 3 ? Number(instructions[1].data.readBigUInt64LE(1)) : 0;
    const built = packet(payer,swapInstructions(payer,swap,priority),tables,m.recentBlockhash);
    check(bytes.subarray(65).equals(Buffer.from(built.message.serialize())) || (!simulation && sameCalls(built.message,m)));
    if (simulation) {
      const approved = [payer,input.account,output.account];
      if (bridge) approved.push(bridge.account);
      const list = options.accounts.addresses;
      check(list.length === approved.length && approved.every((k,i)=>k.toBase58() === list[i]));
    }
    return true;
  } catch { return false; }
}
