// The web and server directories deploy separately. web/test/v2relay.mjs
// checks that the release and layout constants match the read-only index.
// The legacy relay only handles v1.
// Verified on mainnet at deployment slot 480486410. Web clients also check
// program identity and bytes on chain. No runtime address override.
export const V2_ENABLED = true;
export const V2_PROGRAM = "E7t84KhzNoYonT5UmzYKPVvW3WJKazj2Q34A1fhiCDJs";
export const V2_BUILD_SHA256 = "487a7a9b77bdb4a2f12bea1482d107440af0ebce31aad5214338e36756d8e640";
export const V2_BUILD_SIZE = 44616;
export const V2_UPGRADE_AUTHORITY = "FPgQsNzM9kyPYP9bVM5513mDJNbqKGLkAtirSGC9h37F";
// MainnetBeta in solana-cluster-type, also checked by solana-verify.
export const V2_GENESIS = "5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d";
export const POOL_SIZE = 1024, POSITION_SIZE = 320;
export const POOL_MAGIC = "DkvLjahoKds", POSITION_MAGIC = "DkvLjb63pHP"; // LEANAMM2, LEANPOS2

const exact = (obj, names) => !!obj && typeof obj === "object" && !Array.isArray(obj) &&
  Object.keys(obj).every(k => names.includes(k));
const filterIs = (f,offset,bytes) => exact(f,["memcmp"]) && exact(f.memcmp,["offset","bytes","encoding"]) &&
  f.memcmp.offset === offset && f.memcmp.bytes === bytes && (f.memcmp.encoding ?? "base58") === "base58";
const mintKey = text => {
  if (typeof text !== "string" || !/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(text)) return false;
  const alphabet = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
  let n = 0n;
  for (const ch of text) n = n*58n + BigInt(alphabet.indexOf(ch));
  return n > 0n && Math.ceil(n.toString(16).length/2) + text.match(/^1*/)[0].length === 32;
};

// Only the exact pool and position filters emitted by v2accounts.js.
// A wallet may narrow position discovery to one NFT mint at offset 40.
export function v2AccountScan(params) {
  if (!V2_ENABLED || !Array.isArray(params) || params.length !== 2 || params[0] !== V2_PROGRAM) return false;
  const config = params[1];
  if (!exact(config,["encoding","commitment","filters"]) || config.encoding !== "base64" ||
      config.commitment !== "confirmed" || !Array.isArray(config.filters)) return false;
  const f = config.filters;
  if (!exact(f[0],["dataSize"])) return false;
  if (f[0].dataSize === POOL_SIZE) return f.length === 2 && filterIs(f[1],0,POOL_MAGIC);
  if (f[0].dataSize !== POSITION_SIZE || !filterIs(f[1],0,POSITION_MAGIC)) return false;
  const nft = f[2]?.memcmp?.bytes;
  return f.length === 2 || (f.length === 3 && mintKey(nft) && filterIs(f[2],40,nft));
}

// Ordinary page instructions. Direct hook swaps and the standalone launch
// mint are gated separately below. Protocol collection remains excluded.
export function v2PageCall(data, accounts, keyCount, signers) {
  if (!V2_ENABLED || accounts[0] !== 0 || accounts.some(i => i >= keyCount)) return false;
  const shape = (count,size,distinct=count) => accounts.length === count && data.length === size &&
    new Set(accounts.subarray(0,distinct)).size === distinct;
  const extraFree = data[data.length-2] === 0 && data[data.length-1] === 0;
  const signed = i => accounts[i] > 0 && accounts[i] < signers;
  switch (data[0]) {
    case 0: return shape(15,96,13) && signed(1) && signed(7) && accounts[1] !== accounts[7] &&
      data[2] <= 3 && data[3] <= 2 && data[4] <= 2 && data[5] <= 1 && !data[6] && !data[7];
    case 1: case 2: return shape(13,27,12) && extraFree;
    case 3: return shape(11,20,10) && data[1] <= 1 && extraFree &&
      data.readBigUInt64LE(2) > 0n && data.readBigUInt64LE(10) > 0n;
    case 4: return shape(13,3,12) && extraFree;
    case 5: return shape(4,49);
    case 7: return shape(13,35,12) && extraFree;
    case 8: return shape(7,1) && signed(3);
    default: return false;
  }
}

export function v2Frame(b, signatures, keys, end) {
  if (!V2_ENABLED || b.length > 1232 || signatures < 1 || signatures > 3 ||
      b[0] !== signatures || signatures > keys) return false;
  const header = 1 + signatures*64;
  if (b[header] === signatures) return end === b.length;
  // Wallets may recompile as v0. The current page needs no lookup table.
  return b[header] === 0x80 && b[header+1] === signatures && end+1 === b.length && b[end] === 0;
}

// These additional shapes have stricter whole-message policies than
// ordinary AMM calls. No lookup tables, extra signers or unrelated calls.
// Both deployment roots supply Node's createHash. The browser has no relay.
const SYS = "11111111111111111111111111111111";
const SPL = "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA";
const T22 = "TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb";
const ASSOC = "ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL";
const META = "metaqbxxUerdq28cj1RbAWkYQm3ybzjb6a8bt518x1s";
const COMPUTE = "ComputeBudget111111111111111111111111111111";
// A quote can be any classic SPL mint. The browser verifies the mint and
// authority snapshot before signing. Bind the same read-only key to all
// canonical ATAs and the pool here. A quote deposit must be exactly zero.
const launchQuote=name=>!!name && ![SYS,SPL,T22,ASSOC,META,COMPUTE,V2_PROGRAM].includes(name);
const SOL = "So11111111111111111111111111111111111111112";
const valid = ok => { if (!ok) throw Error("Unsupported transaction"); };

function address(bytes) {
  const alphabet = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
  let n=BigInt("0x"+bytes.toString("hex")), text="";
  while (n) { text=alphabet[Number(n%58n)]+text; n/=58n; }
  for (const byte of bytes) { if (byte) break; text="1"+text; }
  return text;
}

// A program address must lie off the Ed25519 curve. Test whether the
// compressed y-coordinate yields an x using Euler's criterion. Multiplying
// by the denominator instead of dividing has the same quadratic character.
function onCurve(key) {
  const p=(1n<<255n)-19n, d=37095705934669439343138083508754565189542113879843219016388785533085940283555n;
  const y=BigInt("0x"+Buffer.from(key).reverse().toString("hex")) & ((1n<<255n)-1n);
  if (y>=p) return false;
  const yy=y*y%p;
  let x=(yy+p-1n)*(d*yy+1n)%p, result=1n;
  if (!x) return !(key[31]&128);
  for (let e=(p-1n)/2n; e; e>>=1n) {
    if (e&1n) result=result*x%p;
    x=x*x%p;
  }
  return result===1n;
}
function canonical(createHash,program,seeds,candidate) {
  for (let bump=255; bump>0; bump--) {
    const hash=createHash("sha256");
    for (const seed of seeds) hash.update(seed);
    const key=hash.update(Buffer.from([bump])).update(program).update("ProgramDerivedAddress").digest();
    if (!onCurve(key)) return key.equals(candidate);
  }
  return false;
}

function pagePacket(bytes,signers,createHash,simulation=false) {
  valid(V2_ENABLED && bytes.length<=1232 && bytes[0]===signers);
  let at=1+64*signers;
  if (simulation) valid(!bytes.subarray(1,at).some(Boolean));
  const v0=bytes[at]===128;
  if (v0) at++;
  valid(bytes[at++]===signers && bytes[at++]===0);
  const ro=bytes[at++], count=bytes[at++];
  valid(count>=signers && count<=34 && ro<=count-signers);
  function read(n) {
    valid(Number.isInteger(n) && at+n<=bytes.length);
    at+=n;
    return bytes.subarray(at-n,at);
  }
  const keys=Array.from({length:count},()=>read(32)), names=keys.map(address);
  valid(new Set(names).size===count);
  const hash=read(32);
  if (simulation) valid(!v0 && !hash.some(Boolean));
  const n=bytes[at++];
  valid(n>=3 && n<=(signers===3 ? 12 : 9));
  const writable=i=>i<count-ro, used=new Set(), instructions=[];
  for (let i=0; i<n; i++) {
    const p=bytes[at++], indexes=[...read(bytes[at++])];
    valid(p<count && !writable(p) && indexes.every(j=>j<count));
    for (const j of [p,...indexes]) used.add(j);
    let length=bytes[at++];
    if (length>=128) {
      const high=bytes[at++];
      valid(high>0 && high<=2);
      length=length-128+high*128;
    }
    instructions.push({p,id:names[p],a:indexes,d:read(length)});
  }
  valid(used.size===count && (v0 ? at+1===bytes.length && bytes[at]===0 : at===bytes.length));
  if (signers!==3 || instructions[0].id===COMPUTE) {
    const limit=instructions.shift();
    valid(limit.id===COMPUTE && !limit.a.length && limit.d.length===5 && limit.d[0]===2 &&
      limit.d.readUInt32LE(1)===(signers===3 ? 650000 : 300000));
  }
  if (instructions[0].id===COMPUTE) {
    const price=instructions.shift();
    valid(!price.a.length && price.d.length===9 && price.d[0]===3 &&
      price.d.readBigUInt64LE(1)>0n && price.d.readBigUInt64LE(1)<=BigInt(Number.MAX_SAFE_INTEGER));
  }
  return decodedPacket(keys,names,writable,instructions,createHash);
}

function decodedPacket(keys,names,writable,instructions,createHash) {
  function ata(ix,account,mint,token,owner=0) {
    const {id,p,a,d}=ix;
    valid(id===ASSOC && d.length===1 && d[0]===1 && a.length===6 && a[0]===0 && a[1]===account &&
      a[2]===owner && a[3]===mint && names[a[4]]===SYS && a[5]===token && !writable(a[4]) &&
      canonical(createHash,keys[p],[keys[owner],keys[token],keys[mint]],keys[account]));
  }
  return {keys,names,writable,instructions,ata};
}

function metadataText(d) {
  valid(d[0]===33);
  let at=1;
  for (const limit of [32,10,200]) {
    const length=d.readUInt32LE(at);
    at+=4;
    valid(length>0 && length<=limit && at+length<=d.length);
    const field=d.subarray(at,at+length), text=field.toString("utf8");
    valid(text.trim() && Buffer.from(text).equals(field) && !/[\x00-\x1f\x7f]/.test(text));
    if (limit===200) valid(/^https:\/\/[^\s]+$/.test(text));
    at+=length;
  }
  // No royalties, creators, collection, uses, mutability or collection details.
  valid(at+7===d.length && !d.subarray(at).some(Boolean));
}

// Both the compatibility setup and the single-transaction launch use the
// same fixed SPL mint, immutable metadata and creator token accounts.
function checkMintSetup({keys,names,writable,instructions,ata},createHash,single) {
  valid(instructions.length===5 && names.length===(single ? 18 : 11));
  const [create,init,meta,recipient,quote]=instructions;
  const asset=create.a[1];
  valid(asset>0 && asset<(single ? 4 : 2));
  const token=init.p, supply=recipient.a[1], pricing=quote.a[3], deposit=quote.a[1], metadata=meta.a[0];
  valid(launchQuote(names[pricing]) && !writable(pricing) && [metadata,supply,deposit].every(writable) &&
    new Set([0,asset,metadata,supply,deposit]).size===5);
  valid(create.id===SYS && create.a.length===2 && create.a[0]===0 && create.a[1]===asset &&
    create.d.length===52 && !create.d.readUInt32LE(0) && create.d.readBigUInt64LE(4)>0n &&
    create.d.readBigUInt64LE(4)<=BigInt(Number.MAX_SAFE_INTEGER) && create.d.readBigUInt64LE(12)===82n &&
    create.d.subarray(20).equals(keys[token]));
  valid(init.id===SPL && init.a.length===1 && init.a[0]===asset && init.d.length===35 &&
    init.d[0]===20 && init.d[1]===6 && init.d.subarray(2,34).equals(keys[0]) && !init.d[34]);
  valid(meta.id===META && meta.a.length===6 && meta.a[1]===asset && meta.a.slice(2,5).every(i=>!i) &&
    meta.a[5]===create.p);
  metadataText(meta.d);
  valid(canonical(createHash,keys[meta.p],["metadata",keys[meta.p],keys[asset]],keys[metadata]));
  ata(recipient,supply,asset,token);
  ata(quote,deposit,pricing,token);
  return {asset,supply,deposit,metadata,pricing};
}

function checkLaunchPool({keys,names,writable,instructions,ata},createHash,single) {
  valid(instructions.length===10 || instructions.length===11);
  const [mint,revoke,pool,position,seed,init,receipt,left,right,open,lock]=instructions;
  const {a,d}=open;
  valid(open.id===V2_PROGRAM && d[0]===0 && v2PageCall(d,Buffer.from(a),names.length,single ? 4 : 3));
  const [payer,market,authority,asset,quote,va,vb,pos,nft,owned,source,quoteAccount,token]=a;
  valid(payer===0 && launchQuote(names[quote]) && names[token]===SPL && a[13]===token && a[14]===token &&
    [authority,quote,token].every(i=>!writable(i)) &&
    [payer,market,asset,va,vb,pos,nft,owned,source,quoteAccount].every(writable));
  const cliff=d.readBigUInt64LE(8), periods=d.readBigUInt64LE(16), interval=d.readBigUInt64LE(24);
  const drop=d.readBigUInt64LE(32), minted=d.readBigUInt64LE(64), x=minted+d.readBigUInt64LE(48), y=d.readBigUInt64LE(56);
  const u64=1n<<64n;
  valid(d[2]===2 && d[3]===1 && !d.subarray(5,8).some(Boolean) &&
    cliff>=500000n && cliff<=890000000n && minted>0n && x<u64 && y>0n && !d.subarray(72).some(Boolean));
  valid(d[4]===0 ? !(periods || interval || drop) :
    d[4]===1 && periods>0n && periods<=65535n && interval>0n && drop>0n &&
    interval*periods<u64 && drop*periods<=cliff-500000n);
  const root=n=>{ let k=n; for (let t=(k+1n)/2n; t<k; t=(k+n/k)/2n) k=t; return k; };
  const total=x*y<u64 ? root(x*y) : root(x)*root(y);
  valid(total>=1000n);
  const match=(ix,program,accounts)=>ix.id===program && ix.a.length===accounts.length &&
    accounts.every((k,i)=>ix.a[i]===k);
  valid(match(mint,SPL,[asset,source,payer]) && mint.d.length===9 && mint.d[0]===7 &&
    mint.d.readBigUInt64LE(1)===d.readBigUInt64LE(64));
  valid(match(revoke,SPL,[asset,payer]) && revoke.d.equals(Buffer.from([6,0,0])));
  for (const [ix,index,size] of [[pool,market,1024n],[position,pos,320n]]) {
    valid(match(ix,SYS,[payer,index]) && ix.d.length===52 && !ix.d.readUInt32LE(0) &&
      ix.d.readBigUInt64LE(4)>0n && ix.d.readBigUInt64LE(4)<=BigInt(Number.MAX_SAFE_INTEGER) &&
      ix.d.readBigUInt64LE(12)===size && ix.d.subarray(20).equals(keys[open.p]));
  }
  valid(match(seed,SYS,[payer,nft,pos]) && seed.d.length===95 && seed.d.readUInt32LE(0)===3 &&
    seed.d.subarray(4,36).equals(keys[pos]) && seed.d.readBigUInt64LE(36)===3n &&
    seed.d.subarray(44,47).equals(Buffer.from("nft")) && seed.d.readBigUInt64LE(47)>0n &&
    seed.d.readBigUInt64LE(47)<=BigInt(Number.MAX_SAFE_INTEGER) &&
    seed.d.readBigUInt64LE(55)===82n && seed.d.subarray(63).equals(keys[token]));
  valid(createHash("sha256").update(keys[pos]).update("nft").update(keys[token]).digest().equals(keys[nft]));
  valid(match(init,SPL,[nft]) && init.d.length===35 && init.d[0]===20 && !init.d[1] &&
    init.d.subarray(2,34).equals(keys[authority]) && !init.d[34]);
  valid(createHash("sha256").update("auth").update(keys[market]).update(d.subarray(1,2))
    .update(keys[open.p]).update("ProgramDerivedAddress").digest().equals(keys[authority]) &&
    !onCurve(keys[authority]));
  ata(receipt,owned,nft,token);
  ata(left,va,asset,token,authority);
  ata(right,vb,quote,token,authority);
  for (const [mint,account] of [[asset,source],[quote,quoteAccount]]) {
    valid(canonical(createHash,keys[receipt.p],[keys[payer],keys[token],keys[mint]],keys[account]));
  }
  if (!single) valid(!!lock===!names.includes(COMPUTE));
  if (lock) {
    valid(match(lock,V2_PROGRAM,[payer,market,pos,owned]) && lock.d.length===49 && lock.d[0]===5 &&
      lock.d.readBigUInt64LE(1)===total && !lock.d.subarray(9).some(Boolean));
  }
  return {asset,market,va,vb,pos,nft,owned,source,quote,quoteAccount};
}

// Legacy compatibility flow. The initial mint stays empty until the second
// packet atomically issues, revokes, deposits and optionally locks everything.
export function v2LaunchPacket(bytes,createHash) {
  try {
    checkMintSetup(pagePacket(bytes,2,createHash),createHash,false);
    return true;
  } catch { return false; }
}

export function v2AtomicLaunch(bytes,createHash) {
  try {
    checkLaunchPool(pagePacket(bytes,3,createHash),createHash,false);
    return true;
  } catch { return false; }
}

// Solana v1 (SIMD-0385), scoped to atomicLaunchTx in v2launch.js. The
// versioned message starts at byte zero. Four signatures follow its payload.
export function v2LaunchV1(bytes,createHash,verifySignature,addresses=null) {
  try {
    valid(V2_ENABLED && bytes.length<=4096 && bytes[0]===129 && bytes[1]===4 &&
      bytes[2]===0 && bytes[3]===7 && bytes.readUInt32LE(4)===15 &&
      (bytes[40]===15 || bytes[40]===16) && bytes[41]===18);
    let at=42;
    const end=bytes.length-4*64;
    const read=n=>{
      valid(at+n<=end);
      at+=n;
      return bytes.subarray(at-n,at);
    };
    const keys=Array.from({length:18},()=>read(32)), names=keys.map(address);
    valid(new Set(names).size===keys.length);
    const writable=i=>i<11;
    const cfg=read(16);
    valid(cfg.readBigUInt64LE(0)<=BigInt(Number.MAX_SAFE_INTEGER) &&
      cfg.readUInt32LE(8)===600000 && cfg.readUInt32LE(12)===64*1024*1024);
    const headers=Array.from({length:bytes[40]},()=>read(4));
    const used=new Set(), instructions=headers.map(h=>{
      const p=h[0], a=[...read(h[1])], d=read(h.readUInt16LE(2));
      valid(!writable(p) && p<keys.length && a.every(i=>i<keys.length));
      for (const i of [p,...a]) used.add(i);
      return {p,id:names[p],a,d};
    });
    valid(used.size===keys.length && at===end);
    const packet=decodedPacket(keys,names,writable,instructions,createHash);
    const setup=checkMintSetup({...packet,instructions:instructions.slice(0,5)},createHash,true);
    const pool=checkLaunchPool({...packet,instructions:instructions.slice(5)},createHash,true);
    const {asset,market,va,vb,pos,nft,owned,source,quote,quoteAccount}=pool;
    valid(setup.asset===asset && setup.supply===source && setup.pricing===quote && setup.deposit===quoteAccount);
    if (addresses) {
      valid(!bytes.subarray(8,40).some(Boolean) && !bytes.subarray(end).some(Boolean));
      valid([asset,market,va,vb,pos,nft,owned,source,setup.metadata].every((id,i)=>addresses[i]===names[id]));
    } else {
      valid(bytes.subarray(8,40).some(Boolean));
      for (let i=0; i<4; i++) {
        const key=Buffer.concat([Buffer.from("302a300506032b6570032100","hex"),keys[i]]);
        valid(verifySignature(null,bytes.subarray(0,end),{key,format:"der",type:"spki"},
          bytes.subarray(end+i*64,end+(i+1)*64)));
      }
    }
    return true;
  } catch { return false; }
}

// Only one direct non-native swap with a verified ATA setup, static accounts,
// one signer, and the hook program and canonical validation PDA at each tail.
// The client additionally checks hook ownership and simulated state changes.
export function v2HookPacket(bytes,createHash,addresses=null) {
  try {
    const {keys,names,writable,instructions,ata}=pagePacket(bytes,1,createHash,!!addresses);
    valid(instructions.length===2);
    const [setup,{id,a,d}]=instructions;
    valid(id===V2_PROGRAM && d.length===20 && d[0]===3 && d[1]<=1 &&
      d.readBigUInt64LE(2)>0n && d.readBigUInt64LE(10)>0n && d[18]+d[19]>0 &&
      a.length===11+d[18]+d[19] && a[0]===0 && new Set(a.slice(0,10)).size===10);
    valid([0,1,5,6,7,8].every(i=>writable(a[i])) && [2,3,4,9,10].every(i=>!writable(a[i])) &&
      [9,10].every(i=>[SPL,T22].includes(names[a[i]])) &&
      [3,4].every(i=>names[a[i]]!==SOL));
    const reserved=new Set([V2_PROGRAM,SPL,T22,SYS,ASSOC,COMPUTE,META]);
    valid(a.slice(0,9).every(i=>!reserved.has(names[i])));
    ata(setup,a[8],a[4],a[10]);
    valid(canonical(createHash,keys[setup.p],[keys[0],keys[a[9]],keys[a[3]]],keys[a[7]]));
    const used=new Set(a.slice(0,11)), programs=new Set();
    let at=11;
    for (let i=0; i<2; i++) {
      const n=d[18+i];
      if (!n) continue;
      valid(n>=2 && n<=8 && names[a[9+i]]===T22);
      const program=a[at+n-2], list=a[at+n-1];
      valid(!writable(program) && !writable(list) && !used.has(program) && !reserved.has(names[program]));
      programs.add(program);
      for (const j of [...a.slice(at,at+n-2),list]) {
        valid(!used.has(j) && !programs.has(j) && !reserved.has(names[j]) && !onCurve(keys[j]));
        used.add(j);
      }
      valid(canonical(createHash,keys[program],["extra-account-metas",keys[a[3+i]]],keys[list]));
      at+=n;
    }
    if (addresses) valid([1,5,6,7,8].every((k,i)=>names[a[k]]===addresses[i]));
    return true;
  } catch { return false; }
}

export function v2Simulation(params,createHash) {
  if (!V2_ENABLED || !Array.isArray(params) || params.length!==2) return false;
  const [raw,c]=params;
  if (typeof raw!=="string" || raw.length>5464 ||
      !exact(c,["encoding","sigVerify","replaceRecentBlockhash","commitment","minContextSlot","accounts"]) ||
      c.encoding!=="base64" || c.sigVerify!==false || c.replaceRecentBlockhash!==true ||
      c.commitment!=="confirmed" || !exact(c.accounts,["encoding","addresses"]) ||
      c.accounts.encoding!=="base64" || !Array.isArray(c.accounts.addresses)) return false;
  const wire=Buffer.from(raw,"base64");
  if (wire.toString("base64")!==raw) return false;
  const selected=c.accounts.addresses;
  if (wire[0]===129) return c.minContextSlot===undefined && selected.length===9 &&
    v2LaunchV1(wire,createHash,null,selected);
  return selected.length===5 && Number.isSafeInteger(c.minContextSlot) && c.minContextSlot>=0 &&
    v2HookPacket(wire,createHash,selected);
}
