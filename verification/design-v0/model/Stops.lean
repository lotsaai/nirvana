import Quint
quint_module "Journal.qnt"
#gen_steps

variable {ids tools : Quint.Set Int}

def ordered (_ : Theory ids tools) (s : State (FieldAbstractType ids tools)) :=
  (s.verb = "signal" ∨ s.verb = "sweep" →
    s.prev.online = true ∧ (Quint.Map.get s.prev.db s.target).reason ≠ Cause.NoneYet) ∧
  (s.verb = "signal" →
    (Quint.Map.get s.prev.processes s.target).start = (Quint.Map.get s.prev.db s.target).start) ∧
  (s.verb = "resume" → (Quint.Map.get s.prev.db s.target).reason = Cause.Hang ∧
    ∀ p ∈ Quint.Set.union ids tools, (Quint.Map.get s.prev.processes p).owner ≠ s.target)

theorem orders (th : Theory ids tools) (s : State (FieldAbstractType ids tools))
    (hr : (relationalTransitionSystem ids tools).reachable th s) : ordered th s := by
  apply reachable_induction ordered _ _ th s hr
  · intro _ _ _ hi; cases hi; simp [ordered]
  · intro _ _ _ _ _ step
    cases step <;> simp [ordered, row, quiet, pids, FieldRepresentation.get, getFrom] at *
    all_goals grind only

theorem writeAhead_holds : holds% writeAhead := by
  intro _ _ th s hr
  exact (orders th s hr).1

theorem leaderIdentity_holds : holds% leaderIdentity := by
  intro _ _ th s hr
  exact (orders th s hr).2.1

theorem resumedHang_holds : holds% resumedHang := by
  intro _ _ th s hr
  exact (orders th s hr).2.2

def durable (_ : Theory ids tools) (s : State (FieldAbstractType ids tools)) :=
  ((s.verb = "restart" ∨ s.verb = "crash") → s.worker.db = s.prev.db ∧ s.worker.processes = s.prev.processes) ∧
  (s.verb = "restart" → ∀ i ∈ ids, Quint.Map.get s.worker.intent i = (Quint.Map.get s.prev.db i).reason)

theorem crashSafe_holds : holds% crashSafe := by
  intro _ _ th s hr
  apply reachable_induction durable _ _ th s hr
  · intro _ _ _ hi; cases hi; simp [durable]
  · intro _ _ _ _ _ step
    cases step <;> simp [durable]
    intro i hi
    simp [Quint.Map.get_mapBy _ hi, row, FieldRepresentation.get, getFrom]

def exactSweep (_ : Theory ids tools) (s : State (FieldAbstractType ids tools)) :=
  s.verb = "sweep" → ∀ p ∈ Quint.Set.union ids tools,
    Quint.Map.get s.worker.processes p =
      (if decide ((Quint.Map.get s.prev.processes p).tag = s.target) = true then empty else Quint.Map.get s.prev.processes p)

theorem sweepTags_holds : holds% sweepTags := by
  intro ids tools th s hr
  apply reachable_induction exactSweep _ _ th s hr
  · intro _ _ _ hi; cases hi; simp [exactSweep]
  · intro _ _ _ _ _ step
    cases step <;> simp [exactSweep, pids]
    intro p hp
    have mem : p ∈ Quint.Set.union ids tools := by simpa using hp
    simp [Quint.Map.get_mapBy _ mem]

def identity (ids tools : Quint.Set Int) (w : Worker) :=
  (∀ i ∈ ids, i ≠ 0 ∧ i ∉ tools ∧
    ((Quint.Map.get w.db i).start > 0 → (Quint.Map.get w.processes i).start = (Quint.Map.get w.db i).start →
      (Quint.Map.get w.processes i).owner = i)) ∧
  (∀ p ∈ Quint.Set.union ids tools, (Quint.Map.get w.processes p).tag ≠ 0 →
    (Quint.Map.get w.processes p).owner = (Quint.Map.get w.processes p).tag)

def separate (_ : Theory ids tools) (s : State (FieldAbstractType ids tools)) :=
  s.verb = "signal" ∨ s.verb = "sweep" → ∀ p ∈ Quint.Set.union ids tools,
    let proc := Quint.Map.get s.prev.processes p
    if (if s.verb = "signal" then p == s.target else proc.tag == s.target) then
      proc.owner = s.target ∧ Quint.Map.get s.worker.processes p = empty
    else Quint.Map.get s.worker.processes p = proc

theorem identityInitial {th : Theory ids tools} {s : State (FieldAbstractType ids tools)}
    (hi : Initial th s) : identity ids tools s.worker := by
  · cases hi
    constructor
    · intro i hi
      have mem : i ∈ Quint.Set.union ids tools := by simp [hi]
      simp [blank,pids,Quint.Map.get_mapBy _ hi,Quint.Map.get_mapBy _ mem,vacant]
      simp [pids] at *
      constructor
      · grind only
      · intro htool
        have joint : i ∈ tools.intersect ids := by simp [hi,htool]
        have disjoint : tools.intersect ids = Quint.Set.ofList [] := by assumption
        simp [disjoint] at joint
    · intro p hp; simp [blank,pids,Quint.Map.get_mapBy _ hp,empty]

theorem identityStep {th : Theory ids tools} {src dst : State (FieldAbstractType ids tools)}
    (h : identity ids tools src.worker) (step : Step th src dst) : identity ids tools dst.worker := by
  · cases step <;> first | exact h | skip
    all_goals constructor <;> intro p hp
    all_goals have base := h.1 p
    all_goals have tag := h.2 p
    all_goals have mem : p ∈ Quint.Set.union ids tools := by simp at hp ⊢; grind
    all_goals simp [row,pids,FieldRepresentation.get,getFrom,child,empty,Quint.Map.get_mapBy _ mem] at *
    all_goals try grind

theorem isolated_holds : holds% isolated := by
  intro ids tools th s hr
  have done : identity ids tools s.worker ∧ separate th s := by
    apply reachable_induction (fun th s => identity ids tools s.worker ∧ separate th s) _ _ th s hr
    · intro _ _ _ hi; exact ⟨identityInitial hi,by cases hi; simp [separate]⟩
    · intro _ src _ _ h step
      refine ⟨identityStep h.1 step,?_⟩
      replace h := h.1
      cases step <;> simp [separate,pids,row,FieldRepresentation.get,getFrom] at *
      all_goals intro p hp
      all_goals have mem : p ∈ Quint.Set.union ids tools := by simpa using hp
      all_goals have tag := h.2 p mem
      all_goals have lead := h.1 p
      all_goals unfold identity at h
      all_goals try simp [Quint.Map.get_mapBy _ mem]
      all_goals grind
  intro op p hp
  have he := done.2 op p hp
  simp [FieldRepresentation.get,getFrom] at he ⊢; grind only

#print axioms isolated_holds
#print axioms writeAhead_holds
#print axioms crashSafe_holds
#print axioms leaderIdentity_holds
#print axioms sweepTags_holds
#print axioms resumedHang_holds
