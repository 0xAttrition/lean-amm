// Lean Launch mainnet releases. See Lean-Client/lean-launch at 5728a7a (v5)
// and 3c52029 (wallet limits). No program, recipient or instruction from a URL.
import {Buffer} from "buffer";
import {PublicKey, SystemProgram, TransactionInstruction, TransactionMessage, VersionedTransaction} from "@solana/web3.js";

export const releases = new Map([
  ["FgaGBnR2mw3Yjqifmb78JXBpDXHH2FkxbCxutHBdx44N", 1, false, "9b2d5ff0a40747543fd9380296e3cb45cded508f801785404eb10b2d1b8d17c0", 61504],
  ["Hg6wmthzWZcsZAK2iq4kRSxYxVKLpyCgQGsfhbd3XLgd", 2, false, "be58b16362b15034f0a4074f912dc78ea515f6b10da5941ce5bcb5a7f761f4cd", 66944],
  ["C6ajA8V37cYSuDwxaiegExSAZ5CZNghs2ToXQwDLYFsj", 3, false, "e3b35b3a75470bad4724b370adc174881e33608768071b57c24c6e1085ef3028", 64224],
  ["3dpY9YvXzBcJSJyd5WVVZTuGb62JAx8jrzeEXh5gjzsx", 1, true, "4500ff8db0573a0e400fae2961ec4a8f567feaf654e575e2c5ec48ee94200f8d", 60400],
  ["8tuBuzJUJmZJoio3ABmb72hK3BqtiVwoVkZbaADjWQZk", 2, true, "64651b932f30a23f2447896231bee2390c4799eb3d0ba567e6789e09cbae1ce7", 65832],
  ["DgQE5a31dfH57LTQhQQqRSfbTtoeCdmGPw3cWPXBiQL7", 3, true, "16b0e03636eb113a8cf503b1703a6be7e1db602994b1401fef5f64ba158bfe38", 63120]
].map(([address,venue,capped,hash,size])=>[address,{venue,capped,hash,size}]));
const spl = new PublicKey("TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA");
const extended = new PublicKey("TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb");
const ata = new PublicKey("ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL");
const keysOnly=(x,allowed)=>x && Object.keys(x).every(k=>allowed.includes(k));
const pk = x => new PublicKey(x);
const meta=(pubkey,isWritable=false,isSigner=false)=>({pubkey,isWritable,isSigner});
const ix=(programId,keys,tag)=>new TransactionInstruction({programId,keys,data:Buffer.from([tag])});
export function receiptScan([program,opts,...rest]){
  if(rest.length||!releases.has(program)||!keysOnly(opts,["commitment","encoding","filters"])||
      opts.encoding!=="base64"||opts.commitment!=="finalized"||!Array.isArray(opts.filters)||opts.filters.length!==2)return false;
  const [s,m]=opts.filters, f=m?.memcmp;
  if(!keysOnly(s,["dataSize"])||!keysOnly(m,["memcmp"])||!keysOnly(f,["offset","encoding","bytes"])||
     (f.encoding!==undefined&&f.encoding!=="base58")||
     !(s.dataSize===80&&f.offset===40||s.dataSize===744&&f.offset===112))return false;
  try{return typeof f.bytes==="string"&&f.bytes.length<=44&&pk(f.bytes).toBase58()===f.bytes&&
    !pk(f.bytes).equals(SystemProgram.programId);}catch{return false;}
}
export const saleAuthority=(sale,program)=>PublicKey.findProgramAddressSync([Buffer.from("auth"),sale.toBytes()],program);
export const ownToken=(owner,mint,token)=>PublicKey.findProgramAddressSync([owner.toBytes(),token.toBytes(),mint.toBytes()],ata)[0];

// Only refund a SOL receipt to its contributor or deliver purchased tokens to
// the payer's canonical account. Never permit an arbitrary extra instruction.
export function receiptMessage({program,sale,receipt,owner,kind,mint,vault,token,create},recentBlockhash) {
  if(!releases.has(String(program))||!["claim","refund"].includes(kind)||
    new Set([program,sale,receipt,owner].map(String)).size!==4)throw Error("Invalid receipt.");
  const all=[], fixed=[sale,receipt,owner].map(k=>meta(k,true));
  if(kind==="refund")all.push(ix(program,fixed,7));
  else {
    if(!token.equals(spl)&&!token.equals(extended))throw Error("Unexpected token program.");
    const to=ownToken(owner,mint,token), [authority]=saleAuthority(sale,program);
    if(create)all.push(ix(ata,[meta(owner,true,true),meta(to,true),meta(owner),meta(mint),meta(SystemProgram.programId),meta(token)],1));
    all.push(ix(program,[...fixed,meta(to,true),meta(vault,true),meta(mint),meta(authority),meta(token)],5));
  }
  return new TransactionMessage({payerKey:owner,recentBlockhash,instructions:all}).compileToV0Message();
}
export function receiptPacket(base64) {
  try {
    if(typeof base64!=="string"||base64.length>1400)return false;
    const bytes=Buffer.from(base64,"base64");
    if(bytes.toString("base64")!==base64||bytes[0]!==1||bytes[65]!==128)return false;
    const tx=VersionedTransaction.deserialize(bytes), m=tx.message;
    if(m.addressTableLookups.length||m.header.numRequiredSignatures!==1||m.compiledInstructions.length>2)return false;
    const last=m.compiledInstructions.at(-1), program=m.staticAccountKeys[last.programIdIndex];
    if(!releases.has(String(program))||last.data.length!==1||![5,7].includes(last.data[0]))return false;
    const [sale,receipt,owner,,vault,mint,,token]=last.accountKeyIndexes.map(i=>m.staticAccountKeys[i]);
    const exact=receiptMessage({program,sale,receipt,owner,mint,vault,token,kind:last.data[0]===7?"refund":"claim",
      create:m.compiledInstructions.length===2},m.recentBlockhash);
    return bytes.subarray(65).equals(Buffer.from(exact.serialize()));
  } catch { return false; }
}
export function receiptSimulation(params) {
  const [packet,o]=params;
  return params.length===2&&keysOnly(o,["commitment","encoding","sigVerify","replaceRecentBlockhash"])&&
    o.encoding==="base64"&&o.commitment==="confirmed"&&o.sigVerify===false&&o.replaceRecentBlockhash===true&&receiptPacket(packet);
}
