// Run with the matching executable at build/lean_amm_v2.so. The fixture wraps
// that exact ELF in loader headers without contacting a node or a wallet.
import { existsSync, readFileSync } from "node:fs";
import assert from "node:assert/strict";
import { PublicKey } from "@solana/web3.js";
import { verifyDeployment } from "../src/v2client.js";
import { readDeployment } from "../src/v2verify.js";
import {
  V2_ENABLED, V2_PROGRAM, V2_UPGRADE_AUTHORITY, V2_BUILD_SIZE, V2_BUILD_SHA256, V2_GENESIS,
} from "../src/v2deployment.js";

const path=process.env.LEAN_AMM_V2_TEST_ELF || new URL("../../build/lean_amm_v2.so",import.meta.url);
assert(existsSync(path),"Build lean_amm_v2.so first. See https://proofs.leanclient.app/amm-v2#replay");
const elf = readFileSync(path);
assert.equal(elf.length,V2_BUILD_SIZE);
const loader = new PublicKey("BPFLoaderUpgradeab1e11111111111111111111111");
const program = new PublicKey(V2_PROGRAM);
const authority = new PublicKey(V2_UPGRADE_AUTHORITY);
const [address] = PublicKey.findProgramAddressSync([program.toBuffer()],loader);
function fixture(extraBytes=0) {
  const p={owner:loader,executable:true,data:Buffer.alloc(36)};
  const d={owner:loader,executable:false,data:Buffer.alloc(45+elf.length+extraBytes)};
  p.data.writeUInt32LE(2,0);
  address.toBuffer().copy(p.data,4);
  d.data.writeUInt32LE(3,0);
  d.data.writeBigUInt64LE(123456789n,4);
  d.data[12]=1;
  authority.toBuffer().copy(d.data,13);
  elf.copy(d.data,45);
  let reads=0;
  const connection={
    getGenesisHash:async()=>{reads++;return V2_GENESIS;},
    async getMultipleAccountsInfo(keys,commitment) {
      reads++;
      assert.deepEqual(keys,[program,address]);
      assert.equal(commitment,"finalized");
      return [p,d];
    },
  };
  return {p,d,connection,reads:()=>reads};
}
const configured=fixture(elf.length);
if (V2_ENABLED) {
  const known=await verifyDeployment(configured.connection);
  assert.equal(known.allocated,89232);
  assert.equal(known.sha256,V2_BUILD_SHA256);
  assert.equal(configured.reads(),2);
} else {
  await assert.rejects(()=>verifyDeployment(configured.connection),/disabled/);
  assert.equal(configured.reads(),0);
}
for (const extra of [0,elf.length]) {
  for (const state of ["upgradeable","frozen","cleared"]) {
    const sample=fixture(extra);
    const frozen=state!=="upgradeable";
    if (frozen) sample.d.data[12]=0;
    if (state==="cleared") sample.d.data.fill(0,13,45);
    assert.deepEqual(await readDeployment(sample.connection),{
      program,programData:address,authority:frozen?null:authority,frozen,slot:123456789n,
      sha256:V2_BUILD_SHA256,size:elf.length,allocated:elf.length+extra,
    });
    assert.equal(sample.reads(),2);
  }
}
const wrongNetwork=fixture();
wrongNetwork.connection.getGenesisHash=async()=>"different-cluster";
await assert.rejects(()=>readDeployment(wrongNetwork.connection),/mainnet/);
assert.equal(wrongNetwork.reads(),0);
const badReads=fixture();
badReads.connection.getMultipleAccountsInfo=async()=>{throw Error("provider reported private details");};
await assert.rejects(()=>readDeployment(badReads.connection),/^Error: Cannot read the finalized AMM v2 program$/);
for (const [mutate,problem] of [
  [({p})=>p.owner=PublicKey.default,/loader/],
  [({p})=>p.executable=false,/loader/],
  [({p})=>p.data[0]=3,/different program data/],
  [({p})=>p.data[5]^=1,/different program data/],
  [({d})=>d.owner=PublicKey.default,/allocation/],
  [({d})=>d.executable=true,/allocation/],
  [({d})=>d.data[0]=2,/status/],
  [({d})=>d.data[12]=2,/status/],
  [({d})=>d.data[12]=255,/status/],
  [({d})=>d.data.writeBigUInt64LE(0n,4),/deployment slot/],
  [({d})=>d.data.writeBigUInt64LE(1n<<63n,4),/deployment slot/],
  [({d})=>d.data[45]^=1,/pinned build/],
  [({d})=>d.data[d.data.length-1]=1,/Unexpected code/],
  [({d})=>d.data=d.data.subarray(0,d.data.length-1),/allocation/],
  [({d})=>d.data=d.data.subarray(0,44+V2_BUILD_SIZE),/allocation/],
]) {
  for (const flag of [0,1]) {
    const sample=fixture(elf.length);
    sample.d.data[12]=flag;
    mutate(sample);
    await assert.rejects(()=>readDeployment(sample.connection),problem);
  }
}
for (const mutate of [b=>b[13]^=1,b=>b.fill(0,13,45)]) {
  const sample=fixture();
  mutate(sample.d.data);
  await assert.rejects(()=>readDeployment(sample.connection),/authority/);
}
console.log("V2 deployment gate, loader, authority, genesis, size, padding and build SHA-256 passed");
