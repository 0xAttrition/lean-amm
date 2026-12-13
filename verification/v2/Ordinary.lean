import Output
import LeanAmmV2.Proofs.Reserves

/-!
# Ordinary swap execution

All local premises of the token-flow theorem concern addresses and transfer
descriptors before a step. No exit observation or monitored return is used.
The token semantics here are the kit's default CPI handler.
-/
namespace LeanAmmV2.Compiled.Flow.Ordinary
open Spec LeanSVM Settlement Coverage CpiFrame
set_option maxHeartbeats 1500000
set_option maxRecDepth 12000

variable {s t u : SvmState} {p : Prog} {code : Array Insn} {m n : Mach}

/-- The instruction writes only below the first vault, or its invocation
    describes a transfer from user to vault (7 to 5) or vault to user (6 to 8).
    Arithmetic on the write range is unbounded, ruling out pointer wrap. -/
def localOK (s : SvmState) (m : Mach) : Insn → Bool
  | .store _ d _ off => decide ((m.reg d + off).toNat + 8 ≤ (recordAt s 5).toNat)
  | .syscall h =>
    if h == 0xd56b5fe9 then decide ((m.reg 1).toNat + 40 ≤ (recordAt s 5).toNat)
    else if h == 0xa22b9c85 then transferOK s m 7 5 || transferOK s m 6 8
    else false
  | _ => true

def Sites (p : Prog) (s : SvmState) : Prop :=
  ∀ m, Visits p.insns (start p s) m → localOK s m (p.insns.getD m.pc .bad)

/-- The same original records are used throughout. -/
structure Movement (s a b : SvmState) : Prop where
  identity : ∀ k ∈ [5,6,7,8], sameIdentity s b k = sameIdentity s a k
  incoming : amount s a 5 ≤ amount s b 5
  outgoing : amount s a 8 ≤ amount s b 8
  pay : amount s b 5 + amount s b 7 = amount s a 5 + amount s a 7
  receive : amount s b 6 + amount s b 8 = amount s a 6 + amount s a 8

theorem Movement.refl : Movement s t t :=
  ⟨fun _ _ => rfl, Nat.le_refl _, Nat.le_refl _, rfl, rfl⟩

theorem Movement.trans {v : SvmState} (a : Movement s t u) (b : Movement s u v) :
    Movement s t v :=
  ⟨fun i hi => (b.identity i hi).trans (a.identity i hi),
   Nat.le_trans a.incoming b.incoming, Nat.le_trans a.outgoing b.outgoing,
   b.pay.trans a.pay, b.receive.trans a.receive⟩

/-- All four protected records lie above direct stores and clock writes admitted by localOK. -/
private theorem distance {parsed : Mach} (layout : InputLaidOut s) (records : ParsedSwap s parsed)
    {i j : Nat} (small : i ≤ 8) (lt : i < j) (hi : j ≤ count s) :
    (recordAt s i).toNat + 160 ≤ (recordAt s j).toNat := by
  induction j with
  | zero => omega
  | succ j ih =>
    have slot := layout.2 j (by unfold count at hi; omega)
    rw [show recordAt s (j+1) = nextAcc s (recordAt s j) from skipV_succ' _ _ _]
    by_cases eq : i = j
    · subst j
      have full := records.full i (by omega)
      have gap := next_gap slot.1 full (slot.2 hi full)
      unfold recordAt at *
      omega
    · have gap := next_ge slot.1 (slot.2 hi)
      have earlier := ih (by omega) (by omega)
      unfold recordAt at *
      omega

private theorem sorted {parsed : Mach} (layout : InputLaidOut s) (records : ParsedSwap s parsed)
    {i : Nat} (lo : 5 ≤ i) (hi : i ≤ 8) : (recordAt s 5).toNat ≤ (recordAt s i).toNat := by
  by_cases eq : i = 5
  · rw [eq]; exact Nat.le_refl _
  have := distance layout records (by decide : 5 ≤ 8) (by omega : 5 < i)
    (Nat.le_trans (by omega : i ≤ 11) records.enough)
  omega

def Above (s t u : SvmState) : Prop :=
  ∀ x : UInt64, (recordAt s 5).toNat ≤ x.toNat → x.toNat + 8 ≤ 2^64 →
    u.readU64 x = t.readU64 x

private theorem above_move {parsed : Mach} (layout : InputLaidOut s) (records : ParsedSwap s parsed)
    (h : Above s t u) : Movement s t u := by
  have hwords (i : Nat) (member : i ∈ ([5,6,7,8] : List Nat)) (off : UInt64) (le : off.toNat ≤ 152) :
      u.readU64 (recordAt s i + off) = t.readU64 (recordAt s i + off) := by
    have indices : 5 ≤ i ∧ i ≤ 8 := by simp at member; omega
    have bottom := sorted layout records indices.1 indices.2
    have top : (recordAt s i).toNat + 2^24 < 2^64 :=
      (layout.2 i (Nat.le_trans (by omega : i ≤ 11) records.enough)).1.2
    apply h <;> rw [UInt64.toNat_add] <;> omega
  have bal (i : Nat) (mem : i ∈ ([5,6,7,8] : List Nat)) :
      amount s u i = amount s t i := congrArg UInt64.toNat (hwords i mem 152 (by decide))
  refine ⟨?_,?_,?_,?_,?_⟩
  · intro i hi
    apply Bool.eq_iff_iff.mpr
    simp only [sameIdentity,List.all_eq_true,unchangedWord]
    have bound : ([8,16,24,32,40,48,56,64,80,88,96,104,112,120,128,136,144] : List UInt64).all
        (fun off => decide (off.toNat ≤ 152)) := by decide
    constructor <;> intro prev off ho <;>
      specialize prev off ho <;>
      simp only [hwords i hi off (of_decide_eq_true (List.all_eq_true.mp bound off ho))] at *
    all_goals exact prev
  · exact Nat.le_of_eq (bal _ (by decide : 5 ∈ ([5,6,7,8] : List Nat))).symm
  · exact Nat.le_of_eq (bal _ (by decide : 8 ∈ ([5,6,7,8] : List Nat))).symm
  · rw [bal 5 (by decide),bal 7 (by decide)]
  · rw [bal 6 (by decide),bal 8 (by decide)]

private theorem separated {a x : UInt64} {size : Nat}
    (below : a.toNat + 8 ≤ (recordAt s 5).toNat)
    (above : (recordAt s 5).toNat ≤ x.toNat) (fits : x.toNat + 8 ≤ 2^64)
    (small : size ≤ 8) : Far x 8 a size :=
  ⟨Or.inr (by omega),fits,by omega⟩

private theorem above_store {a : UInt64} (below : a.toNat + 8 ≤ (recordAt s 5).toNat)
    (size : Nat) (value : UInt64) : Above s t (store t a size value) := by
  intro x lower upper
  unfold store
  split
  · exact r64_w8_far (separated below lower upper (by decide))
  split
  · exact r64_w16_far (separated below lower upper (by decide))
  split
  · exact r64_w32_far (separated below lower upper (by decide))
  exact r64_w64_far (separated below lower upper (by decide))

private theorem above_clock {a rc : UInt64}
    (below : a.toNat + 40 ≤ (recordAt s 5).toNat) (clock : sysGetClock a t = .ok rc u) :
    Above s t u := by
  unfold sysGetClock at clock
  split at clock
  · cases clock; exact fun _ _ _ => rfl
  · cases clock
    intro x lower upper
    have far (off : UInt64) (h : off.toNat ≤ 32) : Far x 8 (a + off) 8 := by
      apply separated _ lower upper (Nat.le_refl _)
      rw [UInt64.toNat_add]
      have := Nat.mod_le (a.toNat + off.toNat) (2^64)
      omega
    rw [r64_w64_far (far 32 (by decide)), r64_w64_far (far 24 (by decide)),
      r64_w64_far (far 16 (by decide)), r64_w64_far (far 8 (by decide)),
      r64_w64_far (separated (by omega) lower upper (by decide))]

private theorem transfer_move {parsed : Mach} {rc : UInt64}
    (layout : InputLaidOut s) (records : ParsedSwap s parsed)
    (model : m.env.cpiHandler = defaultCpiHandler)
    (shape : transferOK s m 7 5 ∨ transferOK s m 6 8)
    (call : invoke m = .ok rc t) : Movement s m.env t := by
  by_cases zero : rc = 0
  · subst rc
    rcases shape with pay | receive
    · obtain ⟨_,_,data,a,b⟩ := transferOK_sound pay
      obtain ⟨debit,credit,ident,other⟩ :=
        transfer_records layout records call model data a b (by decide) (by decide) (by decide)
      have six := other 6 (by decide) (by decide) (by decide)
      have eight := other 8 (by decide) (by decide) (by decide)
      exact ⟨ident,by omega,by omega,by omega,by omega⟩
    · obtain ⟨debit,credit,ident,five,seven⟩ := payout layout records call model receive
      exact ⟨ident,by omega,by omega,by omega,by omega⟩
  · rw [(sysInvokeSignedC_preserves_non_writable _ _ _ _ _ _ _ _ call).1 zero]
    exact Movement.refl

private theorem syscall_move {parsed : Mach} {rc h : UInt64}
    (layout : InputLaidOut s) (records : ParsedSwap s parsed)
    (model : m.env.cpiHandler = defaultCpiHandler)
    (localCheck : localOK s m (.syscall h))
    (call : Spec.syscall h m.reg m.env = some (rc,t)) : Movement s m.env t := by
  simp only [localOK,beq_iff_eq] at localCheck
  split at localCheck
  · subst h
    cases act : sysGetClock (m.reg 1) m.env with
    | ok result after =>
      simp [Spec.syscall,act] at call
      rw [← call.2]
      exact above_move layout records (above_clock (of_decide_eq_true localCheck) act)
    | err => simp [Spec.syscall,act] at call
  split at localCheck
  · subst h
    cases act : sysInvokeSignedC (m.reg 1) (m.reg 2) (m.reg 3) (m.reg 4) (m.reg 5) m.env with
    | ok result after =>
      simp [Spec.syscall,act] at call
      rw [← call.2]
      simp only [Bool.or_eq_true] at localCheck
      exact transfer_move layout records model localCheck act
    | err => simp [Spec.syscall,act] at call
  contradiction

theorem step_move {parsed : Mach} (layout : InputLaidOut s) (records : ParsedSwap s parsed)
    (model : m.env.cpiHandler = defaultCpiHandler)
    (localCheck : localOK s m (code.getD m.pc .bad))
    (st : step code m = .running n) : Movement s m.env n.env := by
  unfold step at st
  dsimp only at st
  cases i : code.getD m.pc .bad <;> rw [i] at st localCheck <;> dsimp only at st
  case store =>
    cases st
    exact above_move layout records (above_store (of_decide_eq_true localCheck) _ _)
  case syscall =>
    split at st
    · rename_i _ _ call
      cases st
      exact syscall_move layout records model localCheck call
    · contradiction
  all_goals
    repeat' split at st
    all_goals first | contradiction | (cases st; exact Movement.refl)

theorem path_move {parsed : Mach} (layout : InputLaidOut s) (records : ParsedSwap s parsed)
    (known : Output.supportedCode p.insns) (model : s.cpiHandler = defaultCpiHandler)
    (sites : Sites p s) (here : Visits p.insns (start p s) m)
    (path : Visits p.insns m n) : Movement s m.env n.env := by
  obtain ⟨steps,reach⟩ := path
  induction steps generalizing m with
  | zero => simp [advance] at reach; subst n; exact Movement.refl
  | succ k ih =>
    cases st : step p.insns m with
    | running v =>
      simp only [advance,st] at reach
      have handler : m.env.cpiHandler = defaultCpiHandler := (Output.visits_preserve known here).trans model
      exact (step_move layout records handler (sites _ here) st).trans
        (ih (here.trans (.one st)) reach)
    | _ => simp [advance,st] at reach

-- Only stores and clock writes need the helper-stack hypothesis. For
-- invokes we derive isolation from the two balance addresses themselves.
def stackOK (s : SvmState) (m : Mach) (i : Insn) : Bool :=
  if 1 < m.frames.length then
    match i with
    | .syscall h => h == 0xa22b9c85 || accessOK s m i
    | _ => accessOK s m i
  else true

def HelperSites (p : Prog) (s : SvmState) : Prop :=
  ∀ m, Visits p.insns (start p s) m → stackOK s m (p.insns.getD m.pc .bad)

private theorem place {parsed : Mach} (layout : InputLaidOut s) (records : ParsedSwap s parsed)
    {i : Nat} (small : i ≤ 8) : Within s (recordAt s i + 152) 8 := by
  have lt := distance layout records small
    (Nat.lt_of_lt_of_le (by omega : i < 11) records.enough) (Nat.le_refl _)
  have reg : InRegion (recordAt s i) :=
    (layout.2 i (Nat.le_trans (by omega : i ≤ 11) records.enough)).1
  change (recordAt s i).toNat + 160 ≤ (lengthAt s).toNat at lt
  obtain ⟨lo,hi⟩ := reg
  have addr : lower = 0x200001ff0 := by decide
  unfold Within
  rw [addr,UInt64.toNat_add]
  simp only [UInt64.toNat_ofNat]
  omega

private theorem distinct {parsed : Mach} (layout : InputLaidOut s) (records : ParsedSwap s parsed)
    {i j : Nat} (a : i ≤ 8) (b : j ≤ 8) (ne : i ≠ j) :
    Far (recordAt s i + 152) 8 (recordAt s j + 152) 8 := by
  have left := Nat.le_trans (by omega : i ≤ 11) records.enough
  have right := Nat.le_trans (by omega : j ≤ 11) records.enough
  have lt : InRegion (recordAt s i) := (layout.2 i left).1
  have rt : InRegion (recordAt s j) := (layout.2 j right).1
  unfold Far
  simp only [UInt64.toNat_add,UInt64.toNat_ofNat]
  unfold InRegion at lt rt
  rcases Nat.lt_or_gt.mp ne with h | h
  · have := distance layout records a h right
    omega
  · have := distance layout records b h left
    omega

private theorem transfer_isolated {parsed : Mach} {rc : UInt64} {i j : Nat}
    (layout : InputLaidOut s) (records : ParsedSwap s parsed)
    (model : m.env.cpiHandler = defaultCpiHandler)
    (shape : transferOK s m i j) (a : i ≤ 8) (b : j ≤ 8) (ne : j ≠ i)
    (call : invoke m = .ok rc t) : Unchanged s m.env t := by
  by_cases zero : rc = 0
  · subst rc
    obtain ⟨src,dst,data,srcAddr,dstAddr⟩ := transferOK_sound shape
    have srcWord : balance src = recordAt s i + 152 := by rw [balance,srcAddr,UInt64.add_assoc]; rfl
    have dstWord : balance dst = recordAt s j + 152 := by rw [balance,dstAddr,UInt64.add_assoc]; rfl
    have apart : Far (balance dst) 8 (balance src) 8 := by
      rw [srcWord,dstWord]
      exact distinct layout records b a ne
    obtain ⟨post,_⟩ := transfer_effect call model data apart
    intro x hx
    rw [post]
    unfold moved
    dsimp only
    rw [srcWord,dstWord,r64_w64_far ((place layout records b).far hx),
      r64_w64_far ((place layout records a).far hx)]
  · rw [(sysInvokeSignedC_preserves_non_writable _ _ _ _ _ _ _ _ call).1 zero]
    exact fun _ _ => rfl

private theorem isolated {parsed : Mach}
    (layout : InputLaidOut s) (records : ParsedSwap s parsed)
    (model : m.env.cpiHandler = defaultCpiHandler)
    (localCheck : localOK s m (code.getD m.pc .bad))
    (stack : stackOK s m (code.getD m.pc .bad))
    (deep : 1 < m.frames.length)
    (st : step code m = .running n) : Unchanged s m.env n.env := by
  by_cases inv : code.getD m.pc .bad = .syscall 0xa22b9c85
  · simp only [inv,localOK,beq_iff_eq,show (0xa22b9c85 : UInt64) ≠ 0xd56b5fe9 by decide,
      ↓reduceIte,Bool.or_eq_true] at localCheck
    cases act : sysInvokeSignedC (m.reg 1) (m.reg 2) (m.reg 3) (m.reg 4) (m.reg 5) m.env with
    | ok result after =>
      simp [step,inv,syscall,act] at st
      subst n
      rcases localCheck with a | b
      · exact transfer_isolated layout records model a (by decide) (by decide) (by decide) act
      · exact transfer_isolated layout records model b (by decide) (by decide) (by decide) act
    | err => simp [step,inv,syscall,act] at st
  · refine unchanged_step ?_ st
    simp only [stackOK,deep,↓reduceIte] at stack
    cases i : code.getD m.pc .bad <;> rw [i] at stack inv <;> simp_all only
      [Bool.or_eq_true,beq_iff_eq,Insn.syscall.injEq,false_or]

private theorem nested_isolated {parsed : Mach} (layout : InputLaidOut s) (records : ParsedSwap s parsed)
    (known : Output.supportedCode p.insns) (model : s.cpiHandler = defaultCpiHandler)
    (sites : Sites p s) (stack : HelperSites p s) (here : Visits p.insns (start p s) m)
    (path : Nested p.insns 1 m n) : Unchanged s m.env n.env := by
  induction path with
  | done => exact fun _ _ => rfl
  | next deep st _ ih =>
    have one := isolated layout records ((Output.visits_preserve known here).trans model)
      (sites _ here) (stack _ here) deep st
    have rest := ih (here.trans (.one st))
    exact fun x hx => (rest x hx).trans (one x hx)

theorem calls {parsed : Mach} (layout : InputLaidOut s) (records : ParsedSwap s parsed)
    (known : Output.supportedCode p.insns) (model : s.cpiHandler = defaultCpiHandler)
    (sites : Sites p s) (stack : HelperSites p s) : SwapCalls p s := by
  intro a b t target reach _ _ _ _ call _ depth _ _ st path
  have same := nested_isolated layout records known model sites stack (reach.trans (.one st)) path
  simp [step,call,depth] at st
  subst t
  exact same.stable layout

/-- A successful, ordinary interpreter run obeys the exit minimum and
    conserves both token pairs under local pre-instruction conditions.
    In particular there is no requirement that a balance at a selected
    PC already equals the entry or exit balance. -/
theorem settled {fuel : Nat} (hp : p.entry = 0)
    (check : swapOK p.insns) (writes : swapWritesOK p.insns)
    (known : Output.supportedCode p.insns) (tag : IsTag s 3)
    (model : s.cpiHandler = defaultCpiHandler)
    (sites : Sites p s) (stack : HelperSites p s)
    (run : Spec.run p fuel (start p s) = some (.exit 0 t)) :
    Movement s s t ∧ (∀ k ∈ [5,6,7,8], sameIdentity s t k) ∧
    amount s s 8 + (s.readU64 (ix s + 10)).toNat ≤ amount s t 8 := by
  obtain ⟨tr⟩ := swap_success hp check tag run
  have cm := calls tag.1 tr.saved.2 known model sites stack
  obtain ⟨_,minimum,before,after⟩ := tr.identify tag.1 writes cm
  have toFirst := ((tr.startSetup.trans tr.setupFee).trans tr.feeRate).trans tr.rateBefore
  have toSecond := toFirst.trans tr.payout
  have tail := (tr.afterGuard.trans tr.guardPassed).trans tr.passedFinish
  have initial : Movement s s tr.before.env :=
    path_move tag.1 tr.saved.2 known model sites Visits.refl toFirst
  have middle := path_move tag.1 tr.saved.2 known model sites toFirst tr.payout
  have final : Movement s tr.after.env t := by
    have h := path_move tag.1 tr.saved.2 known model sites toSecond tail
    rw [tr.done.2.2] at h
    exact h
  have total := (initial.trans middle).trans final
  refine ⟨total,?_,?_⟩
  · intro k h
    rw [total.identity k h]
    simp [sameIdentity,unchangedWord]
  · have min := tr.slippage
    unfold tokenAmount at min
    rw [minimum,before,after] at min
    exact Nat.le_trans (Nat.add_le_add_right initial.outgoing _) (Nat.le_trans min final.outgoing)

#print axioms calls
#print axioms settled

/-- A way to discharge the two universal site hypotheses for an individual
    input. This reads no final-state balance and compares no before/after pair.
    It is optional, and is not a premise of the theorem above. -/
def inspectSites (code : Array Insn) (s : SvmState) : Nat → Mach → Bool
  | 0, _ => false
  | k+1, a =>
    localOK s a (code.getD a.pc .bad) && stackOK s a (code.getD a.pc .bad) &&
    match step code a with
    | .running b => inspectSites code s k b
    | _ => true

private theorem inspect_sound {fuel : Nat} (ok : inspectSites code s fuel m) :
    ∀ a, Visits code m a → localOK s a (code.getD a.pc .bad) ∧ stackOK s a (code.getD a.pc .bad) := by
  induction fuel generalizing m with
  | zero => contradiction
  | succ fuel ih =>
    simp only [inspectSites,Bool.and_eq_true] at ok
    rintro a ⟨_ | n,path⟩
    · simp [advance] at path
      subst a
      exact ok.1
    · cases st : step code m with
      | running b =>
        have rest := ok.2
        simp only [st] at rest
        simp only [advance,st] at path
        exact ih rest a ⟨n,path⟩
      | _ => simp [advance,st] at path

theorem inspect_sites {fuel : Nat} (ok : inspectSites p.insns s fuel (start p s)) :
    Sites p s ∧ HelperSites p s :=
  ⟨fun _ h => (inspect_sound ok _ h).1, fun _ h => (inspect_sound ok _ h).2⟩

private theorem inspect_complete {fuel : Nat} {out : Out}
    (ok : runI code fuel m = some out)
    (sites : ∀ a, Visits code m a →
      localOK s a (code.getD a.pc .bad) ∧ stackOK s a (code.getD a.pc .bad)) :
    inspectSites code s fuel m := by
  induction fuel generalizing m with
  | zero => contradiction
  | succ k ih =>
    rw [inspectSites,Bool.and_eq_true,Bool.and_eq_true]
    refine ⟨sites _ Visits.refl,?_⟩
    cases st : step code m with
    | running n =>
      simp only [runI,st] at ok
      exact ih ok (fun _ h => sites _ ((Visits.one st).trans h))
    | _ => rfl

/-- On a terminating run the finite site check characterizes precisely the
    two local reachability conditions, for the same fuel as the ordinary run. -/
theorem site_characterization {fuel : Nat} {out : Out}
    (run : Spec.run p fuel (start p s) = some out) :
    inspectSites p.insns s fuel (start p s) ↔ Sites p s ∧ HelperSites p s :=
  ⟨inspect_sites, fun h => inspect_complete run (fun _ reach => ⟨h.1 _ reach,h.2 _ reach⟩)⟩

/-- A posting is a word-for-word match for the updated pool fields.
    The fee increases are checked separately and must not wrap. -/
def posted (s t : SvmState) (a b c reserve lp pf : UInt64) (charge : Bool) : Bool :=
  let d := poolData s
  t.readU64 (d+a) == reserve &&
  (t.readU64 (d+b)).toNat == (s.readU64 (d+b)).toNat + (if charge then lp.toNat else 0) &&
  (t.readU64 (d+c)).toNat == (s.readU64 (d+c)).toNat + (if charge then pf.toNat else 0)

theorem posted_value {a b c reserve lp pf : UInt64} {charge : Bool}
    (h : posted s t a b c reserve lp pf charge) :
    owed s t a b c + (s.readU64 (poolData s+a)).toNat =
    owed s s a b c + reserve.toNat + (if charge then lp.toNat + pf.toNat else 0) := by
  simp only [posted,Bool.and_eq_true,beq_iff_eq] at h
  unfold owed
  rw [h.1.1]
  cases charge <;> simp only [Bool.false_eq_true,↓reduceIte] at h ⊢ <;> omega

/-- Re-run the source pricing function against the original pool with a
    supplied fee rate. Only user token balances and six pool fields are
    inspected in the exit state. No vault balance is inspected. -/
def postings (s t : SvmState) (fee ri ro vi vo li lo pi po : UInt64)
    (onInput : Bool) : Bool :=
  let d := poolData s
  let net := s.readU64 (ix s + 2)
  match swapStep (s.readU64 (d + ri)) (s.readU64 (d + ro))
      (s.readU64 (d + vi)) (s.readU64 (d + vo)) net fee (Fees.protocolRate fee)
      (s.readU16 (d + pComp)).toUInt64 onInput s with
  | .ok (out,ni,no,lp,pf) _ =>
    amount s t 7 + net.toNat == amount s s 7 &&
    amount s t 8 == amount s s 8 + out.toNat &&
    posted s t ri li pi ni lp pf onInput && posted s t ro lo po no lp pf (!onInput)
  | _ => false

def reconciles (s t : SvmState) (fee : UInt64) : Bool :=
  if dir s = 0 then postings s t fee pResA pResB pVirtA pVirtB pOwedA pOwedB pProtoA pProtoB false
  else postings s t fee pResB pResA pVirtB pVirtA pOwedB pOwedA pProtoB pProtoA
    (s.readU8 (poolData s + pMode) != 0)

/-- Exact excess preservation expressed without subtraction. -/
def Margin (s t : SvmState) (a b c : UInt64) (i : Nat) : Prop :=
  amount s t i + owed s s a b c = amount s s i + owed s t a b c

private theorem postings_margin {fee ri ro vi vo li lo pi po : UInt64} {onInput : Bool}
    (flow : Movement s s t) (books : postings s t fee ri ro vi vo li lo pi po onInput) :
    Margin s t ri li pi 5 ∧ Margin s t ro lo po 6 := by
  unfold postings at books
  dsimp only at books
  split at books
  · rename_i out ni no lp pf result pricing
    simp only [Bool.and_eq_true,beq_iff_eq] at books
    obtain ⟨⟨⟨pay,received⟩,h₁⟩,h₂⟩ := books
    have input := posted_value h₁
    have output := posted_value h₂
    obtain ⟨inflow,outflow⟩ := Proofs.Reserves.swapStep_books pricing
    have pre := flow.pay
    have post := flow.receive
    unfold Margin
    cases onInput <;> simp only [Bool.not_false,Bool.not_true,Bool.false_eq_true,
      ↓reduceIte] at input output inflow outflow <;> constructor <;> omega
  · contradiction

theorem margins {fee : UInt64} (flow : Movement s s t) (books : reconciles s t fee) :
    Margin s t pResA pOwedA pProtoA (vaultA s) ∧ Margin s t pResB pOwedB pProtoB (vaultB s) := by
  unfold reconciles at books
  unfold vaultA vaultB
  split at books
  · rename_i dirEq
    simp only [dirEq,↓reduceIte]
    exact postings_margin flow books
  · rename_i dirNe
    simp only [dirNe,↓reduceIte]
    exact (postings_margin flow books).symm

theorem Margin.coverage {a b c : UInt64} {i : Nat}
    (eq : Margin s t a b c i) (initial : covered s a b c i) : owed s t a b c ≤ amount s t i := by
  have prior : owed s s a b c ≤ amount s s i := initial.2
  unfold Margin at eq
  omega

/-- End-to-end statement in the ordinary interpreter under local write and
    descriptor bounds, the default token model and source price reconciliation.
    Margin equations include any surplus already present on either side. -/
theorem backed {fuel : Nat} {fee : UInt64} (hp : p.entry = 0)
    (check : swapOK p.insns) (writes : swapWritesOK p.insns)
    (solvency : swapCoverageOK p.insns) (known : Output.supportedCode p.insns)
    (tag : IsTag s 3) (model : s.cpiHandler = defaultCpiHandler)
    (sites : Sites p s) (stack : HelperSites p s)
    (run : Spec.run p fuel (start p s) = some (.exit 0 t))
    (books : reconciles s t fee) :
    Movement s s t ∧ (∀ k ∈ [5,6,7,8], sameIdentity s t k) ∧
    amount s s 8 + (s.readU64 (ix s + 10)).toNat ≤ amount s t 8 ∧
    Margin s t pResA pOwedA pProtoA (vaultA s) ∧
    Margin s t pResB pOwedB pProtoB (vaultB s) ∧
    owed s t pResA pOwedA pProtoA ≤ amount s t (vaultA s) ∧
    owed s t pResB pOwedB pProtoB ≤ amount s t (vaultB s) := by
  obtain ⟨flow,ident,minimum⟩ := settled hp check writes known tag model sites stack run
  obtain ⟨ma,mb⟩ := margins flow books
  obtain ⟨a,b⟩ := swap_covered hp solvency tag run
  exact ⟨flow,ident,minimum,ma,mb,ma.coverage a,mb.coverage b⟩

#print axioms margins
#print axioms backed
end LeanAmmV2.Compiled.Flow.Ordinary
