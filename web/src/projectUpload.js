// Lean Launch's /project contract. Keep this small browser module identical
// in Lean AMM and Lean Launch. Never include a storage credential here.
const endpoint = "https://launch.leanclient.app/project";
const encoder = new TextEncoder();
const hex = bytes => Array.from(bytes, n => n.toString(16).padStart(2, "0")).join("");
export const canonical = body => JSON.stringify(["name", "symbol", "description", "website", "twitter", "telegram", "image"]
  .map(k => (body[k] || "").trim()));
export const approval = (origin, time, digest) => encoder.encode([
  "Publish this token image and metadata to public IPFS.",
  "This message does not authorize a transaction.",
  "Site " + origin, "Service " + endpoint, "Issued at " + time,
  "Project SHA-256 " + digest,
].join("\n"));

export async function uploadHeaders(body, { wallet, account, user }, origin) {
  const feature = wallet?.features?.["solana:signMessage"];
  if (!feature || !user || !account) {
    throw Error("This wallet cannot sign upload messages. Use a hosted metadata file or switch wallets.");
  }
  const digest = hex(new Uint8Array(await crypto.subtle.digest("SHA-256", encoder.encode(canonical(body)))));
  const time = String(Math.floor(Date.now() / 1000));
  const message = approval(origin, time, digest);
  let signed;
  try {
    [signed] = await feature.signMessage({ account, message });
  } catch { throw Error("Upload approval cancelled. No files were sent."); }
  const actual = signed?.signedMessage;
  if (actual?.length !== message.length || !message.every((b, i) => b === actual[i]) ||
      signed?.signature?.length !== 64 || signed.signatureType && signed.signatureType !== "ed25519") {
    throw Error("The wallet did not sign the expected upload message.");
  }
  return { "x-project-time": time, "x-project-signer": hex(user.toBytes()), "x-project-signature": hex(signed.signature) };
}

export const pinned = value => typeof value === "string" &&
  /^https:\/\/gateway\.pinata\.cloud\/ipfs\/(?:Qm[1-9A-HJ-NP-Za-km-z]{44}|baf(?:ybei|krei)[a-z2-7]{52})$/.test(value);

export async function uploadProject(body, sign, request = fetch, origin = location.origin) {
  const headers = await sign(body, origin);
  let response;
  try {
    response = await request(endpoint, {
      method: "POST", credentials: "omit", redirect: "error", referrerPolicy: "origin",
      headers: { "Content-Type": "application/json", ...headers },
      body: JSON.stringify(body), signal: AbortSignal.timeout(40000),
    });
  } catch { throw Error("Could not reach project storage. Check your connection and retry."); }
  if (!response.ok) {
    if (response.status === 429) throw Error("Too many uploads. Wait a few minutes and retry.");
    if (response.status === 400 || response.status === 413) throw Error("Check the image size, short symbol and public links, then retry.");
    if (response.status === 401) throw Error("Upload approval expired or did not match. Check the time on your device and retry.");
    throw Error("Project storage is unavailable. Retry or use a hosted metadata file.");
  }
  const result = await response.json().catch(() => null);
  if (!pinned(result?.uri) || !pinned(result?.image) || result.uri === result.image) {
    throw Error("Storage did not return valid IPFS addresses.");
  }
  return { uri: result.uri, image: result.image };
}
