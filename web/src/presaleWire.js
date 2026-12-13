// Lean Launch mainnet releases. See Lean-Client/lean-launch at 5728a7a (v5)
// 3c52029 (wallet limits), 6f8f0a1 (scheduled SOL and USDC), f861cc0 (native v2).
// Native creator settings have separate program IDs and build hashes.
// No program, recipient or instruction from a URL.
import {Buffer} from "buffer";
import {PublicKey, SystemProgram, TransactionInstruction, TransactionMessage, VersionedTransaction} from "@solana/web3.js";

export const releases = new Map([
  ["FgaGBnR2mw3Yjqifmb78JXBpDXHH2FkxbCxutHBdx44N", 1, false, "9b2d5ff0a40747543fd9380296e3cb45cded508f801785404eb10b2d1b8d17c0", 61504],
  ["Hg6wmthzWZcsZAK2iq4kRSxYxVKLpyCgQGsfhbd3XLgd", 2, false, "be58b16362b15034f0a4074f912dc78ea515f6b10da5941ce5bcb5a7f761f4cd", 66944],
  ["C6ajA8V37cYSuDwxaiegExSAZ5CZNghs2ToXQwDLYFsj", 3, false, "e3b35b3a75470bad4724b370adc174881e33608768071b57c24c6e1085ef3028", 64224],
  ["3dpY9YvXzBcJSJyd5WVVZTuGb62JAx8jrzeEXh5gjzsx", 1, true, "4500ff8db0573a0e400fae2961ec4a8f567feaf654e575e2c5ec48ee94200f8d", 60400],
  ["8tuBuzJUJmZJoio3ABmb72hK3BqtiVwoVkZbaADjWQZk", 2, true, "64651b932f30a23f2447896231bee2390c4799eb3d0ba567e6789e09cbae1ce7", 65832],
  ["DgQE5a31dfH57LTQhQQqRSfbTtoeCdmGPw3cWPXBiQL7", 3, true, "16b0e03636eb113a8cf503b1703a6be7e1db602994b1401fef5f64ba158bfe38", 63120],
  ["AAkKydMUJ2yYQ2dp2Tog4rjFzFVUokvDeZCBgZC2XHBM", 1, false, "6a4b47d2820abeea3ad229e418f13f42ee68df11d352df5f53a3d73c788869a1", 68184, true],
  ["H8dEFBTsKrrSBcxUwi41XUKaMnm4DYvmTsinxtRX6xZe", 1, true, "aad54598bc4e766a93839184bb20fd17e164a8265afa4aaf3075a9177886006f", 64920, true],
  ["Dux8qZcmKKnuwZ2Jkvo9Q11Qzm9HLVopgmUzUiqDGX87", 2, false, "0e456244dccd0d51b3e2b385d8ebb920374b8a0e597d46ec4db1678fed324869", 73888, true],
  ["8KDmVqCoA5XdPvr47KvAuLNkKk5mBjAQ7PCrYRj5aas9", 2, true, "0fd66b9bcf3ed6696673fe08049dc58bee0ef71ab86020d2655fdf32acf98c72", 70608, true],
  ["72djvBXHUyKVocCWVBXY1FXheruWignF3tUD9NDVyWcV", 3, false, "d65ff14b37ccc002ac1ed3fb8e376147219cf84aaf64ea97c4b9cfcb15099886", 70904, true],
  ["2VVacvTkd2up2KryCvdzcv4PVgnVgqnF3ZFvYukR94Y7", 3, true, "3da2c7c3598d4760effdd5653644944b4a3f4c7977033a0c2e9accf43d9696cd", 67640, true],
  ["GCck9xGUuG2ywejB7KAcP6uxtosDe5rnJKw6vJyS8JaF", 4, false, "1f11983aca1dd5f5f9d6f37895419a503fbc12471bc2a3bd6c1ad9d36f618de8", 72304, true],
  ["5yWdcV6zERowB67UScWYwjSuv5UxXunZKccfEgHHuLi9", 4, true, "d06101af759c6aac282c214008d7aee7d1f8f2d49d662a50d6a8ed6b22412a5b", 69040, true],
  ["9B4bhHEJaPpV1YQNfuR7SrXN3TweugAso1t95wR8TXKH", 4, false, "51942d54e228dd26d8830c1903dcfc020640e790e160e7f380a2d62233c2ea61", 71192, true, true],
  ["CcTZirMgNUhuwqC8Z8MjUB1LiW6v7cgrUNym9mGvLuyP", 4, true, "33ab5cf42363ced85e0eb4e3f955463edf531f8361429c9340b8fc8c1f636319", 73112, true, true],
].map(([address,venue,capped,hash,size,scheduled=false,creator=false])=>[address,{venue,capped,hash,size,scheduled,creator}]));
export const USDC = new PublicKey("EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v");
export const spl = new PublicKey("TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA");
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

// Reconstruct the exact message for the original contributor. USDC uses the
// recorded sale authority's associated vault and the owner's canonical ATA.
export function receiptMessage({program,sale,receipt,owner,kind,mint,vault,token,create,usdc=false},recentBlockhash) {
  const release=releases.get(String(program));
  if(!release||(usdc&&!release.scheduled)||!["claim","refund"].includes(kind)||
    new Set([program,sale,receipt,owner].map(String)).size!==4)throw Error("Invalid receipt.");
  const all=[], fixed=[sale,receipt,owner].map(k=>meta(k,true));
  const [authority]=saleAuthority(sale,program);
  function destination(m,t,ensure){
    const to=ownToken(owner,m,t);
    if(ensure)all.push(ix(ata,[meta(owner,true,true),meta(to,true),meta(owner),meta(m),meta(SystemProgram.programId),meta(t)],1));
    return meta(to,true);
  }
  if(kind==="claim"){
    if(!token.equals(spl)&&!token.equals(extended))throw Error("Unexpected token program.");
    fixed.push(destination(mint,token,create),meta(vault,true),meta(mint),meta(authority),meta(token));
  }
  if(usdc){
    fixed.push(destination(USDC,spl,true),meta(ownToken(authority,USDC,spl),true),meta(USDC));
    if(kind==="refund")fixed.push(meta(authority));
    fixed.push(meta(spl));
  }
  all.push(ix(program,fixed,kind==="claim"?(usdc?6:5):(usdc?8:7)));
  return new TransactionMessage({payerKey:owner,recentBlockhash,instructions:all}).compileToV0Message();
}
export function receiptPacket(base64) {
  try {
    if(typeof base64!=="string"||base64.length>1400)return false;
    const bytes=Buffer.from(base64,"base64");
    if(bytes.toString("base64")!==base64||bytes[0]!==1||bytes[65]!==128)return false;
    const tx=VersionedTransaction.deserialize(bytes), m=tx.message;
    if(m.addressTableLookups.length||m.header.numRequiredSignatures!==1||m.compiledInstructions.length>3)return false;
    const last=m.compiledInstructions.at(-1), program=m.staticAccountKeys[last.programIdIndex];
    if(!releases.has(String(program))||last.data.length!==1||![5,6,7,8].includes(last.data[0]))return false;
    const [sale,receipt,owner,,vault,mint,,token]=last.accountKeyIndexes.map(i=>m.staticAccountKeys[i]);
    const usdc=last.data[0]===6||last.data[0]===8;
    const exact=receiptMessage({program,sale,receipt,owner,mint,vault,token,usdc,kind:last.data[0]>=7?"refund":"claim",
      create:m.compiledInstructions.length===(usdc?3:2)},m.recentBlockhash);
    return bytes.subarray(65).equals(Buffer.from(exact.serialize()));
  } catch { return false; }
}
export function receiptSimulation(params) {
  const [packet,o]=params;
  return params.length===2&&keysOnly(o,["commitment","encoding","sigVerify","replaceRecentBlockhash"])&&
    o.encoding==="base64"&&o.commitment==="confirmed"&&o.sigVerify===false&&o.replaceRecentBlockhash===true&&receiptPacket(packet);
}
