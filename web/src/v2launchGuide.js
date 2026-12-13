// Optional program research is isolated from launch terms and signing.
import { PublicKey } from "@solana/web3.js";
import { Buffer } from "buffer";
import { V2_GENESIS, V2_PROGRAM } from "./v2deployment.js";

const loader=new PublicKey("BPFLoaderUpgradeab1e11111111111111111111111");
const $=id=>document.getElementById(id);
const origin="https://leanclient.app";

function programId(value) {
  try {
    const p=new PublicKey(value);
    return p.toBase58()===value && !p.equals(PublicKey.default) ? p : null;
  } catch {return null;}
}

// This describes a loader account snapshot, never a build match. The digest
// covers the entire allocation, including any padding after the executable.
export async function programSnapshot(connection,address) {
  const program=programId(address);
  if(!program || await connection.getGenesisHash()!==V2_GENESIS) return null;
  const [data]=PublicKey.findProgramAddressSync([program.toBuffer()],loader);
  const [p,d]=await connection.getMultipleAccountsInfo([program,data],"finalized");
  if(!p?.owner?.equals(loader) || p.executable!==true || p.data?.length!==36 ||
     !d?.owner?.equals(loader) || d.executable!==false || !(d.data?.length>45)) return null;
  const pointer=Buffer.from(p.data), bytes=Buffer.from(d.data);
  if(pointer.readUInt32LE(0)!==2 || !data.equals(new PublicKey(pointer.subarray(4))) ||
     bytes.readUInt32LE(0)!==3 || bytes[12]>1 || !bytes.readBigUInt64LE(4)) return null;
  const hash=await globalThis.crypto.subtle.digest("SHA-256",bytes.subarray(45));
  return {hash:Buffer.from(hash).toString("hex"),frozen:!bytes[12],slot:bytes.readBigUInt64LE(4)};
}

export function guideLinks(address) {
  if(!programId(address)) return [];
  return [["Directory","/p/"+address+"/mainnet-beta"],["Submit proof","/directory/submit?program="+address],
    ["Post bounty","/bounties/post?program="+address]].map(([label,path])=>[label,origin+path]);
}

export function mountLaunchGuide(io) {
  const steps=[...$("newTokenForm").querySelectorAll("[data-launch-step]")];
  function mark(step) {
    for(const button of steps) {
      if(button===step) button.setAttribute("aria-current","step");
      else button.removeAttribute("aria-current");
    }
  }
  for(const button of steps) {
    const section=$(button.dataset.launchStep);
    section.addEventListener("focusin",()=>mark(button));
    button.onclick=()=>{
      section.focus({preventScroll:true});
      section.scrollIntoView({block:"start"});
    };
  }
  $("lcPanel").addEventListener("focusin",()=>mark(steps[0]));
  const field=$("lResearchAddress"),check=$("lResearchCheck"),status=$("lResearchStatus");
  let revision=0;
  function refresh() {
    revision++;
    const entered=field.value.trim(), links=guideLinks(entered||V2_PROGRAM);
    check.disabled=!links.length;
    status.textContent=!entered?"Viewing Lean AMM v2. Enter a different program to inspect it.":
      links.length?"Check the finalized mainnet accounts.":"Enter a valid program address.";
    $("lResearchLinks").replaceChildren(...links.map(([label,href])=>{
      const a=document.createElement("a");
      a.textContent=label+" ↗"; a.target="_blank"; a.rel="noopener noreferrer"; a.href=href;
      return a;
    }));
  }
  field.oninput=refresh;
  check.onclick=async()=>{
    const rev=++revision,address=field.value.trim()||V2_PROGRAM,connection=io.connection;
    check.disabled=true;
    status.textContent="Reading mainnet…";
    const snapshot=await programSnapshot(connection,address).catch(()=>null);
    if(rev!==revision) return;
    check.disabled=false;
    if(io.connection!==connection || !snapshot) {
      status.textContent="Could not verify this mainnet program. Check the address and network. Only Solana’s upgradeable loader is supported.";
      return;
    }
    const {frozen,hash,slot}=snapshot;
    status.textContent=(frozen?"No upgrade authority":"Upgradeable")+" · deployed at slot "+slot+
      ". SHA-256 of the full allocation, including padding · "+hash;
  };
  function clear() {
    mark(steps[0]);
    field.value="";
    $("lResearch").open=false;
    refresh();
  }
  clear();
  return clear;
}
