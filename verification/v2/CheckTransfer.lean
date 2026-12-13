import Transfer
import LeanAmmV2.Proofs.CompiledReplay

namespace LeanAmmV2.Compiled.Flow.TestSigner
open LeanSVM Spec LeanAmmV2.Compiled.Replay Signer CpiFrame

-- Only the *remaining* pre-call tests used by Signer.ordinary. A mutation
-- to a synthetically constructed state need not preserve reachability.
private def inputs (s : SvmState) (m : Mach) := spills s m && remaining s m

private def corruptions (s : SvmState) (m : Mach) : List Mach :=
  let t := m.env
  let inf := m.reg 2
  let metas := sp + (-952)
  let bump := fun p => { m with env := t.writeU8 p (t.readU8 p + 1) }
  let corruptMetas := [0,16,32,48].flatMap fun k =>
    [bump (metas+k),bump (metas+k+8),bump (metas+k+9)]
  let corruptInfos := [0,56,112,168].flatMap fun k =>
    [bump (inf+k),bump (inf+k+8),bump (inf+k+16),bump (inf+k+24),
      bump (inf+k+32),bump (inf+k+48),bump (inf+k+49),bump (inf+k+50)]
  let extra := {m with reg := Spec.set m.reg 3 5}
  corruptMetas ++ corruptInfos ++
    [extra,bump (sp+(-1056)),bump (sp+(-1064)),bump (sp+(-1080)),bump (sp+(-1040)),
     bump (sp+(-1048)),bump (sp+(-1016)),bump (recordAt s 1+8),
     bump (recordAt s 2+8),bump (recordAt s 6+88+32),bump (recordAt s 8+88),
     bump (sp+(-88)),bump (sp+(-88)+1),bump (sp+(-88)+9),bump (swapSP+(-120))]

-- Re-reading every byte through nested writeback masks costs most of
-- the negative-test time. Cache the records used by these mutations only.
-- The original unmodified machine is checked separately on every run.
private def memo (s : SvmState) (ranges : List (UInt64 × Nat)) : SvmState := Id.run do
  let mut table : Std.HashMap UInt64 UInt8 := {}
  for (ptr,len) in ranges do
    for j in [:len] do
      let x := ptr+j.toUInt64
      table := table.insert x (s.mem x)
  let snapshot := table
  return { s with mem := fun x => match snapshot[x]? with
    | some b => b
    | none => s.mem x }

private def rejects (s : SvmState) (m : Mach) : Except String Nat := do
  let input := (List.range 11).map fun k => (recordAt s k,if k == 1 then 264 else 168)
  let entry := memo s ((0x400000000,8)::input)
  let state := memo m.env ((sp + (-1080),560)::(sp + (-88),16)::(swapSP + (-120),8)::input)
  let a := {m with env := state}
  if !inputs entry a then throw "memoized binding differs"
  let bad := corruptions entry a
  if bad.any (inputs entry) then throw "mutated argument accepted"
  return bad.length

private def replay (code : Array Insn) (s : SvmState) : Nat → Mach → Nat → Except String Nat
  | 0, _, _ => .error "budget exhausted"
  | k+1, m, seen =>
    let pay := match m.frames with
      | [g,_] => g.ret == 3873 && (m.pc == 1222 || m.pc == 1230)
      | _ => false
    match step code m with
    | .running next =>
      if !pay then replay code s k next seen else
      if seen > 0 then .error "repeated payout"
      else if !spills s m then .error "spill or pool-key binding failed"
      else if !remaining s m then .error "remaining argument binding failed"
      else
        match rejects s m with
        | .error e => .error e
        | .ok n => replay code s k next n
    | .exit 0 _ => if seen > 0 then .ok seen else .error "missing payout"
    | _ => .error "execution failed"

#eval show IO Unit from do
  let p := Spec.ofElf (← IO.FS.readBinFile "build/lean_amm_v2.so")
  let code := p.insns
  unless p.entry == 0 && swapOK code && Payout.payoutOK code && swapWritesOK code &&
      signerOK code && Output.supportedCode code do throw (IO.userError "wrong payout code")
  let slots := signedSlots ++ Signer.headerSlots ++ unsignedSlots ++ syscallSlots
  for (pc,_) in slots do
    if signerOK (code.set! pc .bad) then throw (IO.userError s!"missing instruction {pc}")
  let edits : List (Nat × Insn) :=
    [(0,.ja 1222),(1,.jmp true 0x10 1 (.imm 0) 1198),(3,.call 1230),
     (1185,.lddw 1 0),(1186,.call 347),(0,.load 8 10 2 0),
     (1,.alu true 0 10 (.imm 1)),(1197,.jmp true 0x10 0 (.imm 0) 1198)]
  for (pc,op) in edits do
    if signerOK (code.set! pc op) then throw (IO.userError s!"invalid path accepted at {pc}")
  let mut total := 0
  let mut mutations := 0
  for c in positives do
    let a := serialize c
    let s := a.state
    if s.readU8 (a.lengthPtr + 8) != 3 then continue
    unless layoutOK c a && s.readU64 (ix s + 10) > 0 do throw (IO.userError "unexpected swap")
    let first := Spec.start p s
    let some (.exit 0 _) := Spec.run p 300000 first
      | throw (IO.userError s!"{c.label}: expected ordinary success")
    unless inspectArguments code s 300000 first && Ordinary.inspectSites code s 300000 first do
      throw (IO.userError s!"{c.label}: local hypotheses failed")
    if inspectArguments code s 1 first then
      throw (IO.userError "short replay accepted")
    match replay code s 300000 first 0 with
    | .error e => throw (IO.userError s!"{c.label}: {e}")
    | .ok n =>
      total := total + 1
      mutations := mutations + n
  unless total == 5 && mutations == 295 do throw (IO.userError "missing cases")
  IO.println s!"Checked {total} payout bindings. Rejected {mutations} argument mutations, {slots.length} missing instructions and {edits.length} code edits."

end LeanAmmV2.Compiled.Flow.TestSigner
