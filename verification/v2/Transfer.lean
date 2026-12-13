import Ordinary

/-!
# Compiled signer descriptor

Every path from the entry point to the signed transfer syscall goes
through the descriptor builder. The control-flow check below covers
branch targets, wide immediates, calls, returns and the stack pointer.
-/
namespace LeanAmmV2.Compiled.Flow.Signer
open Spec LeanSVM Payout
set_option maxRecDepth 12000
set_option maxHeartbeats 2000000

variable {p : Prog} {s : SvmState} {a b m : Mach} {code : Array Insn}

def clearPC (pc : Nat) := pc ≤ 1186 ∨ 1230 < pc
instance (pc : Nat) : Decidable (clearPC pc) := by unfold clearPC; infer_instance

def allowed (pc : Nat) : Insn → Bool
  | .alu _ _ r _ | .load _ r _ _ => r != 10
  | .lddw r _ => r != 10 && decide (clearPC (pc+2))
  | .jmp _ _ _ _ toPC => decide (clearPC toPC ∨ pc = 1197 ∧ toPC = 1225)
  | .ja toPC => decide (clearPC toPC)
  | .call toPC => decide (clearPC toPC ∧ clearPC (pc+1))
  | _ => true

def ingressOK (code : Array Insn) :=
  (List.range code.size).all fun pc => allowed pc (code.getD pc .bad)

def frameTop : Nat → UInt64
  | 0 => 0x200001000
  | k+1 => frameTop k + 4096

def stackOK : List Frame → Prop
  | [] => True
  | f :: fs => clearPC f.ret ∧ f.r10 = frameTop fs.length ∧ stackOK fs

def Aligned (m : Mach) :=
  m.reg 10 = frameTop m.frames.length ∧ stackOK m.frames

private theorem edge (codeOK : ingressOK code) (prior : Aligned a)
    (st : step code a = .running b) :
    Aligned b ∧ (clearPC b.pc ∨ b.pc = a.pc + 1 ∨ (a.pc = 1197 ∧ b.pc = 1225)) := by
  have check : allowed a.pc (code.getD a.pc .bad) := by
    by_cases inside : a.pc < code.size
    · exact List.all_eq_true.mp codeOK _ (List.mem_range.mpr inside)
    · simp [Array.getD, inside, allowed]
  obtain ⟨top,stack⟩ := prior
  cases ins : code.getD a.pc .bad <;> rw [ins] at check <;>
    simp only [step,ins] at st <;>
    simp only [allowed,bne_iff_ne,Bool.and_eq_true,decide_eq_true_eq] at check
  case exit =>
    split at st
    · contradiction
    · rename_i f fs fr
      rw [fr] at stack
      cases st
      exact ⟨⟨stack.2.1,stack.2.2⟩,.inl stack.1⟩
  case call =>
    split at st
    · contradiction
    · cases st
      refine ⟨⟨?_,check.2,top,stack⟩,.inl check.1⟩
      simp [Spec.set,frameTop,top]
  case jmp =>
    cases st
    exact ⟨⟨top,stack⟩, by dsimp; grind⟩
  case lddw =>
    cases st
    exact ⟨⟨by simp [Spec.set,Ne.symm check.1,top],stack⟩,.inl check.2⟩
  case ja =>
    cases st
    exact ⟨⟨top,stack⟩,.inl check⟩
  case bad => contradiction
  all_goals
    repeat' split at st
    all_goals
      first | contradiction |
        (cases st; exact ⟨⟨by simp [Spec.set,top] <;> grind,stack⟩,.inr (.inl rfl)⟩)

private theorem aligned (cert : ingressOK p.insns)
    (visit : Visits p.insns (start p s) a) : Aligned a := by
  suffices ∀ k m, Aligned m → advance p.insns k m = some a → Aligned a by
    obtain ⟨k,h⟩ := visit
    exact this k (start p s) ⟨rfl, trivial⟩ h
  intro k
  induction k with
  | zero => intro m hi eq; simp [advance] at eq; exact eq ▸ hi
  | succ k ih =>
    intro m hi eq
    cases st : step p.insns m with
    | running n =>
      simp only [advance,st] at eq
      exact ih _ (edge cert hi st).1 eq
    | _ => simp [advance,st] at eq

private theorem lastStep (visit : Visits code a b) (diff : a.pc ≠ b.pc) :
    ∃ m, Visits code a m ∧ step code m = .running b := by
  obtain ⟨k,h⟩ := visit
  cases k with
  | zero => simp [advance] at h; exact False.elim (diff (congrArg Mach.pc h))
  | succ k =>
    clear diff
    induction k generalizing a with
    | zero =>
      cases u : step code a <;> simp [advance,u] at h
      subst_vars
      exact ⟨a,.refl,u⟩
    | succ k ih =>
      cases u : step code a with
      | running v =>
        simp only [advance,u] at h
        obtain ⟨m,path,final⟩ := ih h
        exact ⟨m,(Visits.one u).trans path,final⟩
      | _ => simp [advance,u] at h

private theorem snoc {k : Nat} (run : advance code k a = some m)
    (st : step code m = .running b) : advance code (k+1) a = some b := by
  induction k generalizing a with
  | zero => simp only [advance,Option.some.injEq] at run; subst a; simp [advance,st]
  | succ k ih =>
    cases u : step code a with
    | running v =>
      simp only [advance,u] at run ⊢
      exact ih run
    | _ => simp [advance,u] at run

private theorem corridor (entry : p.entry = 0) (cert : ingressOK p.insns)
    {lo k : Nat} (low : 1186 ≤ lo) (le : lo + k ≤ 1222 ∨ (1225 ≤ lo ∧ lo+k ≤ 1230)) (visit : Visits p.insns (start p s) m)
    (here : m.pc = lo + k) :
    ∃ u, Visits p.insns (start p s) u ∧ u.pc = lo ∧ advance p.insns k u = some m := by
  induction k generalizing m with
  | zero => exact ⟨m,visit,here,rfl⟩
  | succ k ih =>
    obtain ⟨pred,v,st⟩ := lastStep visit (by change p.entry ≠ m.pc; omega)
    have next := (edge cert (aligned cert v) st).2
    unfold clearPC at next
    obtain ⟨u,w,pc,h⟩ := ih (by omega) v (by omega)
    exact ⟨u,w,pc,snoc h st⟩

def signedSlots : List (Nat × Insn) := [
  (1198,.alu true 0xb0 1 (.reg 10)), (1199,.alu true 0 1 (.imm (-72))),
  (1200,.store 4 10 (.imm 1752462689) (-72)), (1201,.alu true 0xb0 2 (.reg 10)),
  (1202,.alu true 0 2 (.imm (-68))), (1203,.load 8 0 10 (-1048)),
  (1204,.store 1 10 (.reg 0) (-68)), (1205,.alu true 0xb0 3 (.reg 10)),
  (1206,.alu true 0 3 (.imm (-64))), (1207,.store 8 10 (.reg 1) (-64)),
  (1208,.store 8 10 (.imm 4) (-56)), (1209,.load 8 0 10 (-1040)),
  (1210,.store 8 10 (.reg 0) (-48)), (1211,.store 8 10 (.imm 32) (-40)),
  (1212,.store 8 10 (.reg 2) (-32)), (1213,.store 8 10 (.imm 1) (-24)),
  (1214,.alu true 0xb0 4 (.reg 10)), (1215,.alu true 0 4 (.imm (-16))),
  (1216,.store 8 10 (.reg 3) (-16)), (1217,.store 8 10 (.imm 3) (-8)),
  (1218,.load 8 1 10 (-1056)), (1219,.alu true 0xb0 2 (.reg 9)),
  (1220,.alu true 0xb0 3 (.reg 6)), (1221,.alu true 0xb0 5 (.imm 1))]

def headerSlots : List (Nat × Insn) := [
  (1186,.load 8 1 10 (-1016)), (1187,.alu true 0 1 (.imm 8)),
  (1188,.store 8 10 (.reg 1) (-992)), (1189,.load 8 0 10 (-1064)),
  (1190,.store 8 10 (.reg 0) (-984)), (1191,.alu true 0 6 (.imm 4)),
  (1192,.store 8 10 (.reg 6) (-976)), (1193,.load 8 0 10 (-1080)),
  (1194,.store 8 10 (.reg 0) (-968)), (1195,.store 8 10 (.imm 10) (-960)),
  (1196,.load 8 0 10 (-1040)), (1197,.jmp true 0x10 0 (.imm 0) 1225)]

def unsignedSlots : List (Nat × Insn) := [
  (1224,.ja 1232), (1225,.load 8 1 10 (-1056)), (1226,.alu true 0xb0 2 (.reg 9)),
  (1227,.alu true 0xb0 3 (.reg 6)), (1228,.alu true 0xb0 4 (.imm 0)),
  (1229,.alu true 0xb0 5 (.imm 0))]

def syscallSlots : List (Nat × Insn) := [(1222,.syscall Issue.signedCall), (1230,.syscall Issue.signedCall)]

def signerOK (code : Array Insn) :=
  ingressOK code && matchesCode code signedSlots &&
  matchesCode code headerSlots && matchesCode code unsignedSlots &&
  matchesCode code syscallSlots

-- A helper entered from a swap has exactly two callers.
abbrev sp : UInt64 := 0x200003000

/-- Exact seed bytes and lengths seen by the syscall. The middle seed
    address and bump refer to the two compiler spills. -/
structure Seeds (m : Mach) : Prop where
  groups : m.reg 5 = 1
  ptr : m.reg 4 = sp + (-16)
  count : m.env.readU64 (m.reg 4 + 8) = 3
  list : m.env.readU64 (m.reg 4) = sp + (-64)
  tag : m.env.readU32 (m.env.readU64 (sp + (-64))) = tagAuth
  tagSize : m.env.readU64 (sp + (-56)) = 4
  key : m.env.readU64 (sp + (-48)) = m.env.readU64 (sp + (-1040))
  keySize : m.env.readU64 (sp + (-40)) = 32
  bump : m.env.readU8 (m.env.readU64 (sp + (-32))) =
    (m.env.readU64 (sp + (-1048))).toUInt8
  bumpSize : m.env.readU64 (sp + (-24)) = 1

set_option linter.unusedSimpArgs false in
private theorem buildSeeds (cert : matchesCode code signedSlots)
    (startPC : a.pc = 1198) (path : advance code 24 a = some m)
    (depth : m.frames.length = 2) (stack : Aligned a) :
    Seeds m ∧ a.frames.length = 2 ∧
    m.reg 1 = a.env.readU64 (sp + (-1056)) ∧ m.reg 2 = a.reg 9 ∧ m.reg 3 = a.reg 6 ∧
    (∀ x, Far x 8 (sp + (-72)) 72 → m.env.readU64 x = a.env.readU64 x) := by
  have hs := matched cert
  simp only [signedSlots,List.forall_mem_cons,List.not_mem_nil,false_implies] at hs
  obtain ⟨a0,a1,a2,a3,a4,a5,a6,a7,a8,a9,b0,b1,b2,b3,b4,b5,b6,b7,b8,b9,c0,c1,c2,c3,_⟩ := hs
  have frames : a.frames.length = 2 := by
    suffices m.frames = a.frames by rwa [this] at depth
    simp [advance,step,alu64,startPC,a0,a1,a2,a3,a4,a5,a6,a7,a8,a9,b0,b1,b2,b3,b4,b5,b6,b7,b8,b9,c0,c1,c2,c3,Spec.set,Src.get] at path
    rw [← path]
  have top : a.reg 10 = sp := stack.1.trans (by rw [frames]; rfl)
  simp [advance,step,alu64,Spec.set,Src.get,load,store,startPC,top,
    a0,a1,a2,a3,a4,a5,a6,a7,a8,a9,b0,b1,b2,b3,b4,b5,b6,b7,b8,b9,c0,c1,c2,c3] at path
  subst m
  refine ⟨⟨rfl,rfl,?_,?_,?_,?_,?_,?_,?_,?_⟩,frames,?_,rfl,rfl,?_⟩
  all_goals
    dsimp only
    try simp [Spec.set,show sp + (-16) + 8 = sp + (-8) by decide]
    try simp (disch := unfold Far sp; decide) only [Kit.readU64_writeU64_same,
      r64_w64_far,r64_w32_far,r64_w8_far,r32_w64_far,r32_w8_far,r8_w64_far]
  all_goals try rfl
  · simp [SvmState.writeU32,SvmState.writeU16,SvmState.writeU8,SvmState.readU32,tagAuth,
      show sp + (-72) + 2 + 1 = sp + (-72) + 3 by decide]
    rfl
  · intro x gap
    unfold Far at gap
    simp [sp] at gap
    simp (disch := unfold Far; simp [sp]; omega) only [r64_w64_far,r64_w8_far,r64_w32_far]

/-- Header and seed fields forced by the signed branch. These are word
    reads of the actual syscall state, indexed by the helper's stack. -/
structure Signed (m : Mach) : Prop extends Seeds m where
  nonzero : m.env.readU64 (sp + (-48)) ≠ 0
  instruction : m.reg 1 = m.env.readU64 (sp + (-1056))
  program : m.env.readU64 (sp + (-992)) = m.env.readU64 (sp + (-1016)) + 8
  metas : m.env.readU64 (sp + (-984)) = m.env.readU64 (sp + (-1064))
  countEq : m.env.readU64 (sp + (-976)) = m.reg 3
  dataPtr : m.env.readU64 (sp + (-968)) = m.env.readU64 (sp + (-1080))
  dataLen : m.env.readU64 (sp + (-960)) = 10

set_option linter.unusedSimpArgs false in
private theorem buildHeader (cert : matchesCode code headerSlots)
    (beginPC : b.pc = 1186) (endPC : a.pc = 1198) (path : advance code 12 b = some a)
    (depth : a.frames.length = 2) (stack : Aligned b) :
    a.env.readU64 (sp + (-1040)) ≠ 0 ∧
    a.env.readU64 (sp + (-992)) = a.env.readU64 (sp + (-1016)) + 8 ∧
    a.env.readU64 (sp + (-984)) = a.env.readU64 (sp + (-1064)) ∧
    a.env.readU64 (sp + (-976)) = a.reg 6 ∧
    a.env.readU64 (sp + (-968)) = a.env.readU64 (sp + (-1080)) ∧
    a.env.readU64 (sp + (-960)) = 10 := by
  have hs := matched cert
  simp only [headerSlots,List.forall_mem_cons,List.not_mem_nil,false_implies] at hs
  obtain ⟨a0,a1,a2,a3,a4,a5,a6,a7,a8,a9,b0,b1,_⟩ := hs
  have frames : b.frames.length = 2 := by
    suffices a.frames = b.frames by rwa [this] at depth
    simp [advance,step,alu64,beginPC,a0,a1,a2,a3,a4,a5,a6,a7,a8,a9,b0,b1,Spec.set,Src.get] at path
    rw [← path]
  have top : b.reg 10 = sp := stack.1.trans (by rw [frames]; rfl)
  simp [advance,step,alu64,Spec.set,Src.get,load,store,beginPC,top,jumpTaken,
    a0,a1,a2,a3,a4,a5,a6,a7,a8,a9,b0,b1] at path
  subst a
  simp (disch := unfold Far sp; decide) only [Kit.readU64_writeU64_same,r64_w64_far] at endPC ⊢
  simp [Spec.set] at endPC ⊢
  exact endPC

/-- Even with arbitrary account contents, syscalls and CPI handlers, a
    signed invocation reached at this site with two callers has exactly
    one signer group and three seed slices with fixed lengths. -/
theorem signed (entry : p.entry = 0) (cert : signerOK p.insns)
    (visit : Visits p.insns (start p s) m) (site : m.pc = 1222)
    (depth : m.frames.length = 2) : Signed m := by
  simp only [signerOK,Bool.and_eq_true] at cert
  obtain ⟨⟨⟨⟨ingress,body⟩,head⟩,_⟩,_⟩ := cert
  obtain ⟨u,vu,pcu,tail⟩ := corridor (lo := 1198) (k := 24) entry ingress
    (by decide) (by decide) visit site
  obtain ⟨w,vw,pcw,path⟩ := corridor (lo := 1186) (k := 12) entry ingress
    (by decide) (by decide) vu pcu
  obtain ⟨seeds,frames,ix,_,n,keep⟩ := buildSeeds body pcu tail depth (aligned ingress vu)
  have header := buildHeader head pcw pcu path frames (aligned ingress vw)
  refine ⟨seeds,?_,?_,?_,?_,?_,?_,?_⟩
  · rw [seeds.key,keep _ (by unfold Far; decide)]
    exact header.1
  · rw [keep _ (by unfold Far; decide),ix]
  all_goals
    obtain ⟨_,prog,metas,num,ptr,len⟩ := header
    simp (disch := unfold Far; decide) only [keep]
    first | assumption | exact num.trans n.symm

#print axioms signed

/-- On the alternative branch the compiler's seed-key spill must be
    zero. The only entry to that block is the tested branch at PC 1197. -/
theorem unsigned (entry : p.entry = 0) (cert : signerOK p.insns)
    (visit : Visits p.insns (start p s) m) (site : m.pc = 1230)
    (depth : m.frames.length = 2) : m.env.readU64 (sp + (-1040)) = 0 := by
  simp only [signerOK,Bool.and_eq_true] at cert
  obtain ⟨⟨⟨⟨ingress,_⟩,head⟩,body⟩,_⟩ := cert
  obtain ⟨u,vu,pcu,tail⟩ := corridor (lo := 1225) (k := 5) entry ingress
    (by decide) (by decide) visit site
  have ops := matched body
  simp only [unsignedSlots,List.forall_mem_cons,List.not_mem_nil,false_implies] at ops
  obtain ⟨skip,a0,a1,a2,a3,a4,_⟩ := ops
  have prior := matched head
  simp only [headerSlots,List.forall_mem_cons,List.not_mem_nil,false_implies] at prior
  obtain ⟨_,_,_,_,_,_,_,_,_,_,b0,b1,_⟩ := prior
  obtain ⟨w,vw,stepW⟩ := lastStep vu (by change p.entry ≠ u.pc; omega)
  have pcw : w.pc = 1197 := by
    have h := (edge ingress (aligned ingress vw) stepW).2
    unfold clearPC at h
    apply Classical.byContradiction
    intro bad
    have eq : w.pc = 1224 := by omega
    simp only [step,eq,skip,Out.running.injEq] at stepW
    rw [←stepW] at pcu
    simp at pcu
  obtain ⟨a,va,stepA⟩ := lastStep vw (by change p.entry ≠ w.pc; omega)
  have pca : a.pc = 1196 := by
    have h := (edge ingress (aligned ingress va) stepA).2
    unfold clearPC at h
    omega
  simp only [step,pca,b0,Out.running.injEq] at stepA
  subst w
  simp [step,b1,Spec.set,load,jumpTaken] at stepW
  subst u
  simp at pcu
  simp [advance,step,load,Spec.set,Src.get,alu64,a0,a1,a2,a3,a4,pcu] at tail
  subst m
  change a.frames.length = 2 at depth
  have top : a.reg 10 = sp := (aligned ingress va).1.trans (by rw [depth]; rfl)
  rw [top] at pcu
  exact pcu

#print axioms unsigned

open CpiFrame Settlement

/-- Four little-endian words at the supplied public-key locations. -/
def keyEq (s t : SvmState) (x y : UInt64) : Bool :=
  ([0,8,16,24] : List UInt64).all fun j => s.readU64 (x+j) == t.readU64 (y+j)

/-- These are the remaining bindings checked in the helper's scratch space.
    They do not read the instruction header, the signer seed list, the
    syscall's result, or any post-transfer balance. -/
def spills (s : SvmState) (m : Mach) : Bool :=
  let t := m.env
  let pool := recordAt s 1
  t.readU64 (sp + (-1056)) == sp + (-992) &&
  t.readU64 (sp + (-1064)) == sp + (-952) &&
  t.readU64 (sp + (-1080)) == sp + (-88) &&
  t.readU64 (sp + (-1040)) == pool + 8 &&
  (t.readU64 (sp + (-1048))).toUInt8 == s.readU8 (pool + 88 + pBump) &&
  keyEq s t (pool+8) (pool+8)

/-- The three slices the callee receives are the literal tag, the
    *original* pool key and the *original* bump. The comparison here
    concerns the serialized instruction, not a PDA cryptography claim. -/
structure Descriptor (s : SvmState) (m : Mach) : Prop where
  signed : Signed m
  program : (invocation m).progKeyPtr = m.env.readU64 (sp + (-1016)) + 8
  metas : (invocation m).metasPtr = sp + (-952)
  matching : (invocation m).metasLen = m.reg 3
  payload : (invocation m).dataPtr = sp + (-88)
  bytes : (invocation m).dataLen = 10
  key : m.env.readU64 (sp + (-48)) = recordAt s 1 + 8
  preserved : keyEq s m.env (recordAt s 1 + 8) (m.env.readU64 (sp + (-48)))
  bump : m.env.readU8 (m.env.readU64 (sp + (-32))) = s.readU8 (recordAt s 1 + 88 + pBump)

theorem descriptor {n parsed : Mach}
    (entry : p.entry = 0) (cert : signerOK p.insns)
    (visit : Visits p.insns (start p s) m) (paid : Paid p.insns m n)
    (layout : InputLaidOut s) (records : ParsedSwap s parsed) (args : spills s m) :
    Descriptor s m := by
  simp only [spills,Bool.and_eq_true,beq_iff_eq] at args
  obtain ⟨⟨⟨⟨⟨instr,metaEq⟩,data⟩,key⟩,bump⟩,pres⟩ := args
  have depth : m.frames.length = 2 := by
    obtain ⟨_,_,eq,_⟩ := paid.caller
    rw [eq]; rfl
  have site : m.pc = 1222 := by
    rcases paid.site with ⟨h,_⟩ | ⟨h,_⟩
    · exact h
    · have absent := unsigned entry cert visit h depth
      rw [key] at absent
      have reg : InRegion (recordAt s 1) := (layout.2 1 (Nat.le_trans (by decide) records.enough)).1
      obtain ⟨lo,hi⟩ := reg
      have eq := congrArg UInt64.toNat absent
      rw [UInt64.toNat_add] at eq
      simp at eq
      omega
  have form := signed entry cert visit site depth
  have ptr := form.instruction.trans instr
  have live := form.key.trans key
  refine ⟨form,?_,?_,?_,?_,?_,live,?_,form.bump.trans bump⟩
  · simp only [invocation,decodeCpiInvocation,ptr]
    exact form.program
  · simp only [invocation,decodeCpiInvocation,ptr]
    exact form.metas.trans metaEq
  · simp only [invocation,decodeCpiInvocation,ptr]
    exact form.countEq
  · simp only [invocation,decodeCpiInvocation,ptr]
    exact form.dataPtr.trans data
  · simp only [invocation,decodeCpiInvocation,ptr]
    exact form.dataLen
  · rw [live]
    exact pres

#print axioms descriptor

-- Additional bindings for swaps with no output-side extra accounts.
-- Check the *inputs* used to build the descriptor and separate account
-- records. Do not trust the eventual syscall argument lengths or pointers.
def outputProgram (m : Mach) : UInt64 := m.env.readU64 (sp + (-1016)) + 8

def signerMeta (s : SvmState) (m : Mach) (ptr : UInt64) : Bool :=
  let a := recordAt s 2 + 8
  let t := m.env
  let signer := ptr + 48
  t.readU64 signer == a && t.readU8 (signer + 8) == 0 && t.readU8 (signer + 9) == 1 &&
  keyEq s t (recordAt s 1 + 88 + pAuth) a &&
  keyEq t t (recordAt s 6 + 88 + 32) a

def infoBound (s : SvmState) (m : Mach) (i : CpiAccountInfo) (slot : Nat) : Bool :=
  let recd := recordAt s slot
  i.dataLen == s.readU64 (recd + 80) && i.dataLen == m.env.readU64 (recd + 80) &&
  i.lamportsPtr == recd + 72 && i.ownerPtr == recd + 40 && i.dataPtr == recd + 88 &&
  keyEq s m.env (recd+8) i.keyPtr && keyEq s m.env (recd+40) i.ownerPtr &&
  m.env.readU8 (i.infoPtr + 48) == s.readU8 (recd + 1) &&
  m.env.readU8 (i.infoPtr + 49) == s.readU8 (recd + 2) &&
  m.env.readU8 (i.infoPtr + 50) == s.readU8 (recd + 3)

def otherMetas (s : SvmState) (m : Mach) (ptr : UInt64) : Bool :=
  let t := m.env
  t.readU64 ptr == recordAt s 6 + 8 && t.readU8 (ptr+8) == 1 && t.readU8 (ptr+9) == 0 &&
  t.readU64 (ptr+16) == recordAt s 4 + 8 && t.readU8 (ptr+24) == 0 && t.readU8 (ptr+25) == 0 &&
  t.readU64 (ptr+32) == recordAt s 8 + 8 && t.readU8 (ptr+40) == 1 && t.readU8 (ptr+41) == 0

def details (s : SvmState) (m : Mach) (ptr : UInt64) : Bool :=
  otherMetas s m ptr &&
  match (invocation m).infos with
  | [src,mint,dst,auth] =>
    infoBound s m src 6 && infoBound s m mint 4 && infoBound s m dst 8 && infoBound s m auth 2 &&
    src.isWritable && dst.isWritable &&
    keyEq m.env m.env src.dataPtr mint.keyPtr && keyEq m.env m.env dst.dataPtr mint.keyPtr &&
    keyEq m.env m.env src.ownerPtr (outputProgram m) &&
    keyEq m.env m.env dst.ownerPtr (outputProgram m) &&
    m.env.readU8 (mint.dataPtr + 44) == s.readU8 (recordAt s 4 + 88 + 44)
  | _ => false

def remaining (s : SvmState) (m : Mach) : Bool :=
  let t := m.env
  let prog := outputProgram m
  m.reg 3 == 4 && tokenId t prog && t.mem (sp + (-88)) == 12 &&
  keyEq s t (recordAt s 4 + 40) prog &&
  t.readU8 (sp + (-88) + 9) == s.readU8 (recordAt s 4 + 88 + 44) &&
  signerMeta s m (sp + (-952)) && details s m (sp + (-952)) &&
  t.readU64 (sp + (-88) + 1) == t.readU64 (swapSP + (-120)) &&
  match (invocation m).infos with
  | [src,mint,dst,auth] =>
    src.dataPtr == recordAt s 6 + 88 && dst.dataPtr == recordAt s 8 + 88 &&
    decide (72 ≤ src.dataLen.toNat ∧ src.dataLen.toNat + 10240 < 2^64) &&
    decide (72 ≤ dst.dataLen.toNat ∧ dst.dataLen.toNat + 10240 < 2^64) &&
    src.keyPtr == recordAt s 6 + 8 && mint.keyPtr == recordAt s 4 + 8 &&
    dst.keyPtr == recordAt s 8 + 8 && auth.keyPtr == recordAt s 2 + 8 &&
    mint.dataPtr == recordAt s 4 + 88
  | _ => false

structure Request (s : SvmState) (m : Mach) : Prop extends Descriptor s m where
  programOwner : keyEq s m.env (recordAt s 4 + 40) (invocation m).progKeyPtr
  decimals : m.env.readU8 ((invocation m).dataPtr + 9) = s.readU8 (recordAt s 4 + 88 + 44)
  authority : signerMeta s m (invocation m).metasPtr
  roles : details s m (invocation m).metasPtr
  amountSpill : requested m.env (invocation m) = m.env.readU64 (swapSP + (-120))
  four : (invocation m).metasLen = 4
  accounts : ∃ src mint dst auth, (invocation m).infos = [src,mint,dst,auth] ∧
    src.keyPtr = recordAt s 6 + 8 ∧ mint.keyPtr = recordAt s 4 + 8 ∧
    dst.keyPtr = recordAt s 8 + 8 ∧ auth.keyPtr = recordAt s 2 + 8 ∧
    mint.dataPtr = recordAt s 4 + 88
  transfer : transferOK s m 6 8

theorem request (desc : Descriptor s m) (more : remaining s m) : Request s m := by
  simp only [remaining,Bool.and_eq_true,beq_iff_eq] at more
  obtain ⟨⟨⟨⟨⟨⟨⟨⟨num,prog⟩,op⟩,owner⟩,dec⟩,metaOK⟩,roles⟩,qty⟩,infos⟩ := more
  refine ⟨desc,?_,?_,?_,?_,?_,desc.matching.trans num,?_,?_⟩
  · rw [desc.program]; exact owner
  · rw [desc.payload]; exact dec
  · rw [desc.metas]; exact metaOK
  · rw [desc.metas]; exact roles
  · rw [requested,desc.payload]; exact qty
  · split at infos
    · rename_i src mint dst auth eq
      simp only [Bool.and_eq_true,beq_iff_eq] at infos
      exact ⟨src,mint,dst,auth,eq,infos.1.1.1.1.2,infos.1.1.1.2,infos.1.1.2,infos.1.2,infos.2⟩
    · contradiction
  · split at infos
    · rename_i src mint dst auth eq
      simp only [Bool.and_eq_true,beq_iff_eq,decide_eq_true_eq] at infos
      obtain ⟨⟨⟨⟨⟨⟨⟨⟨fromSlot,toSlot⟩,sf⟩,df⟩,_⟩,_⟩,_⟩,_⟩,_⟩ := infos
      simp only [transferOK,num,show ¬(4:UInt64) > 255 by decide,↓reduceIte,eq,
        desc.program,desc.payload,desc.bytes,Bool.and_eq_true,beq_iff_eq,decide_eq_true_eq]
      exact ⟨⟨⟨⟨⟨⟨prog,op⟩,trivial⟩,fromSlot⟩,toSlot⟩,sf⟩,df⟩
    · contradiction

/-- Local residual bindings for the executed payout sites, all pre-call. -/
def Arguments (p : Prog) (s : SvmState) : Prop :=
  ∀ m, Visits p.insns (start p s) m → (∃ g f, m.frames = [g,f] ∧ g.ret = 3873) →
    (m.pc = 1222 ∨ m.pc = 1230) → spills s m ∧ remaining s m

/-- Ordinary successful swap, positive minimum. The signed request result
    holds for arbitrary handlers, independently of any modeled writeback. -/
theorem ordinary {fuel : Nat} {t : SvmState}
    (entry : p.entry = 0) (swap : swapOK p.insns) (calls : payoutOK p.insns)
    (writes : swapWritesOK p.insns) (signer : signerOK p.insns)
    (tag : IsTag s 3) (positive : 0 < (s.readU64 (ix s + 10)).toNat)
    (memory : SwapCalls p s) (args : Arguments p s)
    (run : Spec.run p fuel (start p s) = some (.exit 0 t)) :
    ∃ a b, Visits p.insns (start p s) a ∧ Paid p.insns a b ∧ Request s a := by
  obtain ⟨a,b,reach,paid⟩ := positive_minimum entry swap calls writes tag memory positive run
  obtain ⟨tr⟩ := swap_success entry swap tag run
  obtain ⟨bind,more⟩ := args a reach paid.caller (paid.site.imp And.left And.left)
  exact ⟨a,b,reach,paid,request (descriptor entry signer reach paid tag.1 tr.saved.2 bind) more⟩

/-- Exact local debit and credit under the default token handler. -/
theorem effect {n : Mach} {parsed : Mach}
    (model : s.cpiHandler = defaultCpiHandler)
    (known : Output.supportedCode p.insns) (layout : InputLaidOut s) (records : ParsedSwap s parsed)
    (reach : Visits p.insns (start p s) m) (paid : Paid p.insns m n) (req : Request s m) :
    let q := (requested m.env (invocation m)).toNat
    amount s n.env 6 + q = amount s m.env 6 ∧
    amount s n.env 8 = amount s m.env 8 + q ∧
    (∀ k ∈ [5,6,7,8], sameIdentity s n.env k = sameIdentity s m.env k) ∧
    amount s n.env 5 = amount s m.env 5 ∧ amount s n.env 7 = amount s m.env 7 :=
  payout layout records paid.success ((Output.visits_preserve known reach).trans model) req.transfer

#print axioms ordinary
#print axioms effect


/-- A local check applying exactly at the two payout sites under the
    transfer helper's original caller. -/
def argumentsAt (s : SvmState) (m : Mach) : Bool :=
  match m.frames with
  | [g,_] =>
    if g.ret == 3873 && (m.pc == 1222 || m.pc == 1230) then
      spills s m && remaining s m
    else true
  | _ => true

private theorem arguments_iff :
    argumentsAt s m ↔
      (∃ g f, m.frames = [g,f] ∧ g.ret = 3873) →
      (m.pc = 1222 ∨ m.pc = 1230) → spills s m ∧ remaining s m := by
  constructor
  · rintro ok ⟨g,f,fs,ret⟩ (pc|pc) <;> simpa [argumentsAt,fs,ret,pc] using ok
  · intro args
    unfold argumentsAt
    split
    · rename_i g f fs
      split
      · rename_i guardOK
        simp only [Bool.and_eq_true,Bool.or_eq_true,beq_iff_eq] at guardOK
        rw [Bool.and_eq_true]
        exact args ⟨g,f,fs,guardOK.1⟩ guardOK.2
      · rfl
    · rfl

def inspectArguments (code : Array Insn) (s : SvmState) : Nat → Mach → Bool
  | 0, _ => false
  | k+1, m => argumentsAt s m &&
      match step code m with
      | .running n => inspectArguments code s k n
      | _ => true

private theorem inspect_sound {fuel : Nat} (ok : inspectArguments code s fuel m) :
    ∀ a, Visits code m a → argumentsAt s a := by
  induction fuel generalizing m with
  | zero => contradiction
  | succ k ih =>
    simp only [inspectArguments,Bool.and_eq_true] at ok
    rintro a ⟨_ | n,path⟩
    · simp [advance] at path
      subst a
      exact ok.1
    · cases st : step code m with
      | running b =>
        have tail := ok.2
        simp only [st] at tail
        simp only [advance,st] at path
        exact ih tail a ⟨n,path⟩
      | _ => simp [advance,st] at path

private theorem inspect_complete {fuel : Nat} {out : Out} (done : runI code fuel m = some out)
    (sites : ∀ a, Visits code m a → argumentsAt s a) :
    inspectArguments code s fuel m := by
  induction fuel generalizing m with
  | zero => contradiction
  | succ k ih =>
    rw [inspectArguments,Bool.and_eq_true]
    refine ⟨sites _ .refl,?_⟩
    cases st : step code m with
    | running n =>
      simp only [runI,st] at done
      exact ih done (fun _ h => sites _ ((Visits.one st).trans h))
    | _ => rfl

/-- Use the ordinary interpreter's fuel to check all remaining bindings
    on every reached payout. The pass is equivalent on terminating runs. -/
theorem argument_characterization {fuel : Nat} {out : Out}
    (run : Spec.run p fuel (start p s) = some out) :
    inspectArguments p.insns s fuel (start p s) ↔ Arguments p s := by
  constructor
  · exact fun ok a h => arguments_iff.mp (inspect_sound ok a h)
  · exact fun args => inspect_complete run (fun a h => arguments_iff.mpr (args a h))

/-- Composition for ordinary execution. The local site hypotheses also
    imply the helper memory contract used in Signer.ordinary. -/
theorem settled_request {fuel : Nat} {t : SvmState}
    (entry : p.entry = 0) (swap : swapOK p.insns) (calls : payoutOK p.insns)
    (writes : swapWritesOK p.insns) (signer : signerOK p.insns)
    (known : Output.supportedCode p.insns) (model : s.cpiHandler = defaultCpiHandler)
    (tag : IsTag s 3) (positive : 0 < (s.readU64 (ix s + 10)).toNat)
    (sites : Ordinary.Sites p s) (stack : Ordinary.HelperSites p s) (args : Arguments p s)
    (run : Spec.run p fuel (start p s) = some (.exit 0 t)) :
    Ordinary.Movement s s t ∧
    amount s s 8 + (s.readU64 (ix s + 10)).toNat ≤ amount s t 8 ∧
    ∃ a b, Visits p.insns (start p s) a ∧ Paid p.insns a b ∧ Request s a ∧
      let q := (requested a.env (invocation a)).toNat
      amount s b.env 6 + q = amount s a.env 6 ∧
      amount s b.env 8 = amount s a.env 8 + q := by
  obtain ⟨tr⟩ := swap_success entry swap tag run
  have cm := Ordinary.calls tag.1 tr.saved.2 known model sites stack
  obtain ⟨a,b,visit,paid,req⟩ := ordinary entry swap calls writes signer tag positive cm args run
  obtain ⟨debit,credit,_⟩ := effect model known tag.1 tr.saved.2 visit paid req
  obtain ⟨move,_,bound⟩ := Ordinary.settled entry swap writes known tag model sites stack run
  exact ⟨move,bound,a,b,visit,paid,req,debit,credit⟩

#print axioms argument_characterization
#print axioms settled_request
end LeanAmmV2.Compiled.Flow.Signer
