import Ordinary
import LeanAmmV2.Proofs.CompiledReplay

open LeanAmmV2 LeanAmmV2.Compiled LeanAmmV2.Compiled.Flow LeanAmmV2.Compiled.Flow.Settlement
open LeanAmmV2.Compiled.Replay LeanAmmV2.Compiled.Flow.Ordinary

-- Both sides have prior fee liabilities and a nonzero excess.
private def surplus : Fixture :=
  { swapCase with
    label := "existing fees and surplus"
    accounts := ((swapCase.accounts.set 1 (pool [word pOwedA 7,word pProtoA 9,
      word pOwedB 5,word pProtoB 3])).set 5 (account Replay.vaultA mintA authorityID 1000023)).set 6
      (account Replay.vaultB mintB authorityID 2000025) }

#eval show IO Unit from do
  let p := Spec.ofElf (← IO.FS.readBinFile "build/lean_amm_v2.so")
  unless p.entry == 0 && swapOK p.insns && swapWritesOK p.insns &&
      Coverage.swapCoverageOK p.insns && Output.supportedCode p.insns do
    throw (IO.userError "wrong swap code")
  let mut n := 0
  let mut directions := (false,false)
  let mut controls := 0
  for c in positives ++ [surplus] do
    let a := serialize c
    let s := a.state
    if s.readU8 (a.lengthPtr + 8) != 3 then continue
    unless layoutOK c a && ix s == a.lengthPtr + 8 && s.readU8 (ix s) == 3 do
      throw (IO.userError "invalid swap fixture")
    let start := Spec.start p s
    let some (.exit 0 t) := Spec.run p 300000 start
      | throw (IO.userError s!"{c.label} failed ordinary execution")
    unless inspectSites p.insns s 300000 start do
      throw (IO.userError s!"{c.label} failed local site checks")
    let d := Coverage.poolData s
    let fee := s.readU64 (d + pCliff)
    let balanced := amount s t 6 + amount s t 8 == amount s s 6 + amount s s 8
    if c.withhold then
      -- The deliberately different handler is outside the theorem. Its
      -- withheld unit must be visible despite passing both site checks.
      unless !balanced && !reconciles s t fee &&
          amount s t 8 == amount s s 8 + 19740 &&
          amount s t 6 + 19741 == amount s s 6 do
        throw (IO.userError "unexpected output withholding")
      controls := controls + 1
      continue
    unless !c.falling && !c.nftCall && reconciles s t fee do
      throw (IO.userError s!"{c.label} failed source pricing reconciliation")
    for (a,b,k,v) in [(pResA,pOwedA,pProtoA,vaultA s), (pResB,pOwedB,pProtoB,vaultB s)] do
      unless amount s t v + owed s s a b k == amount s s v + owed s t a b k &&
          owed s t a b k ≤ amount s t v do throw (IO.userError "vault margin changed")
      for off in [a,b,k] do
        let changed := t.writeU64 (d + off) (t.readU64 (d + off) + 1)
        if reconciles s changed fee then throw (IO.userError "changed pool field accepted")
      -- A vault is intentionally absent from the pricing comparison.
      unless reconciles s (t.writeU64 (recordAt s v + 152) 0) fee do
        throw (IO.userError "pricing check depended on an exit vault amount")
    unless [5,6,7,8].all (sameIdentity s t) &&
      amount s s 8 + (s.readU64 (ix s + 10)).toNat ≤ amount s t 8 &&
      amount s t 5 + amount s t 7 == amount s s 5 + amount s s 7 &&
      balanced do
      throw (IO.userError s!"{c.label} differs from ordinary settlement")
    let bad := { start with reg := fun _ => recordAt s 8 + 152 }
    if localOK s bad (.store 8 1 (.imm 0) 0) || localOK s bad (.syscall 0xd56b5fe9) ||
        localOK s bad (.syscall 0xa22b9c85) || localOK s bad (.syscall 0) then
      throw (IO.userError "bad instruction footprint accepted")
    directions := if Coverage.dir s == 0 then (true,directions.2) else (directions.1,true)
    n := n+1
  unless directions.1 && directions.2 do throw (IO.userError "missing swap direction")
  unless n == 5 && controls == 1 do throw (IO.userError "missing ordinary swap fixtures")
  IO.println s!"Ordinary execution checked {n} swaps in both directions, {4*n} bad sites, {6*n} bad postings and the withholding control."

-- A second negative control. This synthetic handler withholds one unit at
-- the receiving input vault on the reverse fixture (Token-2022 program ID).
-- It does not execute SPL Token-2022 or model the transfer-fee extension.
private def shortCredit (mem : Memory) (inv : LeanSVM.CpiInvocation) : UInt64 × Memory :=
  let (rc,post) := LeanSVM.defaultCpiHandler mem inv
  match inv.infos with
  | _ :: _ :: dst :: _ =>
    if rc == 0 && mem inv.dataPtr == 12 && equalsID mem dst.keyPtr Replay.vaultB then
      let ptr := dst.dataPtr + 64
      let credit := LeanSVM.memReadU64 post ptr
      if credit == 0 then (1,mem) else (0,LeanSVM.memWriteU64 post ptr (credit-1))
    else (rc,post)
  | _ => (rc,post)

#eval show IO Unit from do
  let p := Spec.ofElf (← IO.FS.readBinFile "build/lean_amm_v2.so")
  let a := serialize (reverseSwap 5000000 0 "short input")
  let s := { a.state with cpiHandler := cached shortCredit }
  let start := Spec.start p s
  let some (.exit 0 t) := Spec.run p 300000 start
    | throw (IO.userError "short input control did not settle")
  let gross := (s.readU64 (ix s + 2)).toNat
  unless inspectSites p.insns s 300000 start &&
      gross == 10000 && amount s t 7 + gross == amount s s 7 &&
      amount s t 5 == amount s s 5 + 9999 &&
      amount s t 8 == amount s s 8 + 4949 &&
      amount s t 6 + 4949 == amount s s 6 &&
      amount s t 5 + 1 == amount s s 5 + gross &&
      amount s t 5 + amount s t 7 != amount s s 5 + amount s s 7 &&
      !reconciles s t 5000000 do
    throw (IO.userError "input withholding was invisible")
  IO.println "Synthetic reverse swap debited 10000, credited 9999 to the vault and paid 4949."
