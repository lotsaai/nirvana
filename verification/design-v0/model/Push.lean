import Quint
import Steps
quint_module "Pipeline.qnt"
set_option maxHeartbeats 5000000
variable {a b : Int} {ids : Quint.Set Int} {t : Target}

def openRow (j : Job) := j.latest.release = Release.Live →
  «Protocol::terminal» j.phase ≠ true ∧ j.latest.result = false

def backing (x : Work) := x.io.ack = true ∨ (x.origin ≠ 0 ∧ ¬x.io.ran = true)

def preparing (s : World) :=
  ((s.net.wire = "response" ∨ s.net.wire = "request" ∨ s.net.wire = "r2" ∨ s.net.wire = "download") → s.net.pending = true) ∧
  ((s.worker.stage = "fetch" ∨ s.worker.stage = "check" ∨ s.worker.stage = "read") → s.worker.io.ran = false) ∧
  (s.worker.stage = "read" → s.worker.origin ≠ 0) ∧
  (s.net.pending = true → s.net.msg.op = .Read → s.worker.origin ≠ 0 ∧ s.worker.io.ran = false ∧ s.worker.stage ≠ "ready") ∧
  (s.worker.stage = "work" ∧ s.worker.group.stop = "cancel" → s.worker.outcome = Reason.Cancelled) ∧
  (s.worker.stage = "stopping" → «Protocol::success» s.worker.outcome = true → s.worker.io.file = true) ∧
  (s.net.pending = true → s.net.msg.op = .Publish → s.worker.io.file = true) ∧
  (s.worker.stage = "record" → s.worker.io.file = true) ∧
  (s.worker.stage = "upload" → «Protocol::success» s.worker.outcome = true →
     s.worker.io.file = true ∧ s.worker.announced = true) ∧
  ((s.worker.stage = "write" ∨ s.worker.stage = "publisher" ∨ s.worker.stage = "merge" ∨ s.worker.stage = "built" ∨
     s.worker.stage = "push" ∨ s.worker.stage = "message" ∨ s.worker.stage = "pr") →
    s.worker.announced = true ∧ backing s.worker)

theorem prepareStep {th : Theory a ids b t} {src dst : State (FieldAbstractType a ids b t)}
    (h : preparing src.sys) (step : Step th src dst) : preparing dst.sys := by
  have kinds : src.sys.worker.outcome = .Failed ∨ src.sys.worker.outcome = .Cancelled ∨
      «Protocol::success» src.sys.worker.outcome = true := by
    cases hx : src.sys.worker.outcome <;> simp [«Protocol::success»]
  cases step <;> simp [w,g,f,n,conn,cp,FieldRepresentation.get,getFrom] at *
  all_goals first | exact h | skip
  all_goals simp [preparing,backing,«Transfer::ready»,«Transfer::applyIO»,link,unassigned,«Transfer::initialIO»,
    «Runtime::idle»,«Runtime::quiet»,«Runtime::spawn»,«Runtime::resume»,«Runtime::stopGroup»,«Runtime::progress»,«Protocol::success»] at *
  all_goals first | (solve | grind (splits := 30) only) | skip
  all_goals try simp [nextReport,needsStart,w,FieldRepresentation.get,getFrom,forWork,«Protocol::request»,acknowledge,refOf] at *
  all_goals repeat' split
  all_goals try simp [«Transfer::applyIO»,refOf]
  all_goals grind (splits := 36) only

def pushed (_ : Theory a ids b t) (s : State (FieldAbstractType a ids b t)) :=
  s.verb = "push" → ((((((s.sys.forge.writer = s.sys.worker.worker ∧ connected s.prev.net = true) ∧
   «Protocol::active» s.prev.cp.latest s.prev.now = true) ∧ s.prev.cp.latest.token = s.sys.worker.lease) ∧
    s.sys.worker.announced = true) ∧ backing s.sys.worker) ∧ s.sys.worker.checkpoint = true) ∧ «Runtime::idle» s.sys.worker.group = true

theorem pushedByWorker_holds : holds% pushedByWorker := by
  intro a ids b t th s hr
  have allSafe : preparing s.sys ∧ pushed th s := by
    apply reachable_induction (fun th (s : State (FieldAbstractType a ids b t)) => preparing s.sys ∧ pushed th s) _ _ th s hr
    · intro _ _ _ hi; cases hi; simp [preparing,initial,unassigned,link,pushed]
    · intro th src dst _ h step
      refine ⟨prepareStep h.1 step,?_⟩
      cases step <;> simp [pushed,preparing,w,conn,cp,n,g,FieldRepresentation.get,getFrom] at * <;> grind only
  exact allSafe.2
#print axioms pushedByWorker_holds
end Pipeline
