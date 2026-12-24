import Quint
import Push
import Authority
quint_module "Pipeline.qnt"
set_option maxHeartbeats 5500000
variable {a b : Int} {ids : Quint.Set Int} {t : Target}

def linked (s : World) :=
  (s.net.wire = "r2" → s.net.msg.op = .Upload) ∧
  (s.net.wire = "download" → s.net.msg.op = .Read ∧ s.net.code = "ok") ∧
  (s.worker.announced = true → (s.worker.io.file = false ∨ s.worker.startedAck = true) ∧
    s.worker.stage ≠ "work" ∧ s.worker.stage ≠ "ready" ∧ s.worker.stage ≠ "fetch" ∧ s.worker.stage ≠ "check" ∧
    (s.net.pending = true → s.net.msg.op ≠ .Start)) ∧
  (s.net.pending = true → issued s.net.msg → (s.worker.io.file = false ∨ s.worker.startedAck = true) ∧
    s.worker.stage ≠ "work" ∧ s.worker.stage ≠ "ready" ∧ s.worker.stage ≠ "fetch" ∧ s.worker.stage ≠ "check") ∧
  ((s.worker.stage = "fetch" ∨ s.worker.stage = "check" ∨ s.worker.stage = "read" ∨ s.worker.stage = "ready") →
     s.worker.io.file = false ∧ s.worker.group.leader = false ∧ s.worker.announced = false) ∧
  (s.net.pending = true → s.net.msg.op = .Read → s.worker.io.file = false ∧ s.worker.group.leader = false ∧
    s.worker.announced = false ∧ s.worker.stage ≠ "message" ∧ s.worker.stage ≠ "publisher" ∧
    s.worker.stage ≠ "write" ∧ s.worker.stage ≠ "merge") ∧
  (s.worker.origin ≠ 0 → s.worker.io.file = false ∧ s.worker.stage ≠ "work" ∧ s.worker.stage ≠ "ready" ∧
    (s.net.pending = true → s.net.msg.op ≠ .Start)) ∧
  (s.worker.announced = true → s.worker.agentEnded = true) ∧
  (s.net.pending = true → s.net.msg.op = .Publish → s.worker.agentEnded = true) ∧
  (s.worker.stage = "record" → s.worker.agentEnded = true) ∧
  (s.worker.stage = "work" ∧ s.worker.group.stop = "cancel" → s.worker.outcome = .Cancelled) ∧
  (s.worker.stage = "stopping" → «Protocol::success» s.worker.outcome = true → s.worker.agentEnded = true)

def bound (s : World) :=
  liveRow s.cp ∧ 0 ≤ s.cp.latest.token ∧ s.worker.lease ≤ s.cp.latest.token ∧ s.net.award.token ≤ s.cp.latest.token ∧
  (s.net.wire = "grant" → s.net.award.token = s.cp.latest.token → s.cp.latest.release = .Live →
    s.net.award.recovery.origin ≠ 0 → s.cp.phase = .Publishing) ∧
  (s.worker.lease = s.cp.latest.token → s.cp.latest.release = .Live →
    (s.worker.announced = true ∨ s.worker.origin ≠ 0 ∨ ((s.net.wire = "response" ∨ s.net.wire = "download") ∧ issued s.net.msg ∧
       (s.net.code = "ok" ∨ s.net.code = "cancelling"))) → s.cp.phase = .Publishing)

theorem linkStep {th : Theory a ids b t} {src dst : State (FieldAbstractType a ids b t)}
    (h : preparing src.sys) (x : linked src.sys) (step : Step th src dst) : linked dst.sys := by
  cases step <;> simp [w,g,f,n,conn,cp,FieldRepresentation.get,getFrom] at *
  all_goals first | exact x | skip
  all_goals simp [linked,issued,unassigned,link,preparing,«Transfer::applyIO»,«Transfer::initialIO»,
    needsStart,w,«Runtime::quiet»,«Runtime::spawn»,«Runtime::resume»,«Runtime::stopGroup»,«Runtime::progress»,«Protocol::success»,FieldRepresentation.get,getFrom] at *
  all_goals first | (solve | grind (splits := 30) only) | skip
  all_goals try simp [nextReport,needsStart,w,FieldRepresentation.get,getFrom,forWork,«Protocol::request»,acknowledge] at *
  all_goals repeat' split
  all_goals try simp [«Transfer::applyIO»]
  all_goals grind (splits := 36) only

theorem transfers {th : Theory a ids b t} {src dst : State (FieldAbstractType a ids b t)}
    (h : preparing src.sys) (x : linked src.sys) (old : bound src.sys) (step : Step th src dst) : bound dst.sys := by
  have flow (r : Request) := phaseEffect src.sys.cp r src.sys.now (src.sys.now+b) old.1
  cases step <;> simp [w,g,f,n,conn,cp,FieldRepresentation.get,getFrom] at *
  all_goals first | exact old | skip
  all_goals simp [bound,linked,unassigned,link,noAward,preparing,issued,«Protocol::emptyAttempt»] at h x old flow ⊢
  all_goals first | (solve | grind (splits := 28) only) | skip
  all_goals try simp [forWork,«Protocol::request»,«Protocol::withStorageFor»,acknowledge] at *
  all_goals repeat' split
  all_goals grind (splits := 34) only

theorem boundPublication_holds : holds% boundPublication := by
  intro a ids b t th s hr
  have h : preparing s.sys ∧ linked s.sys ∧ bound s.sys := by
    apply reachable_induction (fun _ (s : State (FieldAbstractType a ids b t)) => preparing s.sys ∧ linked s.sys ∧ bound s.sys) _ _ th s hr
    · intro _ _ _ hi; cases hi; simp [preparing,initial,unassigned,link,bound,linked,liveRow,openRow,noAward,
        «Protocol::fresh»,«Protocol::emptyAttempt»]
    · intro _ _ _ _ h step
      exact ⟨prepareStep h.1 step,linkStep h.1 h.2.1 step,transfers h.1 h.2.1 h.2.2 step⟩
  rintro ⟨⟨⟨stage,_⟩,token⟩,live⟩
  have announced : s.sys.worker.announced = true := by
    have p := h.1
    change s.sys.worker.stage = "pr" at stage
    simp [preparing,stage] at p
    grind only
  exact ⟨h.2.2.2.2.2.2.2 token.symm live (Or.inl announced),announced⟩
#print axioms boundPublication_holds
end Pipeline
