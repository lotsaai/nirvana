import Quint
import JoinedSteps
quint_module "Joined.qnt"
set_option maxHeartbeats 6000000
variable {d p l w tip r a period : Int} {q : Publication} {opened : Bool}
local notation "S" => State (FieldAbstractType d p l w tip r opened a period q)
local notation "T" => Theory d p l w tip r opened a period q

def messageOK (x : Work) (f : Forge) (r : Request) :=
  (r.op = .Finish → x.group.leader = false ∧ x.storedResult = true ∧ x.io.ack = true) ∧
  (r.op = .Publish → x.group.leader = false ∧ x.agentEnded = true ∧ x.io.ack = false ∧ r.confirmation = «Protocol::unpublished») ∧
  (r.op = .Pushed → x.agentEnded = true ∧ x.pushAck = false ∧ x.data.commitId = r.confirmation.commitId ∧ r.confirmation.pr = 0) ∧
  (r.op = .Published → x.pushAck = true ∧ x.agentEnded = true ∧ x.verified = r.confirmation.commitId ∧ f.pr = true) ∧
  (r.op ≠ .Finish → r.data = «Protocol::blank») ∧ r.op ≠ .Read

def runningOK (s : World) :=
  let x := s.worker
  x.stage ≠ "read" ∧ x.io.file = true ∧ x.startedAck = true ∧ x.workspaceBase = x.tip ∧ x.tip ∈ x.fetched ∧
  x.group.resumes ≤ 5 ∧ (x.group.groupSignal = true → x.group.sameIdentity = true ∧ x.group.leader = false) ∧
  (x.io.ack = true → x.io.object = true ∧ x.id ∈ Quint.Map.keys s.r2) ∧
  (x.io.accepted = true → x.io.ack = true) ∧
  (x.stage = "finish" → x.group.leader = false ∧ x.storedResult = true) ∧
  (x.stage = "record" → x.group.leader = false ∧ x.agentEnded = true ∧ x.io.ack = false) ∧
  ((x.stage = "verify" ∧ x.changed = true ∨ x.stage = "confirm") → x.pushAck = true) ∧
  (x.stage = "confirm" → x.verified = x.data.commitId ∧ s.forge.pr = true) ∧
  (x.stage = "work" → x.io.ack = false ∧ x.agentEnded = false) ∧
  (x.stage = "work" ∧ x.group.stop = "cancel" → x.outcome = .Cancelled) ∧
  (x.stage = "stopping" → x.outcome = .Failed ∨ x.outcome = .Cancelled ∨ (x.agentEnded = true ∧ x.io.ack = false)) ∧
  (x.group.leader = true → x.agentEnded = true ∨ x.stage = "discard" ∨ (x.stage = "work" ∧ x.io.ack = false)) ∧
  ((x.stage = "write" ∨ x.stage = "publisher" ∨ x.stage = "push" ∨ x.stage = "built" ∨ x.stage = "merge" ∨ x.stage = "pr" ∨ x.stage = "verify" ∨ x.stage = "confirm") → x.agentEnded = true) ∧
  (x.stage = "upload" → x.group.leader = false ∧ (x.agentEnded = true ∨ x.outcome = .Failed ∨ x.outcome = .Cancelled)) ∧
  (s.net.wire = "request" ∨ s.net.wire = "response" ∨ s.net.wire = "r2" → s.net.pending = true) ∧
  (s.net.wire = "response" → s.net.msg.op = .Upload → s.net.code = "ok" ∨ s.net.code = "cancelling" →
    x.io.object = true ∧ x.id ∈ Quint.Map.keys s.r2) ∧
  (s.net.pending = true → messageOK x s.forge s.net.msg ∧
    (s.net.msg.op = .Upload → (x.stage = "upload" ∨ x.stage = "discard" ∨ (x.stage = "stopping" ∧ (x.outcome = .Failed ∨ x.outcome = .Cancelled))) ∧ x.group.leader = false) ∧
    (s.net.msg.op = .Finish → x.stage = "finish" ∨ x.stage = "discard") ∧
    (s.net.msg.op = .Publish → x.stage = "record" ∨ x.stage = "discard") ∧
    (s.net.msg.op = .Pushed → x.changed = true ∧ (x.stage = "pr" ∨ x.stage = "discard")) ∧
    (s.net.msg.op = .Published → x.stage = "confirm" ∨ x.stage = "discard"))

def journal (s : S) :=
  (s.attached = false → s.«P::sys».net = «Pipeline::link») ∧
  (s.attached = true → runningOK s.«P::sys»)

theorem recorded {th : T} {src dst : S} (h : journal src) (step : Step th src dst) : journal dst := by
  have finish (j : Job) (r : Request) (n : Int) (eff : («Protocol::respond» j r n).change = .Settle) : r.op = .Finish := by
    by_cases op : r.op = Op.Finish
    · exact op
    simp [«Protocol::respond»,op,«Protocol::decision»] at eff
    grind (splits := 38) only
  have noCancel (j : Job) (r : Request) (n : Int) (op : r.op = .Upload) : («Protocol::respond» j r n).code ≠ "cancelling" := by
    simp [«Protocol::respond»,op,«Protocol::decision»]
    unfold «Protocol::gate»; repeat' split
    all_goals simp_all [«Protocol::admin»]
  cases step <;> first | exact h | skip
  all_goals simp [journal,«P::w»,«P::g»,«P::f»,«P::conn»,«P::cp»,«P::n»,FieldRepresentation.get,getFrom] at *
  all_goals simp [runningOK,messageOK,«Pipeline::unassigned»,«Pipeline::link»,«Runtime::quiet»,«Pipeline::spawn»,
    «Runtime::stopGroup»,«Runtime::resume»,«Runtime::idle»,«Pipeline::applyIO»,«Transfer::initialIO»,«Protocol::success»,«Protocol::withStorageFor»] at *
  all_goals first | (solve | grind (splits := 32) only) | skip
  all_goals try simp [«Pipeline::acknowledge»,«Pipeline::forWork»,«Protocol::request»,«P::nextReport»,«P::needsStart»,
    «P::w»,«P::conn»,«Transfer::ready»,FieldRepresentation.get,getFrom] at *
  all_goals first | (solve | grind (splits := 35) only) | skip
  all_goals repeat' split
  all_goals try simp [«Pipeline::applyIO»,«Pipeline::refOf»]
  all_goals try simp [decide_eq_true_eq] at *
  all_goals try grind (splits := 44) only
end Joined
