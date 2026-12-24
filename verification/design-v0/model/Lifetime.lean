import Quint
import Steps
quint_module "Pipeline.qnt"
set_option maxHeartbeats 6000000
variable {a b : Int} {ids : Quint.Set Int} {t : Target}

def space (x : World) :=
  let y := x.worker
  ((y.group.leader = true ∨ y.group.tools = true) → y.ws = true) ∧
  (y.storedResult = true → y.ws = false ∧ «Runtime::idle» y.group = true ∧
    (y.stage = "finish" ∨ y.stage = "discard" ∨ y.stage = "done")) ∧
  (y.ws = true → y.workspaceBase = y.tip ∧ y.tip ∈ y.fetched) ∧
  (y.stage = "check" → y.tip ∈ y.fetched) ∧
  (y.stage = "read" → y.tip ∈ y.fetched ∧ y.origin ≠ 0) ∧
  (y.stage = "fetch" → y.ws = false) ∧
  ((y.stage = "ready" ∨ y.stage = "work" ∨ y.stage = "publisher") → y.ws = true) ∧
  ((y.stage = "fetch" ∨ y.stage = "check" ∨ y.stage = "read" ∨ y.stage = "ready") → «Runtime::idle» y.group = true) ∧
  ((y.stage = "work" ∨ y.stage = "ready" ∨ y.stage = "check" ∨ y.stage = "fetch" ∨ y.stage = "read") → y.agentEnded = false) ∧
  (y.retryHang = true → y.group.stop ≠ "crash") ∧
  (x.forge.head ∈ x.forge.ancestors) ∧
  (x.net.pending = true → x.net.msg.op = .Read → y.tip ∈ y.fetched ∧ (y.stage = "read" ∨ y.stage = "discard") ∧ y.agentEnded = false ∧ y.origin ≠ 0) ∧
  ((x.net.wire = "response" ∨ x.net.wire = "request" ∨ x.net.wire = "download" ∨ x.net.wire = "r2") → x.net.pending = true) ∧
  (x.net.pending = true → x.net.msg.op = .Read → «Runtime::idle» y.group = true ∧ y.storedResult = false) ∧
  (y.storedResult = true → x.net.pending = true → x.net.msg.op = .Finish ∨ x.net.msg.op = .Start)

def lifecycle (_ : Theory a ids b t) (s : State (FieldAbstractType a ids b t)) :=
  ((s.verb ∈ Quint.Set.ofList ["checkpoint","destroy","publisher"] → «Runtime::idle» s.prev.worker.group = true) ∧
   (s.verb = "destroy" → s.prev.worker.checkpoint = true)) ∧
  ((s.verb = "resume" → (s.prev.worker.agentEnded ≠ true ∨ s.sys.worker.stage = "publisher") ∧
    (s.prev.worker.group.stop ≠ "crash" ∨ connected s.prev.net = true)) ∧
   (s.sys.worker.group.steered = true ∧ s.verb = "resume" → s.prev.worker.group.stop = "tool"))

theorem spaces (th : Theory a ids b t) (s : State (FieldAbstractType a ids b t))
    (hr : (relationalTransitionSystem a ids b t).reachable th s) : space s.sys ∧ lifecycle th s := by
  apply reachable_induction (fun th s => space s.sys ∧ lifecycle th s) _ _ th s hr
  · intro _ _ _ hi; cases hi
    simp [space,lifecycle,initial,unassigned,link,«Runtime::quiet»,Quint.Set.ofList]
  · intro _ _ _ _ h step
    replace h := h.1
    cases step <;> simp [w,g,f,n,conn,cp,FieldRepresentation.get,getFrom,lifecycle,Quint.Set.ofList] at *
    all_goals first | exact h | skip
    all_goals simp [space,unassigned,link,«Runtime::idle»,«Runtime::quiet»,«Runtime::resume»,«Runtime::spawn»,
      «Runtime::progress»,«Runtime::stopGroup»,online,w,conn,FieldRepresentation.get,getFrom] at *
    all_goals first | (solve | grind (splits := 32) only) | skip
    all_goals try simp [acknowledge,nextReport,needsStart,w,conn,FieldRepresentation.get,getFrom,forWork,«Protocol::request»] at *
    all_goals repeat' split
    all_goals try grind (splits := 40) only

theorem sameFetch_holds : holds% sameFetch := by
  intro _ _ _ _ th s hr
  exact (spaces th s hr).1.2.2.1

theorem lifetimeSafe_holds : holds% lifetimeSafe := by
  intro _ _ _ _ th s hr
  obtain ⟨h,l⟩ := spaces th s hr
  exact ⟨⟨⟨⟨l.1,h.1⟩,fun saved => ⟨by change ¬s.sys.worker.ws = true; simp [(h.2.1 saved).1],(h.2.1 saved).2.1⟩⟩,l.2.1⟩,l.2.2⟩

theorem completionBound_holds : holds% completionBound := by
  intro a ids b t th s hr
  let safe := fun (_ : Theory a ids b t) (x : State (FieldAbstractType a ids b t)) =>
    (x.verb = "pushed" → x.sys.forge.head = x.prev.forge.pendingCommit ∧
      (x.prev.forge.sender ≠ x.sys.worker.id → x.sys.worker = x.prev.worker)) ∧
    (x.verb = "launch" → x.prev.forge.flight ≠ true)
  apply reachable_induction safe _ _ th s hr
  · intro _ _ _ hi; cases hi; simp [safe]
  · intro _ _ _ _ _ step
    cases step <;> simp [safe,w,f,conn,FieldRepresentation.get,getFrom] at *
    all_goals grind only

#print axioms lifetimeSafe_holds
#print axioms sameFetch_holds
#print axioms completionBound_holds
