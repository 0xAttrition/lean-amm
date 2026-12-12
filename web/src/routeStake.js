import { ComputeBudgetProgram, PublicKey, Transaction } from "@solana/web3.js";
import { Buffer } from "buffer";
import * as amm from "./amm.js";
import * as sp from "./stakepool.js";
import { refreshTrade } from "./trade.js";

// An lSOL-denominated v2 launch can be bought from native SOL. Match the
// existing v1 staking margin. Any excess lSOL remains in the buyer's ATA.
export function viaStakeV2(from, to, amount, pool, direct) {
  if (!pool || from !== amm.WSOL.toBase58() || to === from || !to ||
      to === pool.mint.toBase58() || !pool.tokenProgram.equals(amm.TOKEN) ||
      !pool.program.equals(sp.STAKE_POOL_PROGRAM) || pool.solDepositAuthority) return [];
  const via = pool.mint.toBase58();
  const midOut = amount ? sp.depositQuote(pool, amount) : 0n;
  const mid = midOut - midOut / sp.MARGIN;
  if (amount && mid <= 0n) return [];
  const routes = [];
  for (const leg of direct(via, to, mid || null)) {
    const { p, aToB, q, out, decOut, progOut } = leg;
    if (p.hooks || !leg.progIn.equals(amm.TOKEN) || leg.decIn !== 9 ||
        (amount && (!q || !out))) continue;
    const x = aToB ? p.resA + p.virtA : p.resB + p.virtB;
    const net = q ? mid - q.inputFee - (q.onInput ? q.total : 0n) : 0n;
    const impact = net > 0n ? Number(net) / Number(x + net) : 0;
    routes.push({ ...leg, kind:"stakeV2", leg, via, midOut, mid, decMid:9, impact,
      decIn:9, decOut, progIn:amm.TOKEN, progOut });
  }
  return routes;
}

export async function buildStakeV2(connection, user, q, priority, pool, swap) {
  const { best:b, amount, min } = q;
  const changed = () => { throw Error("The staking or swap quote changed. Review again."); };
  if (!pool || b.kind !== "stakeV2" || b.p.hooks || !amount || !min || b.mid <= 0n ||
      !pool.mint.equals(b.leg.aToB ? b.p.mintA : b.p.mintB) || b.leg.p !== b.p ||
      b.mid !== b.midOut - b.midOut / sp.MARGIN) changed();
  // Reuse the stake-pool identity and reserve checks, followed by all the
  // deployment, mint permission, fee and output checks for the v2 leg.
  const fresh = await refreshTrade(connection, null, { best:{kind:"stake"}, amount, min:b.mid }, pool);
  if (fresh.solDepositAuthority || sp.depositQuote(fresh, amount) !== b.midOut) changed();
  const built = await swap(connection, user, { best:b.leg, amount:b.mid, min }, priority);
  const ixs = built.tx.instructions;
  if (built.signers.length || ixs.length !== (priority ? 4 : 3) ||
      !ixs[0].programId.equals(ComputeBudgetProgram.programId) ||
      !ixs.at(-2).programId.equals(amm.ATA) || ixs.at(-1).data[0] !== 3) changed();
  const dest = amm.ataOf(user, fresh.mint, fresh.tokenProgram);
  if (!ixs.at(-1).keys[7].pubkey.equals(dest)) changed();
  // SPL StakePoolInstruction::DepositSolWithSlippage (Borsh variant 25).
  // Require the exact next-leg spend to be minted in this transaction,
  // so a rate change cannot draw on a pre-existing lSOL balance.
  const deposit = sp.depositSolIx(fresh, user, dest, amount);
  deposit.data = Buffer.alloc(17);
  deposit.data[0] = 25;
  deposit.data.writeBigUInt64LE(amount,1);
  deposit.data.writeBigUInt64LE(b.mid,9);
  const tx = new Transaction({ feePayer:user }).add(
    ComputeBudgetProgram.setComputeUnitLimit({ units:400000 }), ...ixs.slice(1, -2),
    amm.createAtaIx(user, user, fresh.mint, fresh.tokenProgram),
    deposit, ...ixs.slice(-2));
  const size = new Transaction({feePayer:user, recentBlockhash:PublicKey.default.toBase58()})
    .add(...tx.instructions).serialize({requireAllSignatures:false, verifySignatures:false}).length;
  if (size > 1232) throw Error("The combined swap exceeds the Solana packet limit.");
  return { tx, signers:[], size };
}
