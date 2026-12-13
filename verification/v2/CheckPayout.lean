import Payout

open LeanAmmV2.Compiled.Flow LeanAmmV2.Compiled.Flow.Payout

-- Instantiate the instruction predicates separately from kernel checking.
#eval show IO Unit from do
  let p := Spec.ofElf (← IO.FS.readBinFile "build/lean_amm_v2.so")
  let code := p.insns
  unless p.entry == 0 && swapOK code && swapWritesOK code && payoutOK code do
    throw (IO.userError "unexpected swap or payout code")
  let slots := (errors ++ branches ++ invokeSites ++ selection).map Prod.fst |>.eraseDups
  for pc in slots do
    if payoutOK (code.set! pc .bad) then
      throw (IO.userError s!"missing instruction was accepted at {pc}")
  for pc in [1222,1230] do
    if payoutOK (code.set! pc (.syscall 0xd56b5fe9)) then
      throw (IO.userError "wrong syscall was accepted")
  IO.println s!"Payout certificate passed. Rejected {slots.length} deleted instructions and 2 substituted syscalls."
