import CpiFrame
import Payout
import Spec.Lemmas

/-!
The handler at payout is the same as the handler at entry, even for
executions with earlier calls that changed writable account data.
-/
namespace LeanAmmV2.Compiled.Flow.Output
open Spec LeanSVM Settlement CpiFrame Payout
set_option maxRecDepth 12000
set_option maxHeartbeats 1400000

def supported (i : Insn) : Bool :=
  match i with
  | .syscall h => h == 0xd56b5fe9 || h == 0x11f49d86 || h == 0xa22b9c85
  | _ => true

def supportedCode (code : Array Insn) :=
  (List.range code.size).all fun pc => supported (code.getD pc .bad)

variable {code : Array Insn} {m n : Mach} {s t : SvmState}

private theorem syscall_preserves {h result : UInt64} {r : Nat → UInt64}
    (known : supported (.syscall h))
    (ok : syscall h r s = some (result,t)) : t.cpiHandler = s.cpiHandler := by
  simp only [supported,Bool.or_eq_true,beq_iff_eq] at known
  rcases known with (rfl | rfl) | rfl
  all_goals
    simp [syscall,sysGetClock,sysSha256,sysInvokeSignedC] at ok
    split at ok <;> simp_all
    rename_i heq
    repeat' split at heq
    all_goals simp_all
    all_goals rw [← heq.2] <;> simp

theorem step_preserves (cert : supportedCode code) (st : step code m = .running n) :
    n.env.cpiHandler = m.env.cpiHandler := by
  have check : supported (code.getD m.pc .bad) := by
    by_cases inside : m.pc < code.size
    · exact List.all_eq_true.mp cert _ (List.mem_range.mpr inside)
    · simp [Array.getD,inside,supported]
  cases ins : code.getD m.pc .bad <;> simp only [step,ins] at st
  case syscall h =>
    rw [ins] at check
    cases act : syscall h m.reg m.env with
    | none => simp [act] at st
    | some pair =>
      obtain ⟨rc,u⟩ := pair
      rw [act] at st
      cases st
      exact syscall_preserves check act
  case store =>
    cases st
    simp only [store]
    repeat' split
    all_goals rfl
  all_goals
    repeat' split at st
    all_goals first | contradiction | (cases st; rfl)

theorem visits_preserve (cert : supportedCode code) (visit : Visits code m n) :
    n.env.cpiHandler = m.env.cpiHandler := by
  obtain ⟨steps,path⟩ := visit
  induction steps generalizing m with
  | zero => simp [advance] at path; subst n; rfl
  | succ k ih =>
    cases st : step code m with
    | running u =>
      simp only [advance,st] at path
      exact (ih path).trans (step_preserves cert st)
    | _ => simp [advance,st] at path

#print axioms visits_preserve

def callShape (s : SvmState) (m : Mach) : Bool :=
  match m.frames with
  | [g,_] =>
    if g.ret == 3873 && (m.pc == 1222 || m.pc == 1230) then
      decide (m.reg 3 ≤ 255) && transferOK s m 6 8
    else true
  | _ => true

/-- Check the actual descriptor at every invocation in the payout helper.
    This does not compare balances or look ahead to the result. -/
def inspect (code : Array Insn) (s : SvmState) : Nat → Mach → Bool
  | 0, _ => false
  | k+1, a =>
    callShape s a && match step code a with
    | .running b => inspect code s k b
    | _ => true

theorem inspect_sound {fuel : Nat} (ok : inspect code s fuel m) :
    ∀ u, Visits code m u → callShape s u := by
  induction fuel generalizing m with
  | zero => contradiction
  | succ fuel ih =>
    simp only [inspect,Bool.and_eq_true] at ok
    rintro u ⟨_ | k,path⟩
    · simp [advance] at path
      subst u
      exact ok.1
    · cases st : step code m with
      | running v =>
        have rest := ok.2
        simp only [st] at rest
        simp only [advance,st] at path
        exact ih rest u ⟨k,path⟩
      | _ => simp [advance,st] at path

/-- Join the compiled positive-minimum path and the token-model theorem.
    The conclusion is local to the actual CPI step and its instruction
    quantity. There is no assumption about that step's post-call memory. -/
theorem checked_payout {p : Prog} {fuel : Nat}
    (entry : p.entry = 0) (swap : swapOK p.insns) (calls : payoutOK p.insns)
    (writes : swapWritesOK p.insns) (known : supportedCode p.insns)
    (tag : IsTag s 3) (positive : 0 < (s.readU64 (ix s + 10)).toNat)
    (model : s.cpiHandler = defaultCpiHandler)
    (result : checkedRun p.insns s fuel (start p s) = some (.exit 0 t))
    (shape : inspect p.insns s fuel (start p s)) :
    ∃ a b, Visits p.insns (start p s) a ∧ Paid p.insns a b ∧
      let q := (requested a.env (invocation a)).toNat
      amount s b.env 6 + q = amount s a.env 6 ∧
      amount s b.env 8 = amount s a.env 8 + q ∧
      (∀ k ∈ [5,6,7,8], sameIdentity s b.env k = sameIdentity s a.env k) ∧
      amount s b.env 5 = amount s a.env 5 ∧ amount s b.env 7 = amount s a.env 7 := by
  obtain ⟨a,b,reach,paid⟩ := checked_positive entry swap calls writes tag positive result
  obtain ⟨trace⟩ := swap_success entry swap tag (checkedRun_sound result).1
  have handler : a.env.cpiHandler = defaultCpiHandler :=
    (visits_preserve known reach).trans model
  have valid : transferOK s a 6 8 := by
    have check := inspect_sound shape _ reach
    obtain ⟨g,_,stack,ret⟩ := paid.caller
    rcases paid.site with ⟨h,_⟩ | ⟨h,_⟩ <;>
      simp [callShape,stack,ret,h] at check <;> exact check.2
  exact ⟨a,b,reach,paid,payout tag.1 trace.saved.2 paid.success handler valid⟩

#print axioms checked_payout

end LeanAmmV2.Compiled.Flow.Output
