import Quint
import RecordPush
import Push
quint_module "Pipeline.qnt"
set_option maxHeartbeats 5000000
variable {a b : Int} {ids : Quint.Set Int} {t : Target}
def pushes (x : World) :=
  (x.worker.pushAck = true → evidence x.cp) ∧
  (x.net.wire = "grant" → x.net.code = "granted" →
    (x.worker.pushAck = true → x.net.award.pushed.commitId ≠ 0) ∧ (x.net.award.pushed.commitId ≠ 0 → evidence x.cp)) ∧
  (x.net.wire = "response" → x.net.msg.op = .Pushed → x.net.code = "ok" ∨ x.net.code = "cancelling" → evidence x.cp)

def pushedWork (w : Work) :=
  w.changed = true ∧ w.stage ≠ "work" ∧ w.stage ≠ "ready" ∧ (w.io.file = true → w.startedAck = true) ∧
  (w.agentEnded = false → w.group.leader = false ∧ w.remote ≠ 0)

def lineage (t : Target) (x : World) :=
  (x.forge.pr = true → t.existing = true ∨ x.worker.pushAck = true) ∧
  (x.worker.pushAck = true → pushedWork x.worker ∧ (x.net.pending = true → x.net.msg.op ≠ .Start) ∧
    (x.worker.stage = "fetch" ∨ x.worker.stage = "check" ∨ x.worker.stage = "read" → x.worker.remote ≠ 0) ∧
    (x.net.pending = true → x.net.msg.op = .Read → x.worker.remote ≠ 0)) ∧
  (x.net.pending = true → x.net.msg.op = .Pushed → x.worker.pushAck = false ∧ pushedWork x.worker ∧ x.worker.agentEnded = true ∧
    (x.worker.stage = "pr" ∨ x.worker.stage = "cleanup" ∨ x.worker.stage = "discard")) ∧
  ((x.worker.stage = "pr" ∨ x.worker.stage = "push" ∨ x.worker.stage = "built" ∨ x.worker.stage = "merge" ∨
    x.worker.stage = "publisher" ∨ x.worker.stage = "write" ∨ x.worker.stage = "message" ∨ x.worker.stage = "record") → x.worker.agentEnded = true) ∧
  (x.worker.stage = "work" ∧ x.worker.group.stop = "cancel" → x.worker.outcome = Reason.Cancelled) ∧
  ((x.worker.stage = "stopping" ∨ x.worker.stage = "upload") → x.worker.outcome = .Failed ∨ x.worker.outcome = .Cancelled ∨ x.worker.agentEnded = true) ∧
  (x.net.pending = true → x.net.msg.op = .Publish → x.worker.agentEnded = true) ∧
  (x.net.pending = true → x.net.msg.op = .Read → x.worker.origin ≠ 0 ∧ x.worker.group.leader = false ∧ x.worker.agentEnded = false ∧ (x.worker.stage = "read" ∨ x.worker.stage = "discard")) ∧
  (x.worker.stage = "read" → x.worker.origin ≠ 0) ∧
  ((x.worker.stage = "fetch" ∨ x.worker.stage = "check" ∨ x.worker.stage = "read" ∨ x.worker.stage = "ready") → x.worker.agentEnded = false ∧ x.worker.group.leader = false) ∧
  (x.net.wire = "request" ∨ x.net.wire = "response" ∨ x.net.wire = "download" ∨ x.net.wire = "r2" → x.net.pending = true) ∧
  (x.net.wire = "r2" → x.net.msg.op = .Upload) ∧ (x.net.wire = "download" → x.net.msg.op = .Read)

theorem pushStep {th : Theory a ids b t} {src dst : State (FieldAbstractType a ids b t)}
    (good : Safe src.sys.cp) (h : lineage t src.sys) (old : pushes src.sys) (edge : Step th src dst) :
    Safe dst.sys.cp ∧ pushes dst.sys := by
  have keep (r : Request) := preservedPush src.sys.cp r src.sys.now (src.sys.now+b)
  have grant (r : Request) := transfer src.sys.cp r src.sys.now (src.sys.now+b)
  have accepted (r : Request) (op : r.op = .Pushed) := sawPush src.sys.cp r src.sys.now (src.sys.now+b) op good
  constructor
  · have safeTx (r : Request) := (transactionSafe src.sys.cp r src.sys.now (src.sys.cp.latest.token+2) (src.sys.now+b) good).1
    cases edge <;> first | exact good | apply safeTx
  cases edge <;> simp [w,n,conn,cp,f,g,FieldRepresentation.get,getFrom] at *
  all_goals first | exact old | skip
  all_goals simp [pushes,lineage,noAward,link,unassigned,«Protocol::unpublished»] at h old ⊢
  all_goals first | (solve | grind (splits := 24) only) | skip
  all_goals try simp [acknowledge,«Protocol::request»,forWork,«Protocol::withStorageFor»] at *
  all_goals repeat' split
  all_goals try grind (splits := 28) only

theorem lineageStep {th : Theory a ids b t} {src dst : State (FieldAbstractType a ids b t)}
    (prep : preparing src.sys) (h : lineage t src.sys) (old : pushes src.sys) (edge : Step th src dst) : lineage t dst.sys := by
  cases edge <;> simp [w,n,conn,cp,f,g,unavailable,FieldRepresentation.get,getFrom] at *
  all_goals first | exact h | skip
  all_goals simp [«Protocol::success»,preparing,lineage,pushes,pushedWork,unassigned,link,«Runtime::spawn»,«Runtime::resume»,«Runtime::quiet»,
    «Runtime::stopGroup»,«Runtime::progress»,«Transfer::initialIO»,«Transfer::applyIO»] at *
  all_goals first | (solve | grind (splits := 32) only) | skip
  all_goals try simp [acknowledge,nextReport,needsStart,w,conn,FieldRepresentation.get,getFrom,forWork,«Protocol::request»] at *
  all_goals repeat' split
  all_goals try simp [«Transfer::applyIO»]
  all_goals try grind (splits := 34) only

theorem noChangePR_holds : holds% noChangePR := by
  intro a ids b t th s hr
  have h : (Safe s.sys.cp ∧ pushes s.sys) ∧ preparing s.sys ∧ lineage t s.sys := by
    apply reachable_induction (fun _ (s : State (FieldAbstractType a ids b t)) =>
      (Safe s.sys.cp ∧ pushes s.sys) ∧ preparing s.sys ∧ lineage t s.sys) _ _ th s hr
    · intro _ _ _ hi; cases hi; simp [Safe,pushes,preparing,lineage,initial,unassigned,link,«Protocol::fresh»,«Protocol::emptyAttempt»]
    · intro _ _ _ _ h step
      exact ⟨pushStep h.1.1 h.2.2 h.1.2 step,prepareStep h.2.1 step,lineageStep h.2.1 h.2.2 h.1.2 step⟩
  intro pre created
  have ack := h.2.2.1 created
  simp [w,FieldRepresentation.get,getFrom] at pre
  have used := h.2.2.2.1 (ack.resolve_left (by grind only))
  unfold pushedWork at used
  grind only
#print axioms noChangePR_holds
