// Check the same pinned release before and after removal of upgrade authority.
// Repeat the finalized read before asking the wallet to sign.
import { PublicKey } from "@solana/web3.js";
import { Buffer } from "buffer";
import { V2_PROGRAM, V2_BUILD_SIZE, V2_BUILD_SHA256, V2_UPGRADE_AUTHORITY, V2_GENESIS } from "./v2deployment.js";

const loader = new PublicKey("BPFLoaderUpgradeab1e11111111111111111111111");
const check = (ok, reason) => { if (!ok) throw Error(reason); };

// A read-only attestation for the pinned ID. The public wallet adapter
// additionally enforces the release flag before making any connection.
export async function readDeployment(connection) {
  const program = new PublicKey(V2_PROGRAM);
  const [programData] = PublicKey.findProgramAddressSync([program.toBuffer()], loader);
  let genesis, accounts;
  try { genesis = await connection.getGenesisHash(); }
  catch { throw Error("Cannot confirm the Solana cluster"); }
  check(genesis === V2_GENESIS, "Select Solana mainnet to use this AMM");
  try { accounts = await connection.getMultipleAccountsInfo([program,programData],"finalized"); }
  catch { throw Error("Cannot read the finalized AMM v2 program"); }
  check(Array.isArray(accounts) && accounts.length === 2, "Incomplete program read");
  const [p,d] = accounts;
  check(p?.owner?.equals(loader) && p.executable === true && p.data?.length === 36,
    "AMM v2 is unavailable or has a different loader");
  const reference = Buffer.from(p.data);
  check(reference.readUInt32LE(0) === 2 && programData.equals(new PublicKey(reference.subarray(4,36))),
    "AMM v2 references a different program data account");
  const allocated = d?.data?.length - 45;
  check(d?.owner?.equals(loader) && d.executable === false &&
    (allocated === V2_BUILD_SIZE || allocated === 2 * V2_BUILD_SIZE), "Unexpected AMM v2 program allocation");
  const data = Buffer.from(d.data);
  // ProgramData serializes Option<Pubkey> at byte 12. None can leave the
  // former authority in bytes 13–44. The executable always starts at byte 45.
  check(data.readUInt32LE(0) === 3 && (data[12] === 0 || data[12] === 1),
    "Unexpected AMM v2 upgrade status");
  const frozen = data[12] === 0;
  const authority = frozen ? null : new PublicKey(data.subarray(13,45));
  check(frozen || authority.toBase58() === V2_UPGRADE_AUTHORITY, "AMM v2 upgrade authority changed");
  const slot = data.readBigUInt64LE(4);
  check(slot > 0n && slot <= BigInt(Number.MAX_SAFE_INTEGER), "Invalid AMM v2 deployment slot");
  check(!data.subarray(45 + V2_BUILD_SIZE).some(Boolean), "Unexpected code after the AMM v2 build");
  check(globalThis.crypto?.subtle, "SHA-256 verification is unavailable");
  const bytes = data.subarray(45,45+V2_BUILD_SIZE);
  const digest = await globalThis.crypto.subtle.digest("SHA-256",bytes);
  const sha256 = Buffer.from(digest).toString("hex");
  check(sha256 === V2_BUILD_SHA256, "AMM v2 differs from the pinned build");
  return {program,programData,authority,frozen,slot,sha256,size:V2_BUILD_SIZE,allocated};
}
