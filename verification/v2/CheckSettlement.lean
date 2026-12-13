import Settlement
import LeanAmmV2.Proofs.CompiledReplay

open LeanAmmV2.Compiled LeanAmmV2.Compiled.Flow LeanAmmV2.Compiled.Flow.Settlement
open LeanAmmV2.Compiled.Replay

-- This is finite regression evidence. It does not replace the quantified theorem.
#eval show IO Unit from do
  let p := Spec.ofElf (← IO.FS.readBinFile "build/lean_amm_v2.so")
  unless p.entry == 0 && swapOK p.insns && swapWritesOK p.insns &&
      Coverage.swapCoverageOK p.insns do throw (IO.userError "wrong swap code")
  let mut n := 0
  let mut directions := (false, false)
  for c in positives do
    let a := serialize c
    let s := a.state
    if s.readU8 (a.lengthPtr + 8) != 3 then continue
    unless layoutOK c a && ix s == a.lengthPtr + 8 && s.readU8 (ix s) == 3 do
      throw (IO.userError "invalid swap fixture")
    let start := Spec.start p s
    let some (.exit 0 t) := checkedRun p.insns s 300000 start
      | throw (IO.userError s!"{c.label} did not exit successfully")
    unless effects s t && observe p.insns s t 300000 start do
      throw (IO.userError s!"{c.label} failed settlement checks")
    unless swapLedger c a t do throw (IO.userError "ledger regression")
    let dest := recordAt s 8
    let wrongOwner := t.writeU64 (dest + 120) (t.readU64 (dest + 120) + 1)
    let wrongOutput := t.writeU64 (dest + 152) (t.readU64 (dest + 152) + 1)
    let lostBacking := t.writeU64 (recordAt s (vaultA s) + 152) 0
    if effects s wrongOwner || effects s lostBacking || observe p.insns s wrongOutput 300000 start then
      throw (IO.userError "a corrupted final state was accepted")
    directions := if Coverage.dir s == 0 then (true,directions.2) else (directions.1,true)
    n := n+1
  unless directions.1 && directions.2 do throw (IO.userError "missing swap direction")
  IO.println s!"Settlement checks passed for {n} positive swaps in both directions and {3*n} corrupted exits were rejected."
