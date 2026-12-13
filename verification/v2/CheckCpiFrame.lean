import CpiFrame
import LeanAmmV2.Proofs.CompiledReplay

/-!
Replay both transfer legs on the synthetic flat-fee, no-extra-account swaps.
These tests inspect the actual pre-syscall memory and the interpreter's next
state. Checking signer seed bytes here does not establish PDA authorization.
The withholding fixture deliberately modifies the default handler's credit.
-/
namespace LeanAmmV2.Compiled.Flow.CheckCpiFrame
open LeanSVM Spec LeanAmmV2.Compiled.Replay CpiFrame Settlement

private def sameKey (s t : SvmState) (p q : UInt64) : Bool :=
  ([0,8,16,24] : List UInt64).all fun k => s.readU64 (p+k) == t.readU64 (q+k)

-- Inner metas describe the authority requested by the CPI. The AccountInfo
-- flags describe the outer account supplied by the caller.
private def accountOK (s : SvmState) (m : Mach) (n : UInt64) (slot : Nat)
    (writable signer : UInt8) (info : CpiAccountInfo) : Bool :=
  let a := recordAt s slot
  let metaPtr := (invocation m).metasPtr + 16 * n
  let t := m.env
  let ptr := info.infoPtr
  s.readU8 a == 255 && info.keyPtr == a+8 && info.lamportsPtr == a+72 &&
  info.ownerPtr == a+40 && info.dataPtr == a+88 && info.dataLen == s.readU64 (a+80) &&
  sameKey s t (a+8) info.keyPtr && sameKey s t (a+40) info.ownerPtr &&
  t.readU64 (a+80) == info.dataLen &&
  ptr == m.reg 2 + 56*n && t.readU64 (ptr+40) == 0 &&
  t.readU8 (ptr+48) == s.readU8 (a+1) && t.readU8 (ptr+49) == s.readU8 (a+2) &&
  t.readU8 (ptr+50) == s.readU8 (a+3) && (writable == 0 || info.isWritable) &&
  t.readU64 metaPtr == info.keyPtr && t.readU8 (metaPtr+8) == writable && t.readU8 (metaPtr+9) == signer

private def seedsOK (s : SvmState) (m : Mach) (output : Bool) : Bool :=
  let t := m.env
  let p := m.reg 4
  if !output then p == 0 && m.reg 5 == 0 && s.readU8 (recordAt s 0 + 1) == 1
  else
    let list := t.readU64 p
    let pool := recordAt s 1
    m.reg 5 == 1 && t.readU64 (p+8) == 3 &&
    t.readU64 (list+8) == 4 && t.readU32 (t.readU64 list) == tagAuth &&
    t.readU64 (list+24) == 32 && t.readU64 (list+16) == pool+8 && sameKey s t (pool+8) (pool+8) &&
    t.readU64 (list+40) == 1 && t.readU8 (t.readU64 (list+32)) == s.readU8 (pool+88+pBump)

-- Independent natural-number calculation of the amount in the transfer
-- payload. The synthetic cases charge the input only for B-to-A in B mode.
private def expected (s : SvmState) (output : Bool) : Nat :=
  let inputAmount := (s.readU64 (ix s + 2)).toNat
  if !output then inputAmount else
    let d := recordAt s 1 + 88
    let toB := s.readU8 (ix s + 1) == 0
    let x := (s.readU64 (d + if toB then pResA else pResB)).toNat
    let y := (s.readU64 (d + if toB then pResB else pResA)).toNat
    let fee := fun q => (q * (s.readU64 (d+pCliff)).toNat + 999999999) / 1000000000
    let quote := fun q => q*y/(x+q)
    if !toB && s.readU8 (d+pMode) != 0 then quote (inputAmount - fee inputAmount)
    else quote inputAmount - fee (quote inputAmount)

private def descriptors (s : SvmState) (m : Mach) (output : Bool) : Bool :=
  let i := if output then 6 else 7
  let j := if output then 8 else 5
  let mint := if output then 4 else 3
  let auth := if output then 2 else 0
  let progOut := recordAt s 10
  let program := if output && s.readU8 progOut == 255 then progOut else recordAt s 9
  let d := recordAt s 1 + 88
  let tokenA := (s.readU8 (ix s + 1) == 0) != output
  let dec := s.readU8 (d + if tokenA then pDecA else pDecB)
  let inv := invocation m
  m.reg 3 == 4 && inv.metasLen == 4 && transferOK s m i j &&
  (s.readU8 progOut == 255 || s.readU8 progOut == 9) &&
  inv.progKeyPtr == program+8 && sameKey s m.env (program+8) inv.progKeyPtr &&
  sameKey s m.env (recordAt s mint + 40) inv.progKeyPtr &&
  m.env.readU8 (inv.dataPtr+9) == dec && s.readU8 (recordAt s mint + 88 + 44) == dec &&
  (requested m.env inv).toNat == expected s output && seedsOK s m output &&
  match inv.infos with
  | [a,b,c,e] =>
      accountOK s m 0 i 1 0 a && accountOK s m 1 mint 0 0 b &&
      accountOK s m 2 j 1 0 c && accountOK s m 3 auth 0 1 e
  | _ => false

-- Test the handler-independent mask and the stronger fixture-specific
-- balance changes separately, including the synthetic withheld output.
private def afterCall (s : SvmState) (m n : Mach) (output withhold : Bool) : Bool :=
  let i := if output then 6 else 7
  let j := if output then 8 else 5
  let q := expected s output
  let received := if output && withhold then q-1 else q
  n.reg 0 == 0 &&
  amount s n.env i + q == amount s m.env i &&
  amount s n.env j == amount s m.env j + received &&
  [5,6,7,8].all fun k =>
    clear m (recordAt s k + 8) 32 && sameIdentity s n.env k &&
    (if k == i || k == j then !clear m (recordAt s k + 152) 8
      else clear m (recordAt s k + 152) 8 && amount s n.env k == amount s m.env k)

private def rejected (s : SvmState) (m : Mach) (output : Bool) : Bool :=
  let inv := invocation m
  let corrupt := fun p => m.env.writeU8 p (m.env.readU8 p + 1)
  let wrongSigner := if output then corrupt (m.env.readU64 (m.env.readU64 (m.reg 4))) else
      corrupt (inv.metasPtr + 3*16 + 9)
  let wrongAuth := if output then corrupt (m.env.readU64 (m.reg 4) + 16) else
      corrupt (m.reg 2 + 3*56 + 48)
  let wrongBump := if output then corrupt (m.env.readU64 (m.env.readU64 (m.reg 4) + 32)) else
      corrupt (inv.metasPtr + 3*16)
  let mutations := [corrupt inv.dataPtr,corrupt (inv.dataPtr+1),corrupt (inv.dataPtr+9),
    corrupt inv.progKeyPtr,corrupt (inv.metasPtr+8),corrupt (m.reg 2+16),
    corrupt (m.reg 2+2*56+24),wrongSigner,wrongAuth,wrongBump]
  mutations.all fun env => !descriptors s {m with env} output

private def replay (code : Array Insn) (s : SvmState) (c : Fixture) :
    Nat → Mach → Nat → Except String Unit
  | 0, _, _ => .error "ran out of steps"
  | fuel+1, m, seen =>
    let isCall := match code.getD m.pc .bad with
      | .syscall h => h == 0xa22b9c85
      | _ => false
    match step code m with
    | .running n =>
      if !isCall then replay code s c fuel n seen
      else
        let out := seen == 1
        if seen ≥ 2 then .error "unexpected extra invocation"
        else if !descriptors s m out then .error s!"bad transfer descriptor at {m.pc}"
        else if !afterCall s m n out c.withhold then .error s!"wrong writeback at {m.pc}"
        else if !rejected s m out then .error s!"corrupted transfer accepted at {m.pc}"
        else replay code s c fuel n (seen+1)
    | .exit 0 _ => if seen == 2 then .ok () else .error "missing transfer"
    | _ => .error "swap failed"

#eval show IO Unit from do
  let p := Spec.ofElf (← IO.FS.readBinFile "build/lean_amm_v2.so")
  unless p.entry == 0 && swapOK p.insns do throw (IO.userError "wrong swap code")
  let mut total := 0
  let mut toB := false
  let mut toA := false
  let mut withheld := 0
  for c in positives do
    let a := serialize c
    let s := a.state
    if s.readU8 (a.lengthPtr + 8) != 3 then continue
    let d := recordAt s 1 + 88
    unless layoutOK c a && ix s == a.lengthPtr + 8 && s.readU8 (ix s + 1) ≤ 1 &&
        s.readU16 (ix s + 18) == 0 && s.readU16 (d+pSched) == 0 &&
        s.readU64 (d+pVirtA) == 0 && s.readU64 (d+pVirtB) == 0 &&
        !(c.falling || c.nftCall) do throw (IO.userError "unexpected swap fixture")
    match replay p.insns s c 300000 (Spec.start p s) 0 with
    | .error reason => throw (IO.userError s!"{c.label}: {reason}")
    | .ok _ =>
      total := total + 1
      if c.withhold then withheld := withheld + 1
      if s.readU8 (ix s + 1) == 0 then toB := true else toA := true
  unless toA && toB && total == 5 && withheld == 1 do throw (IO.userError "missing swap cases")
  IO.println s!"CPI checks passed for both legs of {total} swaps in both directions, including one withheld credit. Rejected {total*20} descriptor mutations."

end LeanAmmV2.Compiled.Flow.CheckCpiFrame
