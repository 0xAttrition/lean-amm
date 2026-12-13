import Ordinary

/-!
# Distinguishing wallet debits, vault credits and withheld fees

The source result for pullIn holds for an arbitrary successful transfer
implementation. The accounting result uses explicit transfer conditions
and the real swapStep function. It leaves the fee configuration and the
behavior of other programs as external obligations.
-/
namespace LeanAmmV2.Compiled.Flow.NetFees
open LeanSVM Spec Settlement Coverage Ordinary LeanAmm.Verify
variable {s t : SvmState}

private theorem amount_read {a : AccountView} {x : UInt64}
    (h : amountOf a s = .ok x t) :
    x = s.readU64 (AccountView.dataPtr a + 64) ∧ t = s := by
  unfold amountOf at h
  obtain ⟨_,_,read,rest⟩ := bind_ok h
  obtain ⟨_,_,guard,last⟩ := bind_ok rest
  obtain ⟨_,rfl⟩ := require_ok guard
  cases read
  cases last
  exact ⟨rfl,rfl⟩

theorem measured_credit {prog src mint vault signer : AccountView}
    {gross net extras a0 n : UInt64} {dec : UInt8}
    (ok : pullIn prog src mint vault signer gross dec extras a0 n s = .ok net t) :
    (t.readU64 (AccountView.dataPtr vault + 64)).toNat =
    (s.readU64 (AccountView.dataPtr vault + 64)).toNat + net.toNat := by
  unfold pullIn at ok
  split at ok
  · obtain ⟨rfl,rfl⟩ := pure_ok ok
    simp
  · obtain ⟨before,_,read,h⟩ := bind_ok ok
    obtain ⟨rfl,rfl⟩ := amount_read read
    obtain ⟨_,_,_,h⟩ := bind_ok h
    obtain ⟨after,_,read,h⟩ := bind_ok h
    obtain ⟨rfl,rfl⟩ := amount_read read
    obtain ⟨_,_,guard,out⟩ := bind_ok h
    obtain ⟨bounds,rfl⟩ := require_ok guard
    obtain ⟨rfl,rfl⟩ := pure_ok out
    simp only [decide_eq_true_eq] at bounds
    rw [UInt64.toNat_sub_of_le _ _ bounds, Nat.add_sub_of_le (UInt64.le_iff_toNat_le.mp bounds)]

/-- Active per-transfer fee rule. The epoch lookup and extension decoder
    are outside this definition. A zero rate models fee-free transfers. -/
structure Rule where
  bps : Nat
  cap : Nat
  bounded : bps ≤ 10000

def withheld (r : Rule) (n : Nat) := min r.cap ((n * r.bps + 9999) / 10000)
def credit (r : Rule) (n : Nat) := n - withheld r n

theorem split_amount (r : Rule) (n : Nat) :
    credit r n + withheld r n = n ∧ withheld r n ≤ r.cap := by
  have h := Nat.mul_le_mul_left n r.bounded
  unfold credit withheld
  omega

/-- Compute the amount priced by the AMM from the gross debit and a
    supplied transfer rule. A successful source read plus a conforming vault
    delta determines that quantity even for a custom transfer handler. -/
theorem priced_credit {prog src mint vault signer : AccountView}
    {gross net extras a0 n : UInt64} {dec : UInt8} (r : Rule)
    (ok : pullIn prog src mint vault signer gross dec extras a0 n s = .ok net t)
    (received : (t.readU64 (vault.dataPtr + 64)).toNat + withheld r gross.toNat =
      (s.readU64 (vault.dataPtr + 64)).toNat + gross.toNat) :
    net.toNat = credit r gross.toNat := by
  have measured := measured_credit ok
  have split := (split_amount r gross.toNat).1
  omega

/-- Reconcile a concrete execution. Account 7 pays the gross amount, 5 receives
    its spendable part, 6 pays the priced output and 8 receives its spendable
    part. These are explicit external conditions. Neither final liability nor
    either vault surplus is compared with the opening value here. -/
def checks (s t : SvmState) (incoming outgoing : Rule)
    (fee ri ro vi vo li lo pi po : UInt64) (onInput : Bool) : Bool :=
  let d := poolData s
  let gross := (s.readU64 (ix s + 2)).toNat
  let net := credit incoming gross
  match swapStep (s.readU64 (d + ri)) (s.readU64 (d + ro))
      (s.readU64 (d + vi)) (s.readU64 (d + vo)) (UInt64.ofNat net)
      fee (Fees.protocolRate fee) (s.readU16 (d + pComp)).toUInt64 onInput s with
  | .ok (out,ni,no,lp,pf) _ =>
    net > 0 && amount s t 7 + gross == amount s s 7 &&
    amount s t 5 + withheld incoming gross == amount s s 5 + gross &&
    amount s t 6 + out.toNat == amount s s 6 &&
    amount s t 8 + withheld outgoing out.toNat == amount s s 8 + out.toNat &&
    posted s t ri li pi ni lp pf onInput && posted s t ro lo po no lp pf (!onInput)
  | _ => false

def reconciled (s t : SvmState) (incoming outgoing : Rule) (fee : UInt64) : Bool :=
  if dir s = 0 then checks s t incoming outgoing fee pResA pResB pVirtA pVirtB pOwedA pOwedB pProtoA pProtoB false
  else checks s t incoming outgoing fee pResB pResA pVirtB pVirtA pOwedB pOwedA pProtoB pProtoA
    (s.readU8 (poolData s + pMode) != 0)

def Conserved (s t : SvmState) (i o : Rule) : Prop :=
  amount s t 5 + amount s t 7 + withheld i (s.readU64 (ix s + 2)).toNat =
    amount s s 5 + amount s s 7 ∧
  amount s t 6 + amount s t 8 + withheld o (amount s s 6 - amount s t 6) =
    amount s s 6 + amount s s 8

variable {i o : Rule} {fee : UInt64}

private theorem books {ri ro vi vo li lo pi po : UInt64} {onInput : Bool}
    (ok : checks s t i o fee ri ro vi vo li lo pi po onInput) :
    Conserved s t i o ∧ Margin s t ri li pi 5 ∧ Margin s t ro lo po 6 := by
  unfold checks at ok
  dsimp only at ok
  split at ok
  · rename_i out ni no lp pf result pricing
    simp only [Bool.and_eq_true,beq_iff_eq] at ok
    obtain ⟨⟨⟨⟨⟨⟨_,debited⟩,received⟩,paid⟩,credited⟩,h₁⟩,h₂⟩ := ok
    have input := posted_value h₁
    have output := posted_value h₂
    obtain ⟨inflow,outflow⟩ := Proofs.Reserves.swapStep_books pricing
    have split := (split_amount i (s.readU64 (ix s + 2)).toNat).1
    have lt : credit i (s.readU64 (ix s + 2)).toNat < 2^64 :=
      Nat.lt_of_le_of_lt (Nat.sub_le _ _) (s.readU64 (ix s + 2)).toNat_lt
    rw [UInt64.toNat_ofNat_of_lt' lt] at inflow
    refine ⟨?_,?_⟩
    · unfold Conserved
      rw [show amount s s 6 - amount s t 6 = out.toNat by omega]
      constructor <;> omega
    · unfold Margin
      cases onInput <;> simp only [Bool.not_false,Bool.not_true,Bool.false_eq_true,
        ↓reduceIte] at input output inflow outflow <;> constructor <;> omega
  · contradiction

/-- Successful ordinary interpreter exit and the compiled entry coverage
    check supply the opening bounds. No default CPI handler is required. -/
theorem backed {p : Prog} {fuel : Nat} (hp : p.entry = 0)
    (solvent : swapCoverageOK p.insns) (tag : IsTag s 3)
    (run : Spec.run p fuel (start p s) = some (.exit 0 t))
    (ok : reconciled s t i o fee) :
    Conserved s t i o ∧
    Margin s t pResA pOwedA pProtoA (vaultA s) ∧
    Margin s t pResB pOwedB pProtoB (vaultB s) ∧
    owed s t pResA pOwedA pProtoA ≤ amount s t (vaultA s) ∧
    owed s t pResB pOwedB pProtoB ≤ amount s t (vaultB s) := by
  obtain ⟨a,b⟩ := swap_covered hp solvent tag run
  suffices h : Conserved s t i o ∧
      Margin s t pResA pOwedA pProtoA (vaultA s) ∧
      Margin s t pResB pOwedB pProtoB (vaultB s) from
    ⟨h.1, h.2.1, h.2.2, h.2.1.coverage a, h.2.2.coverage b⟩
  unfold reconciled at ok
  unfold vaultA vaultB
  split at ok
  · rename_i h
    simp only [h,↓reduceIte]
    exact books ok
  · rename_i h
    simp only [h,↓reduceIte]
    exact ⟨(books ok).1,(books ok).2.symm⟩

#print axioms measured_credit
#print axioms priced_credit
#print axioms split_amount
#print axioms backed
end LeanAmmV2.Compiled.Flow.NetFees
