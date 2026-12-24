import Quint
quint_module "Ledger.qnt" (temporalProps := [rest, publishedRest])
#gen_steps
variable {ws : Quint.Set Int} {l : Int} {rs : Quint.Set Request} {source target : Int}

def quiet (j : Job) := (j.phase = Status.Queued ∨ «Protocol::terminal» j.phase = true) ∨ j.phase = .Removed

theorem stable (j : Job) (r : Request) (n t due : Int) (h : quiet j) (ha : «Protocol::admin» r.op = true) :
    quiet («Protocol::transact» j r n t due) := by
  have e : «Protocol::view» j r n = j := by
    unfold «Protocol::view» «Protocol::expire»
    repeat' split
    all_goals simp [quiet,«Protocol::terminal»] at * <;> grind
  simp only [«Protocol::transact»,e,«Protocol::touch»,ha]
  rcases h with ((h|h)|h)
  · simp [«Protocol::admin»] at ha
    by_cases zero : j.latest.token = 0 <;> rcases ha with ((p|p)|p) <;>
      simp [quiet,«Protocol::respond»,«Protocol::commit»,h,p,zero,«Protocol::gate»,
        «Protocol::admin»,«Protocol::terminal»,«Protocol::decision»,«Protocol::abortJob»]
  · simp [quiet,«Protocol::commit»,h]
  · simp [quiet,«Protocol::respond»,«Protocol::commit»,h,«Protocol::gate»,ha,«Protocol::decision»]

def inspected (_ : Theory target source ws l rs) (s : State (FieldAbstractType target source ws l rs)) :=
  ((((s.asked.op = .Inspect ∧ s.answer.code = "ok") ∧ s.now ≥ s.before.latest.deadline) ∧
    s.before.phase ≠ .Publishing) ∧ ((s.before.latest.release = .Live ∨ s.before.phase = .Queued) ∨
      «Protocol::terminal» s.before.phase = true)) → quiet s.job

theorem inspectedInd (th : Theory target source ws l rs) (s : State (FieldAbstractType target source ws l rs))
    (hr : (relationalTransitionSystem target source ws l rs).reachable th s) : inspected th s := by
  apply reachable_induction inspected _ _ th s hr
  · intro _ _ _ hi; cases hi; simp [inspected,initialJob,«Protocol::fresh»,quiet]
  · intro _ src _ _ h step
    cases step with
    | stutter => exact h
    | tick => simp [inspected,«Protocol::decision»]
    | call =>
      rintro ⟨⟨⟨⟨op,_⟩,late⟩,np⟩,live⟩
      dsimp only at op late np live ⊢
      cases he : src.job.phase <;> simp [quiet,«Protocol::transact»,«Protocol::view»,«Protocol::expire»,
        «Protocol::respond»,«Protocol::touch»,«Protocol::decision»,«Protocol::commit»,«Protocol::terminal»,
        «Protocol::abortJob»,«Protocol::gate»,«Protocol::admin»,op,he,Int.not_lt.mpr late] at * <;> grind

theorem expiryInspect_holds : holds% expiryInspect := by
  intro _ _ _ _ _ th s hr
  exact inspectedInd th s hr

theorem actualStep (th : Theory target source ws l rs) (x y : State (FieldAbstractType target source ws l rs))
    (hs : (relationalTransitionSystem target source ws l rs).next th x y) : Step th x y := by
  simp [relationalTransitionSystem,RelationalTransitionSystem.next,Next] at hs
  obtain ⟨label, tr⟩ := hs
  cases label
  all_goals simp [NextAct] at tr
  · rw [call.ext.derived_eq] at tr
    rcases tr with ⟨r,w,hw,o,ho,c,hc,hr,d,hd,eq⟩
    subst y
    exact Step.call r w hw o ho c hc hr d hd
  · rw [tick.ext.derived_eq] at tr
    subst y
    exact Step.tick
  · rw [stutter.ext.derived_eq] at tr
    subst y
    exact Step.stutter

theorem nextQuiet (th : Theory target source ws l rs) (x y : State (FieldAbstractType target source ws l rs))
    (hs : (relationalTransitionSystem target source ws l rs).next th x y)
    (h : quiet x.job) (a : «Protocol::admin» y.asked.op = true) : quiet y.job := by
  cases actualStep th x y hs with
  | stutter => exact h
  | tick => exact h
  | call => exact stable _ _ _ _ _ h a

theorem rest_holds : holds_temporal% rest := by
  intro target source ws l rs th ha e hi hn
  rintro ⟨i,admin,j,inspect⟩
  refine ⟨i+j,?_⟩
  intro k
  change quiet (e (0+(i+j)+k)).job
  induction k with
  | zero =>
    have hr := Quint.Obligation.reachable_of_behavior (sys := relationalTransitionSystem target source ws l rs)
      (th := th) (e := e) ha hi hn (0+i+j)
    simpa [Nat.add_assoc] using inspectedInd th _ hr inspect
  | succ k ih =>
    have a := admin (j+k+1)
    change «Protocol::admin» (e (0+i+(j+k+1))).asked.op = true at a
    have step := hn (0+(i+j)+k)
    apply nextQuiet th _ _ step ih
    simpa only [Nat.add_assoc] using a

def replacementJob (j : Job) := j.phase = .Publishing ∧ j.latest.publishing ≠ true

def bidAtExpiry (j : Job) (r : Request) (n : Int) :=
  ((((j.phase = .Publishing ∧ n ≥ j.latest.deadline) ∧ r.op = .Claim) ∧ r.valid = true) ∧ r.socket = true) ∧ j.latest.eid ∉ r.held

theorem take (j : Job) (r : Request) (n tok due : Int) (h : bidAtExpiry j r n) :
    replacementJob («Protocol::transact» j r n tok due) := by
  rcases h with ⟨⟨⟨⟨⟨hp,late⟩,op⟩,valid⟩,socket⟩,held⟩
  simp [«Protocol::transact», «Protocol::view», «Protocol::expire», «Protocol::touch», «Protocol::respond», «Protocol::gate»,
    «Protocol::decision», «Protocol::available», «Protocol::shaped», «Protocol::admin», «Protocol::commit»,
    «Protocol::terminal», «Protocol::grant», «Protocol::emptyAttempt», op, valid, socket, hp, late, held, replacementJob]

theorem finishAvailable (j : Job) (r : Request) (n tok due : Int) (h : finishInput j r n = true) :
    «Protocol::terminal» («Protocol::transact» j r n tok due).phase = true := by
  simp [finishInput,«Protocol::active»] at h
  obtain ⟨⟨⟨⟨⟨⟨⟨⟨ht,rm⟩,op⟩,shape⟩,socket⟩,address⟩,⟨live,timely⟩⟩,no⟩,outcome⟩ := h
  have own : r.token = j.latest.token := by simp [«Protocol::addresses»] at address; grind only
  have gate : «Protocol::gate» j r = "pass" := by
    simp [«Protocol::gate»,«Protocol::owns»,«Protocol::admin»,op,shape,socket,own,address]
  have beforeExpiry : ¬ j.latest.deadline ≤ n := by omega
  have decision : «Protocol::respond» j r n = «Protocol::decision» "ok" .Settle := by
    simp [«Protocol::respond»,gate,rm,op,own,no,live,beforeExpiry]
    simp [«Protocol::success»] at outcome ⊢
    grind only
  have view : «Protocol::view» j r n = j := by simp [«Protocol::view»,«Protocol::expire»,beforeExpiry]
  simp only [«Protocol::transact»,view,decision,«Protocol::decision»]
  unfold «Protocol::touch»
  split <;> simp [«Protocol::commit»,ht,«Protocol::terminal»] <;> grind

def checkpointStage (j : Job) (files : Quint.Set Int) :=
  (j.phase = .Publishing ∧ («Protocol::handoff» j.latest).origin ∈ files) ∧ j.latest.pushed = «Protocol::unpublished»
def pushStage (j : Job) := (j.phase = .Publishing ∧ j.latest.pushed ≠ «Protocol::unpublished») ∧ j.latest.published = «Protocol::unpublished»
def confirmedStage (j : Job) := j.phase = .Publishing ∧ j.latest.published ≠ «Protocol::unpublished»

theorem advanceRerun (j : Job) (r : Request) (n tok due : Int) :
    let next := «Protocol::transact» j r n tok due
    (startInput j r n = true → next.phase = .Running ∧ next.latest.started = true) ∧
    (publishInput j r n = true → (next.phase = .Publishing ∧ next.latest.publishing = true) ∧
      («Protocol::handoff» next.latest).origin = next.latest.eid) := by
  dsimp only
  constructor <;> intro h
  all_goals simp [startInput,publishInput,incoming,«Protocol::active»] at h
  all_goals have addr : «Protocol::addresses» j j.latest r = true := by grind only
  all_goals have same : r.token = j.latest.token := by simp [«Protocol::addresses»] at addr; grind only
  all_goals have timely : n < j.latest.deadline := by grind only
  all_goals have live : j.latest.release = .Live := by grind only
  all_goals have socket : r.socket = true := by grind only
  all_goals have shape : «Protocol::shaped» r = true := by grind only
  all_goals have no : j.latest.result = false := by grind only
  all_goals have late := Int.not_le.mpr timely
  · have phase : j.phase = .Publishing := by grind only
    obtain ⟨⟨⟨⟨_,op⟩,accepted⟩,start⟩,push⟩ := h
    simp [«Protocol::transact»,«Protocol::view»,«Protocol::expire»,«Protocol::gate»,«Protocol::owns»,
      «Protocol::touch»,«Protocol::active»,«Protocol::respond»,«Protocol::decision»,«Protocol::commit»,
      «Protocol::terminal»,«Protocol::admin»,addr,same,live,timely,late,shape,socket,no,op,accepted,start,push,phase]
  · obtain ⟨⟨⟨⟨⟨⟨⟨⟨phase,start⟩,pub⟩,_⟩,_⟩,op⟩,_⟩,_⟩,_⟩ := h
    simp [«Protocol::transact»,«Protocol::view»,«Protocol::expire»,«Protocol::gate»,«Protocol::owns»,
      «Protocol::touch»,«Protocol::active»,«Protocol::respond»,«Protocol::decision»,«Protocol::commit»,
      «Protocol::terminal»,«Protocol::admin»,«Protocol::handoff»,addr,same,live,timely,late,shape,socket,no,op,start,pub,phase]

theorem advancePublication (j : Job) (r : Request) (n tok due : Int) (files : Quint.Set Int) :
    let next := «Protocol::transact» j r n tok due
    let saved := if r.op = .Upload ∧ («Protocol::respond» («Protocol::view» j r n) r n).code = "ok" then
      files ∪ Quint.Set.ofList [r.eid] else files
    (uploadInput j r n = true → checkpointStage next saved) ∧
    (pushInput j r n = true → pushStage next) ∧
    (confirmInput j r n = true → confirmedStage next) := by
  dsimp only
  have gate (hin : incoming j r n = true) (op : r.op = .Upload ∨ r.op = .Pushed ∨ r.op = .Published) :
      «Protocol::gate» j r = "pass" ∧ «Protocol::view» j r n = j ∧ r.token = j.latest.token ∧
      r.eid = j.latest.eid ∧ j.latest.release = .Live ∧ n < j.latest.deadline ∧ j.phase = .Publishing ∧ j.latest.result ≠ true := by
    simp [incoming,«Protocol::active»] at hin
    have addr := hin.2
    have shape := hin.1.2
    have sock := hin.1.1.2
    have id := addr
    simp [«Protocol::addresses»] at id
    have same : r.token = j.latest.token := by grind only
    have g : «Protocol::gate» j r = "pass" := by
      rcases op with o|o|o <;> simp [«Protocol::gate»,«Protocol::admin»,«Protocol::owns»,o,shape,sock,same,addr] at * <;> grind
    refine ⟨g,?_,same,?_⟩
    · simp [«Protocol::view»,«Protocol::expire»,g]; grind only
    · grind
  refine ⟨?_,?_,?_⟩
  all_goals intro h
  all_goals simp [uploadInput,pushInput,confirmInput] at h
  all_goals have hin : incoming j r n = true := by grind only
  all_goals obtain ⟨pass,v,same,eid,live,timely,phase,no⟩ := gate hin (by grind only)
  all_goals have shape : «Protocol::shaped» r = true := by simp [incoming] at hin; grind only
  all_goals have late := Int.not_le.mpr timely
  all_goals simp [«Protocol::shaped»,«Protocol::unpublished»] at shape
  · obtain ⟨⟨⟨_,op⟩,pub⟩,before⟩ := h
    simp [checkpointStage,«Protocol::transact»,v,«Protocol::touch»,«Protocol::active»,«Protocol::respond»,
      «Protocol::decision»,«Protocol::commit»,«Protocol::terminal»,«Protocol::admin»,«Protocol::handoff»,
      pass,same,live,timely,late,phase,no,op,pub,eid,before]
  · obtain ⟨⟨⟨⟨_,op⟩,stored⟩,before⟩,unverified⟩ := h
    have diff : r.confirmation ≠ «Protocol::unpublished» := by simp [«Protocol::unpublished»]; grind
    simp [pushStage,«Protocol::transact»,v,«Protocol::touch»,«Protocol::active»,«Protocol::respond»,
      «Protocol::decision»,«Protocol::commit»,«Protocol::terminal»,«Protocol::admin»,
      pass,same,live,timely,late,phase,no,op,stored,before,unverified,diff]
  · obtain ⟨⟨⟨⟨⟨_,op⟩,before⟩,unverified⟩,branch⟩,commit⟩ := h
    have diff : r.confirmation ≠ «Protocol::unpublished» := by simp [«Protocol::unpublished»]; grind
    simp [confirmedStage,«Protocol::transact»,v,«Protocol::touch»,«Protocol::active»,«Protocol::respond»,
      «Protocol::decision»,«Protocol::commit»,«Protocol::terminal»,«Protocol::admin»,
      pass,same,live,timely,late,phase,no,op,before,unverified,branch,commit,diff]

def publicationEffects (_ : Theory target source ws l rs) (s : State (FieldAbstractType target source ws l rs)) :=
    (bidAtExpiry s.before s.asked s.now → replacementJob s.job) ∧
    (finishInput s.before s.asked s.now = true → «Protocol::terminal» s.job.phase = true) ∧
    ((startInput s.before s.asked s.now = true → s.job.phase = .Running ∧ s.job.latest.started = true) ∧
     (publishInput s.before s.asked s.now = true → (s.job.phase = .Publishing ∧ s.job.latest.publishing = true) ∧
        («Protocol::handoff» s.job.latest).origin = s.job.latest.eid)) ∧
    (uploadInput s.before s.asked s.now = true → checkpointStage s.job s.objects) ∧
    (pushInput s.before s.asked s.now = true → pushStage s.job) ∧
    (confirmInput s.before s.asked s.now = true → confirmedStage s.job)

theorem publishedRest_holds : holds_temporal% publishedRest := by
  intro target source ws l rs th ha e hi hn fair i abandoned
  have effects (n : Nat) : publicationEffects th (e n) := by
    have hr := Quint.Obligation.reachable_of_behavior (sys := relationalTransitionSystem target source ws l rs) (th := th) (e := e) ha hi hn n
    apply reachable_induction publicationEffects _ _ th (e n) hr
    · intro _ _ _ init; cases init; simp [publicationEffects,bidAtExpiry,finishInput,startInput,publishInput,uploadInput,pushInput,confirmInput,initialJob,«Protocol::fresh»,«Protocol::request»]
    · intro _ _ _ _ ih hs
      cases hs with
      | stutter => exact ih
      | tick => simp [publicationEffects,bidAtExpiry,finishInput,startInput,publishInput,uploadInput,pushInput,confirmInput,«Protocol::request»]
      | call => exact ⟨take _ _ _ _ _,finishAvailable _ _ _ _ _,advanceRerun _ _ _ _ _,advancePublication _ _ _ _ _ _⟩
  let ends := fun i => ∃ d : Nat, «Protocol::terminal» (e (0+i+d)).job.phase = true
  have shift (i d : Nat) (h : ends (i+d)) : ends i := by
    obtain ⟨k,done⟩ := h; exact ⟨d+k,by simpa [Nat.add_assoc] using done⟩
  have last (i : Nat) (h : confirmedStage (e (0+i)).job) : ends i := by
    obtain ⟨d,r⟩ := fair.2.2 i h
    exact ⟨d,(effects _).2.1 r⟩
  have verify (i : Nat) (h : pushStage (e (0+i)).job) : ends i := by
    obtain ⟨d,r|r⟩ := fair.2.1.2 i h
    · exact shift i d (last _ (by rw [← Nat.add_assoc]; exact (effects _).2.2.2.2.2 r))
    · exact ⟨d,(effects _).2.1 r⟩
  have push (i : Nat) (h : checkpointStage (e (0+i)).job (e (0+i)).objects) : ends i := by
    obtain ⟨d,(r|r)|r⟩ := fair.2.1.1.2 i h
    · exact shift i d (verify _ (by rw [← Nat.add_assoc]; exact (effects _).2.2.2.2.1 r))
    · exact shift i d (last _ (by rw [← Nat.add_assoc]; exact (effects _).2.2.2.2.2 r))
    · exact ⟨d,(effects _).2.1 r⟩
  have upload (i : Nat) (h : publishInput (e (0+i)).before (e (0+i)).asked (e (0+i)).now = true) : ends i := by
    have stage := (effects _).2.2.1.2 h
    obtain ⟨d,r|r⟩ := fair.2.1.1.1.2 i ⟨⟨⟨h,stage.1.1⟩,stage.1.2⟩,stage.2⟩
    · exact shift i d (push _ (by rw [← Nat.add_assoc]; exact (effects _).2.2.2.1 r))
    · exact ⟨d,(effects _).2.1 r⟩
  have publish (i : Nat) (h : startInput (e (0+i)).before (e (0+i)).asked (e (0+i)).now = true) : ends i := by
    have stage := (effects _).2.2.1.1 h
    obtain ⟨d,r|r⟩ := fair.2.1.1.1.1.2 i ⟨⟨h,stage.1⟩,stage.2⟩
    · exact shift i d (upload _ (by rw [← Nat.add_assoc]; exact r))
    · exact ⟨d,(effects _).2.1 r⟩
  have complete (i : Nat) (h : replacementJob (e (0+i)).job) : ends i := by
    by_cases saved : («Protocol::handoff» (e (0+i)).job.latest).origin ∈ (e (0+i)).objects
    · by_cases confirmed : (e (0+i)).job.latest.published = «Protocol::unpublished»
      · by_cases before : (e (0+i)).job.latest.pushed = «Protocol::unpublished»
        · exact push i ⟨⟨h.1,saved⟩,before⟩
        · exact verify i ⟨⟨h.1,before⟩,confirmed⟩
      · exact last i ⟨h.1,confirmed⟩
    obtain ⟨d,r|r⟩ := fair.2.1.1.1.1.1 i ⟨h,saved⟩
    · exact shift i d (publish _ (by rw [← Nat.add_assoc]; exact r))
    · exact ⟨d,(effects _).2.1 r⟩
  have reaches : ends i := by
    obtain ⟨d,requested|offered⟩ := fair.1 i abandoned
    · exact shift i d (complete _ (by rw [← Nat.add_assoc]; exact (effects _).1 requested))
    · exact ⟨d,(effects _).2.1 offered⟩
  obtain ⟨d,done⟩ := reaches
  refine ⟨d,?_⟩
  intro k
  change «Protocol::terminal» (e (0+i+d+k)).job.phase = true
  induction k with
  | zero => exact done
  | succ k ih =>
    rw [Nat.add_succ]
    have stable (r : Request) (now tok due : Int) :
        («Protocol::transact» (e (0+i+d+k)).job r now tok due) = (e (0+i+d+k)).job := by
      generalize (e (0+i+d+k)).job = j at ih ⊢
      cases hp : j.phase <;> simp [«Protocol::terminal»,hp] at ih
      simp [«Protocol::transact»,«Protocol::view»,«Protocol::expire»,«Protocol::touch»,«Protocol::commit»,«Protocol::terminal»,hp]
    have step := actualStep th _ _ (hn (0+i+d+k))
    generalize e (0+i+d+k+1) = dst at step ⊢
    cases step with
    | stutter => exact ih
    | tick => exact ih
    | call => simp only [stable]; exact ih
#print axioms expiryInspect_holds
#print axioms publishedRest_holds
#print axioms rest_holds
end Ledger
