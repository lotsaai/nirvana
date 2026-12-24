import Quint
import Archive
quint_module "Pipeline.qnt"
set_option maxHeartbeats 6500000
variable {a b : Int} {ids : Quint.Set Int} {t : Target}

def sealedWork (s : World) :=
  let x := s.worker
  ((x.stage = "work" ∨ x.stage = "ready") → x.io.ended = false ∧ x.agentEnded = false ∧ x.io.accepted = false) ∧
  ((x.stage = "fetch" ∨ x.stage = "check" ∨ x.stage = "read") → x.io.ended = false ∧ x.agentEnded = false ∧ x.io.accepted = false) ∧
  (x.stage = "work" → x.io.ran = true) ∧
  ((x.stage = "publisher" ∨ x.stage = "write" ∨ x.stage = "merge" ∨ x.stage = "push" ∨ x.stage = "message" ∨ x.stage = "built" ∨ x.stage = "record") → x.agentEnded = true) ∧
  (x.group.leader = true → x.stage = "work" ∨ x.agentEnded = true ∨ x.stage = "discard") ∧
  (x.stage = "upload" → x.io.ended = true ∧ (x.agentEnded = true ∨ x.outcome = .Failed ∨ x.outcome = .Cancelled)) ∧
  (x.io.accepted = true → «Transfer::ready» x.io = true) ∧
  (s.net.pending = true →
    (s.net.msg.op = .Upload → x.io.ended = true ∧ x.io.file = true) ∧
    (s.net.msg.op = .Finish → «Transfer::ready» x.io = true ∧ x.group.leader = false ∧ (x.stage = "finish" ∨ x.stage = "discard")) ∧
    (s.net.msg.op = .Read → x.io.ended = false ∧ x.agentEnded = false ∧ x.io.accepted = false ∧
      x.group.leader = false ∧ x.origin ≠ 0 ∧ (x.stage = "read" ∨ x.stage = "discard")) ∧
    (s.net.msg.op = .Publish → x.io.ended = true ∧ x.agentEnded = true) ∧
    (s.net.msg.op = .Published → x.agentEnded = true)) ∧
  (x.stage = "finish" → x.group.leader = false ∧ x.storedResult = true) ∧
  (x.stage = "read" → x.origin ≠ 0 ∧ x.group.leader = false) ∧
  ((x.stage = "check" ∨ x.stage = "fetch") → x.group.leader = false) ∧
  (x.stage = "record" → x.io.ended = true) ∧
  ((x.stage = "confirm" ∨ x.stage = "verify" ∨ x.stage = "pr") → x.agentEnded = true) ∧
  (x.stage = "work" ∧ x.group.stop = "cancel" → x.outcome = .Cancelled) ∧
  (x.stage = "stopping" → x.agentEnded = true ∨ x.outcome = .Failed ∨ x.outcome = .Cancelled) ∧
  (s.net.wire = "response" ∨ s.net.wire = "r2" ∨ s.net.wire = "download" ∨ s.net.wire = "request" → s.net.pending = true)

theorem eitherNotSettle {p : Prop} [Decidable p] {x y : Decision}
    (hx : x.change ≠ .Settle) (hy : y.change ≠ .Settle) : (if p then x else y).change ≠ .Settle := by split <;> assumption

theorem settleIsFinish (j : Job) (r : Request) (n : Int) :
    («Protocol::respond» j r n).change = .Settle → r.op = .Finish := by
  by_cases op : r.op = Op.Finish
  · exact fun _ => op
  simp [«Protocol::respond»,op,«Protocol::decision»]
  repeat' apply eitherNotSettle
  all_goals simp

theorem settlementOnly (j : Job) (r : Request) (n t due : Int) :
    («Protocol::transact» j r n t due).settlements > j.settlements →
    («Protocol::respond» («Protocol::view» j r n) r n).change = .Settle ∧ r.op = .Finish := by
  let v := «Protocol::view» j r n
  let u := «Protocol::touch» v r n due
  have hv : v.settlements = j.settlements := by
    unfold v «Protocol::view» «Protocol::expire»; repeat' split
    all_goals rfl
  have hu : u.settlements = j.settlements := by unfold u «Protocol::touch»; split <;> exact hv
  have rule := settleIsFinish v r n
  simp only [«Protocol::transact»]
  rw [show «Protocol::view» j r n = v from rfl,show «Protocol::touch» v r n due = u from rfl]
  generalize («Protocol::respond» v r n).change = d at rule ⊢
  unfold «Protocol::commit»; split
  · simp [hu]
  cases d <;> simp [«Protocol::abortJob»,«Protocol::grant»,hu] at * <;> grind only

def projection (_ : Theory a ids b t) (s : State (FieldAbstractType a ids b t)) :=
  ((((s.verb = "session" → «Transfer::enabledIO» s.prev.worker.io .Session = true) ∧
     (s.verb = "write" → «Transfer::enabledIO» s.prev.worker.io .Write = true)) ∧
    ((s.verb = "deliver" ∧ s.prev.net.code = "ok") ∧ s.prev.net.msg.op = .Upload →
      «Transfer::enabledIO» s.prev.worker.io .Ack = true)) ∧
   (s.sys.cp.settlements > s.prev.cp.settlements → s.sys.worker.io.accepted = true ∧ «Transfer::enabledIO» s.prev.worker.io .Accept = true)) ∧
  (s.verb = "tx" ∧ s.sys.net.wire = "r2" → «Transfer::enabledIO» s.prev.worker.io .Authorise = true)

theorem inputStep {th : Theory a ids b t} {src dst : State (FieldAbstractType a ids b t)}
    (h : sealedWork src.sys) (old : objectsOK src.sys) (step : Step th src dst) : sealedWork dst.sys ∧ projection th dst := by
  have settle (r : Request) := settlementOnly src.sys.cp r src.sys.now (src.sys.cp.latest.token+2) (src.sys.now+b)
  have finish (r : Request) := settleIsFinish («Protocol::view» src.sys.cp r src.sys.now) r src.sys.now
  have ack := old.2.2.2.2.2.1
  clear old
  cases step <;> simp [projection,w,g,n,cp,conn,f,FieldRepresentation.get,getFrom,«Transfer::enabledIO»] at *
  all_goals try simp [«Runtime::idle»] at *
  all_goals first | exact h | skip
  all_goals simp [sealedWork,link,unassigned,«Transfer::initialIO»,«Transfer::applyIO»,«Transfer::ready»,
    «Protocol::success»,«Runtime::spawn»,«Runtime::quiet»,«Runtime::resume»,«Runtime::stopGroup»,«Runtime::progress»] at h ⊢
  all_goals first | (solve | grind (splits := 30) only) | skip
  all_goals try simp [acknowledge,nextReport,needsStart,w,conn,FieldRepresentation.get,getFrom,forWork,
    «Protocol::request»,«Protocol::withStorageFor»,«Transfer::ready»] at *
  all_goals repeat' split
  all_goals try simp [«Transfer::applyIO»,«Transfer::ready»]
  all_goals try grind (splits := 40) only

theorem inputs (th : Theory a ids b t) (s : State (FieldAbstractType a ids b t))
    (hr : (relationalTransitionSystem a ids b t).reachable th s) : objectsOK s.sys ∧ sealedWork s.sys ∧ projection th s := by
  apply reachable_induction (fun th s => objectsOK s.sys ∧ sealedWork s.sys ∧ projection th s) _ _ th s hr
  · intro _ _ _ hi; cases hi
    simp [objectsOK,sealedWork,projection,initial,link,unassigned,«Runtime::quiet»,«Transfer::initialIO»,«Protocol::fresh»,«Protocol::emptyAttempt»,Quint.Map.ofList,Quint.Map.empty]
  · intro _ _ _ _ h step
    exact ⟨objectsStep h.1 step,inputStep h.2.1 h.1 step⟩

theorem storageProjection_holds : holds% storageProjection := by
  intro _ _ _ _ th s hr
  exact (inputs th s hr).2.2

theorem objectStored_holds : holds% objectStored := by
  intro _ _ _ _ th s hr h
  obtain ⟨store,io,_⟩ := inputs th s hr
  have ready := io.2.2.2.2.2.2.1 h.1
  have file : s.sys.worker.io.file = true := h.2
  simp [«Transfer::ready»,file] at ready
  have object := store.2.2.2.2.1 ready.2
  exact ⟨store.2.2.2.1.mp object,object⟩
#print axioms storageProjection_holds
#print axioms objectStored_holds
