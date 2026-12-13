import LeanAmmV2.Proofs.CompiledIsolation
import LeanAmmV2.Proofs.CompiledCoverage

/-!
Additional checks on the pinned v2 interpreter. The ordinary run is unchanged.
We check two observation boundaries and the *change* in each vault's backing.
Neither guard tests the user's minimum or compares final assets with liabilities.
The theorem derives those properties from the compiled checks.
-/
namespace LeanAmmV2.Compiled.Flow.Settlement
open Spec LeanSVM Coverage

variable {code : Array Insn} {s t : SvmState} {m : Mach} {p : Prog}

def amount (s t : SvmState) (i : Nat) := (t.readU64 (recordAt s i + 152)).toNat

-- The output account is always record 8, in either swap direction.
def boundary (s t : SvmState) (m : Mach) : Bool :=
  if m.pc == 3731 || m.pc == 3833 then amount s m.env 8 == amount s s 8
  else if m.pc == 3875 then amount s m.env 8 == amount s t 8
  else true

def observe (code : Array Insn) (s t : SvmState) : Nat → Mach → Bool
  | 0, _ => false
  | n+1, m =>
    boundary s t m && match step code m with
    | .running v => observe code s t n v
    | _ => true

theorem observe_sound {fuel : Nat} (ok : observe code s t fuel m) :
    ∀ v, Visits code m v → boundary s t v := by
  induction fuel generalizing m with
  | zero => contradiction
  | succ fuel ih =>
    simp only [observe,Bool.and_eq_true] at ok
    rintro v ⟨_ | n,reach⟩
    · simp [advance] at reach
      subst v
      exact ok.1
    · cases st : step code m with
      | running w =>
        have next := ok.2
        simp only [st] at next
        simp only [advance,st] at reach
        exact ih next v ⟨n,reach⟩
      | _ => simp [advance,st] at reach

def owed (s t : SvmState) (a b c : UInt64) : Nat :=
  (t.readU64 (poolData s + a)).toNat + (t.readU64 (poolData s + b)).toNat +
    (t.readU64 (poolData s + c)).toNat

def backedChange (s t : SvmState) (a b c : UInt64) (vault : Nat) : Bool :=
  decide (owed s t a b c + amount s s vault ≤ owed s s a b c + amount s t vault)

def vaultA (s : SvmState) : Nat := if dir s = 0 then 5 else 6
def vaultB (s : SvmState) : Nat := if dir s = 0 then 6 else 5

def unchangedWord (s t : SvmState) (atAddr : UInt64) : Bool :=
  s.readU64 atAddr == t.readU64 atAddr

-- Preserve the serialized key, account owner, data length, token mint and
-- token owner. Account order and offsets refer to the original input.
def sameIdentity (s t : SvmState) (i : Nat) : Bool :=
  ([8,16,24,32,40,48,56,64,80,88,96,104,112,120,128,136,144] : List UInt64).all
    fun off => unchangedWord s t (recordAt s i + off)

def effects (s t : SvmState) : Bool :=
  [5,6,7,8].all (sameIdentity s t) &&
  backedChange s t pResA pOwedA pProtoA (vaultA s) &&
  backedChange s t pResB pOwedB pProtoB (vaultB s)

theorem preserves {a b c : UInt64} {i : Nat} (before : covered s a b c i)
    (change : backedChange s t a b c i) : owed s t a b c ≤ amount s t i := by
  have prior : owed s s a b c ≤ amount s s i := before.2
  simp only [backedChange,decide_eq_true_eq] at change
  omega

/-- A successful monitored swap has an ordinary zero exit, honors the
    requested net increase at exit, preserves the four token identities
    and covers both sets of recorded obligations after settlement. -/
theorem settled {fuel : Nat} (hp : p.entry = 0)
    (check : swapOK p.insns) (writes : swapWritesOK p.insns)
    (solvency : swapCoverageOK p.insns) (input : IsTag s 3)
    (ok : checkedRun p.insns s fuel (start p s) = some (.exit 0 t))
    (seen : observe p.insns s t fuel (start p s)) (delta : effects s t) :
    Spec.run p fuel (start p s) = some (.exit 0 t) ∧
    amount s s 8 + (s.readU64 (ix s + 10)).toNat ≤ amount s t 8 ∧
    (∀ i ∈ [5,6,7,8], sameIdentity s t i) ∧
    owed s t pResA pOwedA pProtoA ≤ amount s t (vaultA s) ∧
    owed s t pResB pOwedB pProtoB ≤ amount s t (vaultB s) := by
  obtain ⟨real,tr,_,_,minOut⟩ := checked_swap hp check writes input ok
  obtain ⟨a,b⟩ := swap_covered hp solvency input real
  simp only [effects,Bool.and_eq_true,List.all_eq_true] at delta
  refine ⟨real,?_,delta.1.1,preserves a delta.1.2,preserves b delta.2⟩
  have pre := ((tr.startSetup.trans tr.setupFee).trans tr.feeRate).trans tr.rateBefore
  have before : amount s tr.before.env 8 = amount s s 8 := by
    have h := observe_sound seen _ pre
    rcases tr.beforePC with hpc | hpc <;> simpa [boundary,hpc] using h
  have after : amount s tr.after.env 8 = amount s t 8 := by
    have h := observe_sound seen _ (pre.trans tr.payout)
    simpa [boundary,tr.afterPC] using h
  rw [← before,← after]
  exact minOut

#print axioms settled
end LeanAmmV2.Compiled.Flow.Settlement
