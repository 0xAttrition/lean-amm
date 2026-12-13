import LeanAmmV2.Proofs.CompiledIssue
import LeanAmmV2.Proofs.CompiledIsolation

/-!
A control-flow certificate for the output transfer in the v2 swap.
All reasoning is on the ordinary sBPF interpreter, without a write monitor.
No property of the supplied CPI handler is assumed.
-/
namespace LeanAmmV2.Compiled.Flow.Payout
open Spec LeanSVM Issue
set_option maxRecDepth 16000
set_option maxHeartbeats 1800000
set_option linter.unusedSimpArgs false

variable {code : Array Insn} {s : SvmState} {r : Nat → UInt64} {f g : Frame}

def errors : List (Nat × Insn) := [
  (1232,.jmp true 0x50 1 (.imm 0) 1235),
  (1235,.alu true 0xb0 0 (.reg 1)), (1236,.exit),
  (1237,.alu true 0xb0 0 (.imm 10)), (1238,.exit),
  (3873,.alu true 0xb0 1 (.reg 0)), (3874,.jmp true 0x50 1 (.imm 0) 3913),
  (3913,.alu true 0xb0 0 (.reg 1)), (3914,.exit)]

private theorem returnedZero (e : matchesCode code errors) (last : isExit code f.ret)
    (ok : Succeeds code ⟨r,3873,[f],s⟩) : r 0 = 0 := by
  apply Classical.byContradiction
  intro nz
  have hs := matched e
  simp only [errors,List.forall_mem_cons,List.not_mem_nil,false_implies] at hs
  obtain ⟨_,_,_,_,_,a,b,c,d,_⟩ := hs
  have v : Visits code ⟨r,3873,[f],s⟩ ⟨Spec.set r 1 (r 0),3913,[f],s⟩ :=
    ⟨2,by simp [advance,step,alu64,Spec.set,Src.get,jumpTaken,nz,a,b]⟩
  exact nz (ret1_zero last (by simp [ret1,isExit,c,d]) (ok.after v))

private theorem helperZero (e : matchesCode code errors) (last : isExit code f.ret)
    (ret : g.ret = 3873) (ok : Succeeds code ⟨r,1236,[g,f],s⟩) : r 0 = 0 := by
  have hs := matched e
  simp only [errors,List.forall_mem_cons,List.not_mem_nil,false_implies] at hs
  obtain ⟨_,_,op,_⟩ := hs
  have v : ∃ u, Visits code ⟨r,1236,[g,f],s⟩ ⟨u,3873,[f],s⟩ ∧ u 0 = r 0 := by
    apply atSteps 1
    simp [advance,step,op,ret,Spec.set]
  obtain ⟨u,p,h⟩ := v
  exact h.symm.trans (returnedZero e last (ok.after p))

private theorem cpiZero (e : matchesCode code errors) (last : isExit code f.ret)
    (ret : g.ret = 3873) (ok : Succeeds code ⟨r,1232,[g,f],s⟩) : r 1 = 0 := by
  apply Classical.byContradiction
  intro nz
  have hs := matched e
  simp only [errors,List.forall_mem_cons,List.not_mem_nil,false_implies] at hs
  obtain ⟨a,b,_⟩ := hs
  have v : Visits code ⟨r,1232,[g,f],s⟩ ⟨Spec.set r 0 (r 1),1236,[g,f],s⟩ :=
    ⟨2,by simp [advance,step,alu64,Spec.set,Src.get,jumpTaken,nz,a,b]⟩
  exact nz (helperZero e last ret (ok.after v))

def invokeSites : List (Nat × Insn) := [
  (1221,.alu true 0xb0 5 (.imm 1)), (1222,.syscall signedCall),
  (1223,.alu true 0xb0 1 (.reg 0)), (1224,.ja 1232),
  (1228,.alu true 0xb0 4 (.imm 0)), (1229,.alu true 0xb0 5 (.imm 0)),
  (1230,.syscall signedCall), (1231,.alu true 0xb0 1 (.reg 0))]

structure Paid (code : Array Insn) (m n : Mach) : Prop where
  caller : ∃ caller parent, m.frames = [caller,parent] ∧ caller.ret = 3873
  site : (m.pc = 1222 ∧ m.reg 5 = 1) ∨ (m.pc = 1230 ∧ m.reg 5 = 0 ∧ m.reg 4 = 0)
  instruction : code.getD m.pc .bad = .syscall signedCall
  success : sysInvokeSignedC (m.reg 1) (m.reg 2) (m.reg 3) (m.reg 4) (m.reg 5) m.env = .ok 0 n.env
  next : step code m = .running n

private theorem invoke {pc : Nat} (sites : matchesCode code invokeSites)
    (e : matchesCode code errors) (last : isExit code f.ret) (ret : g.ret = 3873)
    (branch : (pc = 1222 ∧ r 5 = 1) ∨ (pc = 1230 ∧ r 5 = 0 ∧ r 4 = 0))
    (ok : Succeeds code ⟨r,pc,[g,f],s⟩) :
    ∃ n, Paid code ⟨r,pc,[g,f],s⟩ n := by
  have hs := matched sites
  simp only [invokeSites,List.forall_mem_cons,List.not_mem_nil,false_implies] at hs
  obtain ⟨_,a,b,c,_,_,d,h,_⟩ := hs
  have op : code.getD pc .bad = .syscall signedCall := by
    rcases branch with ⟨rfl,_⟩ | ⟨rfl,_⟩ <;> assumption
  cases actual : syscall signedCall r s with
  | none =>
    obtain ⟨_,st,_⟩ | ⟨_,st⟩ := ok.next <;> simp [step,op,actual] at st
  | some out =>
    obtain ⟨rc,t⟩ := out
    let u := Spec.set r 0 rc
    have st : step code ⟨r,pc,[g,f],s⟩ = .running ⟨u,pc+1,[g,f],t⟩ := by
      simp [step,op,actual,u]
    have v : Visits code ⟨u,pc+1,[g,f],t⟩ ⟨Spec.set u 1 rc,1232,[g,f],t⟩ := by
      rcases branch with ⟨rfl,_⟩ | ⟨rfl,_⟩
      · exact ⟨2,by simp [advance,step,alu64,Spec.set,Src.get,u,b,c]⟩
      · exact ⟨1,by simp [advance,step,alu64,Spec.set,Src.get,u,h]⟩
    have z : rc = 0 := cpiZero e last ret ((ok.after (.one st)).after v)
    subst rc
    refine ⟨_,⟨g,f,rfl,ret⟩,branch,op,?_,st⟩
    change sysInvokeSignedC _ _ _ _ _ s = .ok 0 t
    cases hcall : sysInvokeSignedC (r 1) (r 2) (r 3) (r 4) (r 5) s <;>
      simp [syscall,signedCall,hcall] at actual <;> simp [actual]

def branches : List (Nat × Insn) := [
  (1125,.jmp true 0x20 6 (.imm 8) 1237),
  (1185,.jmp true 0x50 0 (.imm 0) 1236),
  (1197,.jmp true 0x10 0 (.imm 0) 1225),
  (3850,.jmp true 0xb0 1 (.imm 0) 3875), (3872,.call 1108)]

def helperOK (code : Array Insn) : Bool :=
  matchesCode code errors && matchesCode code branches && matchesCode code invokeSites &&
  straight code 1108 1125 && straight code 1126 1185 && straight code 1186 1197 &&
  straight code 1198 1221 && straight code 1225 1228

/-- Every successful return from the payout helper has executed a successful
    invocation at a certified site. Its number of signer groups is zero or one. -/
theorem helper (cert : helperOK code) (last : isExit code f.ret) (ret : g.ret = 3873)
    (ok : Succeeds code ⟨r,1108,[g,f],s⟩) :
    ∃ m n, Visits code ⟨r,1108,[g,f],s⟩ m ∧ Paid code m n := by
  simp only [helperOK,Bool.and_eq_true] at cert
  obtain ⟨⟨⟨⟨⟨⟨⟨e,j⟩,sites⟩,first⟩,metadata⟩,body⟩,seeds⟩,plain⟩ := cert
  have js := matched j
  simp only [branches,List.forall_mem_cons,List.not_mem_nil,false_implies] at js
  obtain ⟨a,b,c,_⟩ := js
  obtain ⟨u,t,toSize⟩ := through first (by decide) ok
  have size : ¬u 6 > 8 := by
    intro bad
    have hs := matched e
    simp only [errors,List.forall_mem_cons,List.not_mem_nil,false_implies] at hs
    obtain ⟨_,_,_,d,i,_⟩ := hs
    have fail : ∃ v, Visits code ⟨u,1125,[g,f],t⟩ ⟨v,3873,[f],t⟩ ∧ v 0 = 10 := by
      apply atSteps 3
      simp [advance,step,alu64,Spec.set,Src.get,jumpTaken,bad,a,d,i,ret]
    obtain ⟨v,fail,hv⟩ := fail
    have clash := returnedZero e last (ok.after (toSize.trans fail))
    rw [hv] at clash
    contradiction
  have v1 : Visits code ⟨u,1125,[g,f],t⟩ ⟨u,1126,[g,f],t⟩ :=
    ⟨1,by simp [advance,step,Src.get,jumpTaken,a,size]⟩
  obtain ⟨w,x,toExtra⟩ := through metadata (by decide) (ok.after (toSize.trans v1))
  have path := (toSize.trans v1).trans toExtra
  have accepted : w 0 = 0 := by
    apply Classical.byContradiction
    intro bad
    have fail : Visits code ⟨w,1185,[g,f],x⟩ ⟨w,1236,[g,f],x⟩ :=
      ⟨1,by simp [advance,step,Src.get,jumpTaken,bad,b]⟩
    exact bad (helperZero e last ret (ok.after (path.trans fail)))
  have v2 : Visits code ⟨w,1185,[g,f],x⟩ ⟨w,1186,[g,f],x⟩ :=
    ⟨1,by simp [advance,step,Src.get,jumpTaken,b,accepted]⟩
  obtain ⟨q,y,toSwitch⟩ := through body (by decide) (ok.after (path.trans v2))
  have prefixPath := (path.trans v2).trans toSwitch
  have hs := matched sites
  simp only [invokeSites,List.forall_mem_cons,List.not_mem_nil,false_implies] at hs
  obtain ⟨sign,_,_,_,noSeed,noSign,_⟩ := hs
  by_cases zero : q 0 = 0
  · have move : Visits code ⟨q,1197,[g,f],y⟩ ⟨q,1225,[g,f],y⟩ :=
      ⟨1,by simp [advance,step,Src.get,jumpTaken,c,zero]⟩
    obtain ⟨k,z,tail⟩ := through plain (by decide) (ok.after (prefixPath.trans move))
    have endStep : Visits code ⟨k,1228,[g,f],z⟩ ⟨Spec.set (Spec.set k 4 0) 5 0,1230,[g,f],z⟩ :=
      ⟨2,by simp [advance,step,Src.get,alu64,noSeed,noSign]⟩
    have complete := ((prefixPath.trans move).trans tail).trans endStep
    obtain ⟨n,done⟩ := invoke sites e last ret (.inr ⟨rfl,rfl,rfl⟩) (ok.after complete)
    exact ⟨_,n,complete,done⟩
  · have move : Visits code ⟨q,1197,[g,f],y⟩ ⟨q,1198,[g,f],y⟩ :=
      ⟨1,by simp [advance,step,Src.get,jumpTaken,c,zero]⟩
    obtain ⟨k,z,tail⟩ := through seeds (by decide) (ok.after (prefixPath.trans move))
    have endStep : Visits code ⟨k,1221,[g,f],z⟩ ⟨Spec.set k 5 1,1222,[g,f],z⟩ :=
      ⟨1,by simp [advance,step,Src.get,alu64,sign]⟩
    have complete := ((prefixPath.trans move).trans tail).trans endStep
    obtain ⟨n,done⟩ := invoke sites e last ret (.inl ⟨rfl,rfl⟩) (ok.after complete)
    exact ⟨_,n,complete,done⟩

#print axioms helper

def selection : List (Nat × Insn) := [
  (3847,.alu true 0 2 (.reg 6)), (3848,.load 1 2 2 0), (3849,.load 1 3 6 8),
  (3850,.jmp true 0xb0 1 (.imm 0) 3875)]

def payoutOK (code : Array Insn) : Bool :=
  helperOK code && matchesCode code selection && straight code 3851 3872

def Invoked (code : Array Insn) (a : Mach) : Prop :=
  ∃ m n, Visits code a m ∧ Paid code m n

private theorem splitPath (cert : payoutOK code) (last : isExit code f.ret)
    (ok : Succeeds code ⟨r,3847,[f],s⟩) :
    Invoked code ⟨r,3847,[f],s⟩ ∨
    ∃ u, Walk code ⟨r,3847,[f],s⟩ ⟨u,3875,[f],s⟩ ∧ u 8 = r 8 ∧ u 10 = r 10 := by
  simp only [payoutOK,Bool.and_eq_true] at cert
  obtain ⟨⟨calls,j⟩,args⟩ := cert
  have js := matched j
  simp only [selection,List.forall_mem_cons,List.not_mem_nil,false_implies] at js
  obtain ⟨a,b,c,d,_⟩ := js
  by_cases zero : r 1 ≤ 0
  · right
    have path : ∃ u, Visits code ⟨r,3847,[f],s⟩ ⟨u,3875,[f],s⟩ ∧
        u 10 = r 10 ∧ (∀ k, 6 ≤ k → k ≤ 9 → u k = r k) := by
      apply atSteps 4
      simp [advance,step,load,alu64,Spec.set,Src.get,jumpTaken,a,b,c,d,zero]
      intro k hk _
      simp [show k ≠ 2 by omega,show k ≠ 3 by omega]
    obtain ⟨u,path,sp,keep⟩ := path
    exact ⟨u,.next path (by change 3847 < 3875; decide) rfl sp (.inl rfl) (fun k lo hi _ => keep k lo hi) .done,
      keep 8 (by decide) (by decide),sp⟩
  · left
    have path : ∃ u, Visits code ⟨r,3847,[f],s⟩ ⟨u,3851,[f],s⟩ ∧ u 1 = r 1 := by
      apply atSteps 4
      simp [advance,step,load,alu64,Spec.set,Src.get,jumpTaken,a,b,c,d,zero]
    obtain ⟨u,path,_⟩ := path
    obtain ⟨v,t,tail⟩ := through args (by decide) (ok.after path)
    have hs := calls
    simp only [helperOK,Bool.and_eq_true] at hs
    have bs := matched hs.1.1.1.1.1.1.2
    simp only [branches,List.forall_mem_cons,List.not_mem_nil,false_implies] at bs
    obtain ⟨_,_,_,_,jump,_⟩ := bs
    let frame : Frame := ⟨v 6,v 7,v 8,v 9,v 10,3873⟩
    have enter : ∃ w, Visits code ⟨v,3872,[f],t⟩ ⟨w,1108,[frame,f],t⟩ ∧ w 1 = v 1 := by
      apply atSteps 1
      simp [advance,step,jump,frame,Spec.set]
    obtain ⟨w,enter,_⟩ := enter
    have whole := (path.trans tail).trans enter
    obtain ⟨m,n,leg,paid⟩ := helper calls last (g:=frame) rfl (ok.after whole)
    exact ⟨m,n,whole.trans leg,paid⟩

private theorem recordFar (layout : InputLaidOut s) (enough : 11 ≤ count s) :
    Far (recordAt s 8 + 152) 8 (swapSP + (-8)) 8 := by
  unfold count at enough
  have reg : InRegion (recordAt s 8) := (layout.2 8 (by omega)).1
  obtain ⟨lo,hi⟩ := reg
  unfold Far
  rw [UInt64.toNat_add]
  rw [show (swapSP + (-8)).toNat = 0x200001ff8 by decide]
  simp
  omega

/-- A positive minimum forces an invoke_signed syscall in the payout helper
    and get a zero result. The original memory contract binds the minimum
    and destination to the entry records. It does not constrain CPI results.
    The control-flow spine follows the pinned CompiledSwap.swap_success. -/
theorem positive_minimum {p : Prog} {fuel : Nat} {env : SvmState} (hp : p.entry = 0)
    (check : swapOK p.insns) (cert : payoutOK p.insns) (writes : swapWritesOK p.insns)
    (input : IsTag s 3) (calls : SwapCalls p s)
    (positive : 0 < (s.readU64 (ix s + 10)).toNat)
    (hr : Spec.run p fuel (start p s) = some (.exit 0 env)) :
    Invoked p.insns (start p s) := by
  have ok : Succeeds p.insns (start p s) := ⟨fuel,env,hr⟩
  simp only [swapOK, Bool.and_eq_true] at check
  obtain ⟨⟨⟨⟨⟨⟨⟨⟨⟨⟨⟨entry,call⟩,setup⟩,early⟩,rate⟩,price⟩,first⟩,_pay⟩,second⟩,guard⟩,tail⟩,endPC⟩ := check
  obtain ⟨len,u,original,f,startSetup,last,parsed⟩ := swapSetup hp entry input call setup ok
  have u10 := parsed.sp
  obtain ⟨v,sv,setupFee,v10,_,walk₁⟩ := via early.1 last (by decide) (ok.after startSetup)
  have feePool := (walk₁.register early.2 (by decide) (by decide)
    (Nat.le_refl _) (Nat.le_refl _)).trans parsed.pool
  have hf := ok.after (startSetup.trans setupFee)
  obtain ⟨n,_,⟨w,pw,fw,sw⟩,block,pc,fs,w10,stored⟩ :=
    protocol_fee p.insns (matched rate) sv v [f] _ rfl
  change pw = 3622 at pc
  change fw = [f] at fs
  change w 10 = v 10 at w10
  subst pw fw
  have feeRate : Visits p.insns ⟨v,3608,[f],sv⟩ ⟨w,3622,[f],sw⟩ := ⟨n,block⟩
  have hw := hf.after feeRate
  obtain ⟨b,pb,sb,rateBefore,bpc,b10,walk₂⟩ := pricing price last hw
  have hb := hw.after rateBefore
  obtain ⟨lenB,c,readB,c8,c10⟩ := firstRead first last bpc hb
  rcases splitPath cert last (hb.after readB) with paid | ⟨a,walk₃,a8,a10⟩
  · obtain ⟨m,n,leg,good⟩ := paid
    have prefixPath := ((((startSetup.trans setupFee).trans feeRate).trans rateBefore).trans readB)
    exact ⟨m,n,prefixPath.trans leg,good⟩
  have payPath := walk₃.visits
  have payout := readB.trans payPath
  have amt := a8.trans c8
  have amount := first
  simp only [firstOK, Bool.and_eq_true] at amount
  obtain ⟨⟨⟨⟨ha,_⟩,_⟩,_⟩,_⟩ := amount
  obtain ⟨lenA,g,⟨z,pz,fz,sz⟩,afterGuard,guardPassed,zpc,zfs,g10,minimum⟩ :=
    secondRead ha second guard last (hb.after payout)
  rw [amt] at minimum
  change pz = 3890 at zpc
  change fz = [f] at zfs
  subst pz fz
  have fromEntry := ((((((startSetup.trans setupFee).trans feeRate).trans rateBefore).trans
    payout).trans afterGuard).trans guardPassed)
  obtain ⟨t,st,passedFinish,_,_⟩ := via tail last (by decide) (ok.after fromEntry)
  obtain ⟨k,_,done⟩ := (fromEntry.trans passedFinish).suffix (fuel := fuel) hr
  have finish := endState last endPC done
  have spFee := v10.trans u10
  have spBefore := b10.trans (w10.trans spFee)
  have spAfter := a10.trans (c10.trans spBefore)
  let tr : SwapTrace p s env := ⟨_,_,_,_,_,_,_,_,len,startSetup,⟨rfl,parsed⟩,setupFee,rfl,feePool,feeRate,rfl,stored,rateBefore,bpc,
    lenB,payout,rfl,lenA,afterGuard,rfl,guardPassed,rfl,minimum,
    ⟨spFee,spBefore,spAfter,g10.trans spAfter⟩,passedFinish,
    ⟨u10,w10.trans spFee,rfl,walk₁,walk₂,_,readB,rfl,c10.trans spBefore,rfl,walk₃⟩,
    ⟨rfl,finish⟩⟩


  obtain ⟨_,minEq,d₁,d₂⟩ := tr.identify input.1 writes calls
  have guardBound := tr.slippage
  rw [minEq] at guardBound
  unfold tokenAmount at guardBound
  rw [d₁,d₂] at guardBound
  have eq : tr.after.env.readU64 (recordAt s 8 + 152) =
      tr.before.env.readU64 (recordAt s 8 + 152) := by
    change (sb.writeU64 (b 10 + (-8)) _).readU64 _ = sb.readU64 _
    rw [spBefore]
    exact r64_w64_far (recordFar input.1 parsed.enough)
  rw [eq] at guardBound
  omega

/-- The nested-write monitor discharges the call memory contract. -/
theorem checked_positive {p : Prog} {fuel : Nat} {env : SvmState} (hp : p.entry = 0)
    (check : swapOK p.insns) (cert : payoutOK p.insns) (writes : swapWritesOK p.insns)
    (input : IsTag s 3) (positive : 0 < (s.readU64 (ix s + 10)).toNat)
    (ok : checkedRun p.insns s fuel (start p s) = some (.exit 0 env)) :
    Invoked p.insns (start p s) := by
  obtain ⟨real,bounds⟩ := checkedRun_sound ok
  exact positive_minimum hp check cert writes input (NestedBounds.calls bounds input.1) positive real

#print axioms positive_minimum
#print axioms checked_positive

end LeanAmmV2.Compiled.Flow.Payout
