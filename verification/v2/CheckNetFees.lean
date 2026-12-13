import NetFees
import LeanAmmV2.Proofs.CompiledReplay

open LeanAmmV2 LeanAmmV2.Compiled LeanAmmV2.Compiled.Flow LeanAmmV2.Compiled.Flow.Settlement
open LeanAmmV2.Compiled.Replay LeanAmmV2.Compiled.Flow.NetFees

private def noneHeld : Rule := ⟨0,0,by decide⟩
private def one : Rule := ⟨1,1,by decide⟩
private def fractional : Rule := ⟨37,999,by decide⟩
private def capped : Rule := ⟨100,17,by decide⟩

-- Modify only spendable balances in this synthetic CPI model. The transfer
-- amount is decoded from the invocation. This fixture deliberately uses a
-- second calculation for rounding. It has no TLV state or epoch transitions.
private def debitFee (i o : Rule) (mem : Memory) (inv : LeanSVM.CpiInvocation) : UInt64 × Memory :=
  let (rc,post) := LeanSVM.defaultCpiHandler mem inv
  match inv.infos with
  | _ :: _ :: dst :: _ =>
    if rc == 0 && mem inv.dataPtr == 12 then
      let incoming := equalsID mem dst.keyPtr Replay.vaultA || equalsID mem dst.keyPtr Replay.vaultB
      let r := if incoming then i else o
      let product := (LeanSVM.memReadU64 mem (inv.dataPtr+1)).toNat * r.bps
      let cut := min r.cap (product / 10000 + if product % 10000 == 0 then 0 else 1)
      let ptr := dst.dataPtr + 64
      let bal := (LeanSVM.memReadU64 post ptr).toNat
      if cut > bal then (1,mem) else (0,LeanSVM.memWriteU64 post ptr (UInt64.ofNat (bal-cut)))
    else (rc,post)
  | _ => (rc,post)

#eval show IO Unit from do
  let p := Spec.ofElf (← IO.FS.readBinFile "build/lean_amm_v2.so")
  unless p.entry == 0 && Coverage.swapCoverageOK p.insns do
    throw (IO.userError "missing compiled entry checks")
  let mut n := 0
  for f in [swapCase,reverseSwap 5000000 0 "reverse"] do
    let a := serialize f
    for (i,o) in [(one,noneHeld),(noneHeld,one),(capped,fractional),(fractional,capped)] do
      let s := {a.state with cpiHandler := cached (debitFee i o)}
      let some (.exit 0 t) := Spec.run p 300000 (Spec.start p s)
        | throw (IO.userError "fee fixture did not settle")
      let rate := s.readU64 (Coverage.poolData s + pCliff)
      unless reconciled s t i o rate && !reconciled s t noneHeld noneHeld rate &&
          !reconciled s t o i rate do
        throw (IO.userError "fee reconciliation failed to distinguish active rules")
      for k in [5,6,7,8] do
        let addr := recordAt s k + 152
        let bad := t.writeU64 addr (t.readU64 addr + 1)
        if reconciled s bad i o rate then throw (IO.userError "accepted a corrupted transfer")
      n := n + 1
  unless n == 8 do throw (IO.userError "missing fee fixture")
  IO.println "Fee reconciliation passed 8 swaps and rejected 16 rule substitutions and 32 balance mutations."
