import Output
import LeanAmmV2.Proofs.CompiledReplay

open LeanAmmV2.Compiled LeanAmmV2.Compiled.Flow LeanAmmV2.Compiled.Replay
open LeanAmmV2.Compiled.Flow.Output LeanAmmV2.Compiled.Flow.Payout

#eval show IO Unit from do
  let p := Spec.ofElf (← IO.FS.readBinFile "build/lean_amm_v2.so")
  unless p.entry == 0 && swapOK p.insns && swapWritesOK p.insns &&
    payoutOK p.insns && supportedCode p.insns do throw (IO.userError "wrong payout code")
  if supportedCode (p.insns.set! 1230 (.syscall 0)) then
    throw (IO.userError "unknown syscall accepted")
  let mut count := 0
  for c in positives do
    let a := serialize c
    let s := a.state
    if s.readU8 (a.lengthPtr + 8) != 3 || c.withhold then continue
    unless layoutOK c a && !c.falling && !c.nftCall && s.readU64 (ix s + 10) > 0 do
      throw (IO.userError "expected a positive minimum and the ordinary token model")
    let some (.exit 0 _) := checkedRun p.insns s 300000 (Spec.start p s)
      | throw (IO.userError "payout did not succeed")
    unless inspect p.insns s 300000 (Spec.start p s) do
      throw (IO.userError "payout descriptor failed")
    count := count+1
  unless count == 4 do throw (IO.userError "missing default-model swap fixture")
  IO.println "Verified both payout monitors on four positive-minimum swaps. Unknown syscall rejected."
