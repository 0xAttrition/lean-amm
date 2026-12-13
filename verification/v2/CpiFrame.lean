import Settlement

/-!
# CPI writeback for v2 swap records

The mask theorem quantifies over arbitrary handlers, including proposed
changes to account lengths. It needs only pre-call descriptor separation.
The stronger transfer results below use the pinned LeanSVM token model.
No equivalence with a deployed token program or hook is assumed or proved.
-/
namespace LeanAmmV2.Compiled.Flow.CpiFrame
open Spec LeanSVM Settlement
set_option maxRecDepth 8000
set_option maxHeartbeats 1200000

abbrev Mem := UInt64 → UInt8

def invocation (m : Mach) :=
  decodeCpiInvocation m.env.mem (m.reg 1) (m.reg 2) (m.reg 3) (m.reg 4) (m.reg 5)

def invoke (m : Mach) := sysInvokeSignedC (m.reg 1) (m.reg 2) (m.reg 3) (m.reg 4) (m.reg 5) m.env

variable {m : Mach} {s t : SvmState} {x rc : UInt64}

-- A key or read-only descriptor is insufficient on its own. Every writable
-- account, including extra accounts, must be unable to alias the requested bytes.
def separated (x : UInt64) (n : Nat) (i : CpiAccountInfo) : Prop :=
  i.isWritable = true →
    Far x n i.lamportsPtr 8 ∧ Far x n i.ownerPtr 32 ∧
    Far x n (i.infoPtr + 16) 8 ∧ Far x n (i.lamportsPtr + 8) 8 ∧
    Far x n i.dataPtr (i.dataLen.toNat + 10240)

instance (x : UInt64) (n : Nat) (i : CpiAccountInfo) : Decidable (separated x n i) := by
  unfold separated Far
  infer_instance

def clear (m : Mach) (x : UInt64) (n : Nat) : Bool :=
  (invocation m).infos.all fun i => decide (separated x n i)

private theorem excludes {n size j : Nat} {a len : UInt64} (h : Far x n a size)
    (bound : len.toNat ≤ size) (atByte : j < n) : ¬ x + UInt64.ofNat j - a < len := by
  intro inside
  have d := UInt64.lt_iff_toNat_lt.mp inside
  have ne := far_ne h atByte (Nat.lt_of_lt_of_le d bound)
  rw [UInt64.ofNat_toNat,UInt64.add_comm a,UInt64.sub_add_cancel] at ne
  exact ne rfl

private theorem enlarged (old newLen : UInt64) :
    (if newLen > old then if newLen ≤ old + 10240 then newLen else old + 10240
      else old).toNat ≤ old.toNat + 10240 := by
  have h : (old + 10240).toNat ≤ old.toNat + 10240 := by
    rw [UInt64.toNat_add]
    exact Nat.mod_le _ _
  split
  · split
    · rename_i valid
      exact Nat.le_trans (UInt64.le_iff_toNat_le.mp valid) h
    · exact h
  · omega

/-- No assumption on the callee or proposed memory. The conclusion applies
    after successful calls and after calls reporting an error code. -/
theorem clear_bytes {n : Nat} (call : invoke m = .ok rc t) (check : clear m x n) :
    ∀ j < n, t.mem (x + UInt64.ofNat j) = m.env.mem (x + UInt64.ofNat j) := by
  intro j hj
  apply (sysInvokeSignedC_preserves_non_writable _ _ _ _ _ _ _ _ call).2
  apply List.any_eq_false.mpr
  intro i hi
  by_cases hw : i.isWritable
  · obtain ⟨lam,own,inf,len,data⟩ := of_decide_eq_true (List.all_eq_true.mp check i hi) hw
    have h₁ := excludes lam (len := 8) (by decide) hj
    have h₂ := excludes own (len := 32) (by decide) hj
    have h₃ := excludes inf (len := 8) (by decide) hj
    have h₄ := excludes len (len := 8) (by decide) hj
    have h₅ := excludes data (enlarged i.dataLen
      (memReadU64 (m.env.cpiHandler m.env.mem (invocation m)).2 (i.infoPtr + 16))) hj
    simp only [invocation] at h₅
    simp [cpiAccountWritable,hw,h₁,h₂,h₃,h₄]
    exact UInt64.not_lt.mp h₅
  · simp [cpiAccountWritable,hw]

theorem clear_word (call : invoke m = .ok rc t) (check : clear m x 8) :
    t.readU64 x = m.env.readU64 x := read64_congr (clear_bytes call check)

#print axioms clear_bytes

-- The two token program IDs tested by the pinned default handler.
def tokenId (s : SvmState) (p : UInt64) : Bool :=
  let w₀ := memReadU64 s.mem p
  let w₁ := memReadU64 s.mem (p + 8)
  let w₂ := memReadU64 s.mem (p + 16)
  let w₃ := memReadU64 s.mem (p + 24)
  (w₀ == 0x93a165d7e1f6dd06 && w₁ == 0xac79ebce46e1cbd9 &&
    w₂ == 0x91375b5fed85b41c && w₃ == 0xa900ff7e85f58c3a) ||
  (w₀ == 0xde8f75eee1f6dd06 && w₁ == 0xdacd6ce4bc5d4218 &&
    w₂ == 0x270db9834dfc1ab6 && w₃ == 0xfc8ba1d828f9bdfe)

def balance (i : CpiAccountInfo) := i.dataPtr + 64

-- Enough data for the balance, and the growth cap does not wrap.
def fits (i : CpiAccountInfo) : Prop :=
  72 ≤ i.dataLen.toNat ∧ i.dataLen.toNat + 10240 < 2^64

structure Transfer (s : SvmState) (inv : CpiInvocation) (src dst : CpiAccountInfo) : Prop where
  program : tokenId s inv.progKeyPtr
  opcode : s.mem inv.dataPtr = 12
  size : 10 ≤ inv.dataLen
  accounts : ∃ mint auth tail, inv.infos = src :: mint :: dst :: auth :: tail
  source : fits src
  destination : fits dst

variable {src dst : CpiAccountInfo} {inv : CpiInvocation}

private theorem token_not_system {p : UInt64} (h : tokenId s p) :
    (memReadU64 s.mem p ||| memReadU64 s.mem (p+8) ||| memReadU64 s.mem (p+16) |||
      memReadU64 s.mem (p+24) == 0) = false := by
  simp only [tokenId,Bool.or_eq_true,Bool.and_eq_true,beq_iff_eq] at h
  rcases h with ⟨⟨⟨a,b⟩,c⟩,d⟩ | ⟨⟨⟨a,b⟩,c⟩,d⟩ <;> rw [a,b,c,d] <;> decide

private theorem raw_word (s : SvmState) (a v : UInt64) :
    memWriteU64 s.mem a v = (s.writeU64 a v).mem := by
  funext x
  have cast :
      v.toUInt32.toUInt16.toUInt8 = v.toUInt8 ∧
      (v.toUInt32.toUInt16 >>> 8).toUInt8 = (v >>> 8).toUInt8 ∧
      (v.toUInt32 >>> 16).toUInt16.toUInt8 = (v >>> 16).toUInt8 ∧
      ((v.toUInt32 >>> 16).toUInt16 >>> 8).toUInt8 = (v >>> 24).toUInt8 ∧
      (v >>> 32).toUInt32.toUInt16.toUInt8 = (v >>> 32).toUInt8 ∧
      ((v >>> 32).toUInt32.toUInt16 >>> 8).toUInt8 = (v >>> 40).toUInt8 ∧
      ((v >>> 32).toUInt32 >>> 16).toUInt16.toUInt8 = (v >>> 48).toUInt8 ∧
      (((v >>> 32).toUInt32 >>> 16).toUInt16 >>> 8).toUInt8 = (v >>> 56).toUInt8 := by
    refine ⟨?_,?_,?_,?_,?_,?_,?_,?_⟩
    all_goals
      apply UInt8.toNat_inj.mp
      simp [UInt64.toNat_shiftRight,UInt32.toNat_shiftRight,UInt16.toNat_shiftRight,
        UInt64.toNat_toUInt32,UInt32.toNat_toUInt16,UInt16.toNat_toUInt8,
        UInt64.toNat_toUInt8,Nat.shiftRight_eq_div_pow]
      <;> omega
  obtain ⟨a₀,a₁,a₂,a₃,a₄,a₅,a₆,a₇⟩ := cast
  simp only [memWriteU64,memWriteU8,SvmState.writeU64,SvmState.writeU32,SvmState.writeU16,
    SvmState.writeU8,UInt64.add_assoc,a₀,a₁,a₂,a₃,a₄,a₅,a₆,a₇]
  rfl

def requested (s : SvmState) (inv : CpiInvocation) := s.readU64 (inv.dataPtr + 1)

def moved (s : SvmState) (src dst : CpiAccountInfo) (q : UInt64) : SvmState :=
  let debit := s.readU64 (balance src) - q
  let credit := s.readU64 (balance dst) + q
  (s.writeU64 (balance src) debit).writeU64 (balance dst) credit

/-- Decode only success of the pinned default handler. The two arithmetic
    guards come from its branches and are not premises of the theorem. -/
private theorem default_success (shape : Transfer s inv src dst)
    (apart : Far (balance dst) 8 (balance src) 8)
    (ok : (defaultCpiHandler s.mem inv).1 = 0) :
    src.isWritable ∧ dst.isWritable ∧ requested s inv ≤ s.readU64 (balance src) ∧
    s.readU64 (balance dst) ≤ s.readU64 (balance dst) + requested s inv ∧
    (defaultCpiHandler s.mem inv).2 = (moved s src dst (requested s inv)).mem := by
  obtain ⟨mint,auth,tail,infos⟩ := shape.accounts
  have system := token_not_system shape.program
  have token := shape.program
  unfold tokenId at token
  have len : ¬inv.dataLen < 10 := UInt64.not_lt.mpr shape.size
  have nonempty : ¬inv.dataLen < 1 := UInt64.not_lt.mpr (UInt64.le_trans (by decide) shape.size)
  simp only [defaultCpiHandler,system,token,Bool.false_eq_true,↓reduceIte,nonempty,
    shape.opcode,beq_self_eq_true,len,infos] at ok ⊢
  split at ok
  · exact False.elim ((by decide : (1 : UInt64) ≠ 0) ok)
  · rename_i flags
    simp only [flags,Bool.false_eq_true,↓reduceIte]
    simp at flags
    split at ok
    · exact False.elim ((by decide : (1 : UInt64) ≠ 0) ok)
    · rename_i debit
      simp only [debit,↓reduceIte]
      have same : memReadU64 (memWriteU64 s.mem (src.dataPtr + 64)
          (memReadU64 s.mem (src.dataPtr + 64) - memReadU64 s.mem (inv.dataPtr + 1)))
          (dst.dataPtr + 64) = s.readU64 (balance dst) := by
        rw [raw_word]
        exact r64_w64_far apart
      rw [same] at ok ⊢
      split at ok
      · exact False.elim ((by decide : (1 : UInt64) ≠ 0) ok)
      · rename_i credit
        refine ⟨flags.1.1,flags.1.2,UInt64.not_lt.mp debit,UInt64.not_lt.mp credit,?_⟩
        simp only [credit,↓reduceIte,raw_word]
        rfl

-- Despite the handler's proposed length, the mask admits every preexisting
-- balance byte of a writable token buffer whose growth cap fits in UInt64.
private theorem admits (proposed : Mem) (i : CpiAccountInfo)
    (room : fits i) (write : i.isWritable) {j : Nat} (hj : j < 8) :
    cpiAccountWritable proposed i (balance i + UInt64.ofNat j) := by
  have inside : balance i + UInt64.ofNat j - i.dataPtr < i.dataLen := by
    unfold balance
    rw [UInt64.add_assoc,UInt64.add_comm i.dataPtr,UInt64.add_sub_cancel]
    apply UInt64.lt_iff_toNat_lt.mpr
    rw [UInt64.toNat_add,UInt64.toNat_ofNat']
    have := room.1
    simp only [UInt64.toNat_ofNat]
    omega
  have roomier : i.dataLen ≤ i.dataLen + 10240 := by
    apply UInt64.le_iff_toNat_le.mpr
    rw [UInt64.toNat_add]
    have := room.2
    simp only [UInt64.toNat_ofNat]
    omega
  simp only [cpiAccountWritable,write,Bool.not_true,Bool.false_eq_true,↓reduceIte,
    Bool.or_eq_true,decide_eq_true_eq]
  right
  split
  · rename_i large
    split
    · exact UInt64.lt_trans inside large
    · exact UInt64.lt_of_lt_of_le inside roomier
  · exact inside

private theorem mask_complete (shape : Transfer s inv src dst)
    (left : src.isWritable) (right : dst.isWritable) (q : UInt64) :
    let proposed := (moved s src dst q).mem
    (fun a => if cpiAddrWritable proposed inv.infos a then proposed a else s.mem a) = proposed := by
  intro proposed
  obtain ⟨mint,auth,tail,infos⟩ := shape.accounts
  funext a
  split
  · rfl
  · rename_i blocked
    have outside : ∀ i ∈ inv.infos, fits i → i.isWritable →
        ∀ j < 8, a ≠ balance i + UInt64.ofNat j := by
      intro i hi room write j hj eq
      apply blocked
      rw [eq]
      exact List.any_eq_true.mpr ⟨i,hi,admits proposed i room write hj⟩
    have hd := outside dst (by simp [infos]) shape.destination right
    have hs := outside src (by simp [infos]) shape.source left
    unfold proposed moved
    dsimp only
    rw [mem_w64_far _ _ _ _ hd,mem_w64_far _ _ _ _ hs]

private theorem returned (call : invoke m = .ok 0 t) :
    let reply := m.env.cpiHandler m.env.mem (invocation m)
    reply.1 = 0 ∧
      t = { m.env with mem := fun a =>
        if cpiAddrWritable reply.2 (invocation m).infos a then reply.2 a else m.env.mem a } := by
  unfold invoke sysInvokeSignedC at call
  split at call
  · cases call
  · dsimp only at call
    split at call
    · rename_i h
      have rc := (SvmStep.ok.inj call).1
      simp [rc] at h
    · rename_i h
      cases call
      exact ⟨by simpa [invocation] using h, rfl⟩

/-- A successful model invocation is exactly two word stores after applying
    the runtime's writeback mask. Both equations are in natural numbers. -/
theorem transfer_effect (call : invoke m = .ok 0 t)
    (model : m.env.cpiHandler = defaultCpiHandler)
    (shape : Transfer m.env (invocation m) src dst)
    (apart : Far (balance dst) 8 (balance src) 8) :
    let q := requested m.env (invocation m)
    t = moved m.env src dst q ∧
      (t.readU64 (balance src)).toNat + q.toNat = (m.env.readU64 (balance src)).toNat ∧
      (t.readU64 (balance dst)).toNat = (m.env.readU64 (balance dst)).toNat + q.toNat := by
  obtain ⟨ok,result⟩ := returned call
  rw [model] at ok result
  obtain ⟨ws,wd,debit,credit,proposed⟩ := default_success shape apart ok
  rw [proposed,mask_complete shape ws wd] at result
  have effect : t = moved m.env src dst (requested m.env (invocation m)) := result
  refine ⟨effect,?_,?_⟩
  · have reverse : Far (balance src) 8 (balance dst) 8 := by
      obtain ⟨h,b,a⟩ := apart
      exact ⟨h.symm,a,b⟩
    rw [effect]
    unfold moved
    dsimp only
    rw [r64_w64_far reverse,Kit.readU64_writeU64_same,UInt64.toNat_sub_of_le _ _ debit]
    exact Nat.sub_add_cancel (UInt64.le_iff_toNat_le.mp debit)
  · rw [effect]
    unfold moved
    dsimp only
    rw [Kit.readU64_writeU64_same]
    have h := UInt64.toNat_sub_of_le _ _ credit
    rw [UInt64.add_comm,UInt64.add_sub_cancel] at h
    rw [UInt64.add_comm] at h
    have := UInt64.le_iff_toNat_le.mp credit
    omega

#print axioms transfer_effect

variable {parsed : Mach} {i j : Nat}

-- The compiled parser supplies full records through index nine. Everything
-- here uses their original addresses, even when intervening memory changed.
private theorem gap (layout : InputLaidOut s) (records : ParsedSwap s parsed)
    (ij : i < j) (hj : j ≤ 9) :
    (recordAt s i).toNat + 160 ≤ (recordAt s j).toNat := by
  induction j with
  | zero => omega
  | succ j ih =>
    have enough : j < (s.readU64 0x400000000).toNat :=
      Nat.lt_of_lt_of_le (by omega) records.enough
    have slot := layout.2 j (Nat.le_of_lt enough)
    have full := records.full j (by omega)
    have step : (recordAt s j).toNat + (s.readU64 (recordAt s j + 80)).toNat + 10336 ≤
        (recordAt s (j+1)).toNat := by
      rw [show recordAt s (j+1) = nextAcc s (recordAt s j) from skipV_succ' _ _ _]
      exact next_gap slot.1 full (slot.2 enough full)
    by_cases atIndex : i = j
    · subst i
      omega
    · have prior := ih (by omega) (by omega)
      omega

private theorem space (layout : InputLaidOut s) (records : ParsedSwap s parsed)
    (hi : i ≤ 9) : (recordAt s i).toNat + 2^24 < 2^64 :=
  (layout.2 i (Nat.le_trans (Nat.le_trans hi (by decide)) records.enough)).1.2

-- The entire prefix through token authority (inclusive) is separate from
-- every balance word, including that of the very same account.
private theorem prefix_far (layout : InputLaidOut s) (records : ParsedSwap s parsed)
    (hi : i ≤ 9) (hj : j ≤ 9) {off : UInt64} (small : off.toNat ≤ 144) :
    Far (recordAt s i + off) 8 (recordAt s j + 152) 8 := by
  have left := space layout records hi
  have right := space layout records hj
  unfold Far
  simp only [UInt64.toNat_add,UInt64.toNat_ofNat]
  by_cases eq : i = j
  · subst j
    omega
  · rcases Nat.lt_or_gt.mp eq with h | h
    · have := gap layout records h hj
      omega
    · have := gap layout records h hi
      omega

private theorem balances_far (layout : InputLaidOut s) (records : ParsedSwap s parsed)
    (hi : i ≤ 9) (hj : j ≤ 9) (ne : i ≠ j) :
    Far (recordAt s i + 152) 8 (recordAt s j + 152) 8 := by
  have left := space layout records hi
  have right := space layout records hj
  unfold Far
  simp only [UInt64.toNat_add,UInt64.toNat_ofNat]
  rcases Nat.lt_or_gt.mp ne with h | h
  · have := gap layout records h hj
    omega
  · have := gap layout records h hi
    omega

private theorem identity_congr {u : SvmState} (i : Nat)
    (same : ∀ off : UInt64, off.toNat ≤ 144 →
      t.readU64 (recordAt s i + off) = u.readU64 (recordAt s i + off)) :
    sameIdentity s t i = sameIdentity s u i := by
  have bound : ([8,16,24,32,40,48,56,64,80,88,96,104,112,120,128,136,144] : List UInt64).all
      (fun off => decide (off.toNat ≤ 144)) := by decide
  apply Bool.eq_iff_iff.mpr
  simp only [sameIdentity,List.all_eq_true]
  constructor <;> intro prior off ho
  · have h := prior off ho
    unfold unchangedWord at h
    rw [same off (of_decide_eq_true (List.all_eq_true.mp bound _ ho))] at h
    exact h
  · unfold unchangedWord
    rw [same off (of_decide_eq_true (List.all_eq_true.mp bound _ ho))]
    exact prior off ho

/-- One decoded transfer leg. The source and destination pointers must refer
    to distinct original token records. The parser and layout then imply all
    the separation facts. No identity test on the post-state is a premise.

    To apply this to a full swap one still has to establish the invocation's
    shape, amounts and record bindings, and account for every other write. -/
theorem transfer_records (layout : InputLaidOut s) (records : ParsedSwap s parsed)
    (call : invoke m = .ok 0 t) (model : m.env.cpiHandler = defaultCpiHandler)
    (shape : Transfer m.env (invocation m) src dst)
    (fromRecord : src.dataPtr = recordAt s i + 88)
    (toRecord : dst.dataPtr = recordAt s j + 88)
    (hi : i ∈ [5,6,7,8]) (hj : j ∈ [5,6,7,8]) (ne : i ≠ j) :
    let q := (requested m.env (invocation m)).toNat
    amount s t i + q = amount s m.env i ∧
    amount s t j = amount s m.env j + q ∧
    (∀ k ∈ [5,6,7,8], sameIdentity s t k = sameIdentity s m.env k) ∧
    (∀ k ∈ [5,6,7,8], k ≠ i → k ≠ j → amount s t k = amount s m.env k) := by
  have index : ∀ k ∈ ([5,6,7,8] : List Nat), k ≤ 9 := by simp
  have a : balance src = recordAt s i + 152 := by
    rw [balance,fromRecord,UInt64.add_assoc]
    rfl
  have b : balance dst = recordAt s j + 152 := by
    rw [balance,toRecord,UInt64.add_assoc]
    rfl
  have apart : Far (balance dst) 8 (balance src) 8 := by
    rw [a,b]
    exact balances_far layout records (index j hj) (index i hi) ne.symm
  obtain ⟨post,debited,credited⟩ := transfer_effect call model shape apart
  rw [a] at debited
  rw [b] at credited
  refine ⟨debited,credited,?_,?_⟩
  · intro k hk
    apply identity_congr
    intro off small
    rw [post]
    unfold moved
    dsimp only
    rw [a,b,r64_w64_far (prefix_far layout records (index k hk) (index j hj) small),
      r64_w64_far (prefix_far layout records (index k hk) (index i hi) small)]
  · intro k hk ki kj
    rw [post]
    unfold amount moved
    dsimp only
    rw [a,b,r64_w64_far (balances_far layout records (index k hk) (index j hj) kj),
      r64_w64_far (balances_far layout records (index k hk) (index i hi) ki)]

#print axioms transfer_records

-- This finite pre-call test binds the balance addresses to records in the
-- original input. It is deliberately silent about authorization and fees.
def transferOK (s : SvmState) (m : Mach) (i j : Nat) : Bool :=
  if m.reg 3 > 255 then false
  else
    let inv := invocation m
    match inv.infos with
    | src :: _ :: dst :: _ :: _ =>
      tokenId m.env inv.progKeyPtr && m.env.mem inv.dataPtr == 12 &&
      inv.dataLen == 10 && src.dataPtr == recordAt s i + 88 && dst.dataPtr == recordAt s j + 88 &&
      decide (72 ≤ src.dataLen.toNat ∧ src.dataLen.toNat + 10240 < 2^64) &&
      decide (72 ≤ dst.dataLen.toNat ∧ dst.dataLen.toNat + 10240 < 2^64)
    | _ => false

theorem transferOK_sound (check : transferOK s m i j) :
    ∃ src dst, Transfer m.env (invocation m) src dst ∧
      src.dataPtr = recordAt s i + 88 ∧ dst.dataPtr = recordAt s j + 88 := by
  unfold transferOK at check
  split at check
  · contradiction
  · dsimp only at check
    split at check
    · rename_i src mint dst auth tail accounts
      simp only [Bool.and_eq_true,beq_iff_eq,decide_eq_true_eq] at check
      obtain ⟨⟨⟨⟨⟨⟨prog,op⟩,len⟩,fromSlot⟩,toSlot⟩,sf⟩,df⟩ := check
      exact ⟨src,dst,⟨prog,op,by rw [len]; decide,⟨mint,auth,tail,accounts⟩,sf,df⟩,fromSlot,toSlot⟩
    · contradiction

/-- Specialization to the output transfer, vault 6 to wallet 8 in either
    direction. No comparison against a post-call balance is an input. -/
theorem payout (layout : InputLaidOut s) (records : ParsedSwap s parsed)
    (call : invoke m = .ok 0 t) (model : m.env.cpiHandler = defaultCpiHandler)
    (check : transferOK s m 6 8) :
    let q := (requested m.env (invocation m)).toNat
    amount s t 6 + q = amount s m.env 6 ∧
    amount s t 8 = amount s m.env 8 + q ∧
    (∀ k ∈ [5,6,7,8], sameIdentity s t k = sameIdentity s m.env k) ∧
    amount s t 5 = amount s m.env 5 ∧ amount s t 7 = amount s m.env 7 := by
  obtain ⟨_,_,shape,fromSlot,toSlot⟩ := transferOK_sound check
  obtain ⟨d,c,p,u⟩ := transfer_records layout records call model shape fromSlot toSlot
    (by decide) (by decide) (by decide)
  exact ⟨d,c,p,u 5 (by decide) (by decide) (by decide),u 7 (by decide) (by decide) (by decide)⟩

#print axioms payout
end LeanAmmV2.Compiled.Flow.CpiFrame
