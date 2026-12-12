// Read-only quote relay. No wallet address, fee account, callback URL or
// unvalidated swap parameter comes from the request. The browser derives
// its own ATAs and binds them after checking the route locally.
const PLACEHOLDER = "LbUiWL3xVV8hTFYBVdbTNrpDo41NKS6o3LHHuDzjfcY";
const BASE = "https://api.jup.ag/swap/v2/build";
const recent = new Map();

function limited(req) {
  let ip = String(req.headers["x-real-ip"] || req.socket?.remoteAddress || "");
  if (ip.includes(":")) ip = ip.split(":").slice(0,4).join(":");
  const now = Date.now();
  let entry = recent.get(ip);
  if (!entry || now - entry.start >= 60000) {
    if (recent.size >= 4096) recent.delete(recent.keys().next().value);
    recent.set(ip, entry = { start:now, count:0 });
  }
  return ++entry.count > 30;
}

function valid(body) {
  const mint = s => typeof s === "string" && /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(s);
  return body && Object.keys(body).length === 4 && mint(body.inputMint) && mint(body.outputMint) &&
    body.inputMint !== body.outputMint && typeof body.amount === "string" &&
    /^[1-9]\d{0,19}$/.test(body.amount) && BigInt(body.amount) < 2n ** 64n &&
    Number.isInteger(body.slippageBps) && body.slippageBps >= 1 && body.slippageBps <= 5000;
}

export default async function handler(req, res) {
  res.setHeader("Cache-Control", "no-store");
  const fail = status => res.status(status).json({ error:status === 404 ? "No route" : "Quote unavailable" });
  if (req.method !== "POST") return fail(405);
  if (!/^application\/json\b/i.test(req.headers["content-type"] || "")) return fail(415);
  const damm = req.query?.venue === "damm";
  if (!valid(req.body) || Object.keys(req.query||{}).some(k=>k!=="venue" || !damm)) return fail(400);
  if (limited(req)) return fail(429);
  const {inputMint, outputMint, amount, slippageBps} = req.body;
  const query = new URLSearchParams({
    inputMint, outputMint, amount, slippageBps, taker:PLACEHOLDER,
    wrapAndUnwrapSol:"false", transactionVersion:"0", maxAccounts:"40", maxBytes:"1080",
    dexes:damm ? "Meteora DAMM v2" : "Meteora DAMM v2,Meteora DLMM,Whirlpool",
  });
  try {
    const upstream = await fetch(BASE + "?" + query, {
      redirect:"error", signal:AbortSignal.timeout(5000), cache:"no-store",
    });
    if (upstream.status === 429) return fail(429);
    if (upstream.status !== 200 && upstream.status !== 400) return fail(502);
    const parts = [];
    let size = 0;
    for await (const chunk of upstream.body) {
      if ((size += chunk.length) > 128 * 1024) return fail(502);
      parts.push(chunk);
    }
    const quote = JSON.parse(Buffer.concat(parts).toString("utf8"));
    if (upstream.status === 400) return fail(/no routes found|could not find any route/i.test(quote?.error) ? 404 : 502);
    if (quote.transactionVersion !== 0 || quote.inputMint !== inputMint || quote.outputMint !== outputMint ||
        quote.inAmount !== amount || quote.slippageBps !== slippageBps || quote.swapMode !== "ExactIn" ||
        quote.tipInstruction || quote.otherInstructions?.length || !quote.swapInstruction) return fail(502);
    const {outAmount, otherAmountThreshold, priceImpactPct, routePlan, swapInstruction} = quote;
    // The supplied table contents, blockhash, budget, setup and cleanup
    // instructions are never used. Look up the tables on chain instead.
    return res.status(200).json({ inputMint, outputMint, inAmount:amount, outAmount, slippageBps,
      otherAmountThreshold, priceImpactPct, routePlan, swapInstruction,
      tables:Object.keys(quote.addressesByLookupTableAddress || {}) });
  } catch { return fail(502); }
}
