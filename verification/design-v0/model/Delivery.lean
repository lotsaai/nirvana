import Quint
quint_module "Pipeline.qnt"
#gen_steps
set_option maxHeartbeats 4000000
variable {a b : Int} {ids : Quint.Set Int} {t : Target}

def stageOK (x : Work) (pr : Bool) :=
  (x.stage = "finish" → x.storedResult = true ∧ x.group.leader = false) ∧
  (x.stage = "work" ∧ x.group.stop = "cancel" → x.outcome = Reason.Cancelled) ∧
  ((x.stage = "stopping" ∨ x.stage = "record") →
    x.outcome = Reason.Failed ∨ x.outcome = Reason.Cancelled ∨ (x.agentEnded = true ∧ x.io.file = true ∧ x.io.ack = false)) ∧
  (x.stage = "record" → x.group.leader = false ∧ x.agentEnded = true ∧ x.io.file = true ∧ x.io.ack = false) ∧
  ((x.stage = "work" ∨ x.stage = "ready" ∨ x.stage = "check" ∨ x.stage = "fetch" ∨ x.stage = "read") → x.io.ack = false) ∧
  (x.stage = "upload" → x.group.leader = false ∧ (x.agentEnded = true ∨ x.outcome = Reason.Cancelled ∨ x.outcome = Reason.Failed)) ∧
  (x.stage = "stopping" → x.agentEnded = true ∨ x.outcome = Reason.Cancelled ∨ x.outcome = Reason.Failed) ∧
  ((x.stage = "pr" ∨ x.stage = "message" ∨ x.stage = "push" ∨ x.stage = "verify" ∨ x.stage = "write" ∨ x.stage = "publisher" ∨ x.stage = "built" ∨ x.stage = "merge") → x.agentEnded = true) ∧
  (x.group.leader = true → x.agentEnded = true ∨ x.io.ack = false) ∧
  ((x.stage = "verify" ∧ x.changed = true ∨ x.stage = "confirm") → x.pushAck = true) ∧
  (x.stage = "confirm" → x.agentEnded = true ∧ x.verified = x.data.commitId ∧ pr = true)

def orderedMsg (x : Work) (r : Request) (pr : Bool) :=
  ((((r.op = .Finish → x.storedResult = true ∧ (¬x.io.file = true ∨ x.io.ack = true)) ∧
  (r.op = .Publish → ((x.agentEnded = true ∧ x.startedAck = true) ∧ ¬x.io.ack = true) ∧ r.confirmation = «Protocol::unpublished»)) ∧
  (r.op = .Pushed → ((x.agentEnded = true ∧ ¬x.pushAck = true) ∧ x.data.commitId = r.confirmation.commitId) ∧ r.confirmation.pr = 0)) ∧
  (r.op = .Published → (x.pushAck = true ∧ x.verified = r.confirmation.commitId) ∧ pr = true)) ∧
  (r.op ≠ .Finish → r.data = «Protocol::blank»)

def queueOK (x : Work) (net : Link) (pr : Bool) :=
  ((net.wire = "response" ∨ net.wire = "request" ∨ net.wire = "r2" ∨ net.wire = "download") → net.pending = true) ∧
  (net.pending = true → net.msg.op = .Read → x.io.ack = false) ∧
  (net.pending = true → net.msg.op = .Upload → (x.stage = "upload" ∨ x.stage = "discard" ∨ x.stage = "stopping" ∨ x.stage = "cleanup" ∨ x.stage = "finish") ∧
    x.group.leader = false ∧ (x.agentEnded = true ∨ x.outcome = Reason.Cancelled ∨ x.outcome = Reason.Failed) ∧
    (x.stage = "stopping" → x.outcome = Reason.Cancelled ∨ x.outcome = Reason.Failed)) ∧
  (net.pending = true → orderedMsg x net.msg pr ∧
    (net.msg.op = .Pushed → x.changed = true ∧ (x.stage = "pr" ∨ x.stage = "cleanup" ∨ x.stage = "discard")) ∧
    (net.msg.op = .Publish → x.group.leader = false) ∧
    (net.msg.op = .Finish → x.group.leader = false) ∧
    (net.msg.op = .Published → x.agentEnded = true) ∧
    ((net.msg.op = .Publish ∨ net.msg.op = .Published ∨ net.msg.op = .Finish) →
      (x.stage = "record" ∨ x.stage = "confirm" ∨ x.stage = "finish" ∨ x.stage = "discard" ∨
        x.stage = "stopping" ∨ x.stage = "upload" ∨ x.stage = "cleanup")))

def delivery (_ : Theory a ids b t) (s : State (FieldAbstractType a ids b t)) :=
  (stageOK s.sys.worker s.sys.forge.pr ∧ queueOK s.sys.worker s.sys.net s.sys.forge.pr) ∧
  (s.verb = "send" → (connected s.prev.net = true ∧ s.sys.net.pending = true) ∧
    orderedMsg s.sys.worker s.sys.net.msg s.sys.forge.pr)

theorem deliveryInd (th : Theory a ids b t) (s : State (FieldAbstractType a ids b t))
    (hr : (relationalTransitionSystem a ids b t).reachable th s) : delivery th s := by
  apply reachable_induction delivery _ _ th s hr
  · intro _ _ _ hi; cases hi
    simp [delivery,stageOK,queueOK,initial,unassigned,link,«Runtime::quiet»]
  · intro _ src _ _ h step
    replace h := h.1
    cases step <;> simp [delivery,w,g,f,n,conn,cp,FieldRepresentation.get,getFrom] at *
    all_goals first | exact h | skip
    all_goals simp [stageOK,queueOK,orderedMsg,«Protocol::success»,online,needsStart,«Transfer::ready»,
      w,conn,FieldRepresentation.get,getFrom,«Transfer::initialIO»,«Transfer::applyIO»,link,unassigned,«Runtime::idle»,«Runtime::quiet»,
      «Runtime::spawn»,«Runtime::resume»,«Runtime::stopGroup»,«Runtime::progress»] at *
    all_goals first | (solve | grind (splits := 28) only) | skip
    all_goals try simp [nextReport,needsStart,w,conn,FieldRepresentation.get,getFrom,forWork,«Protocol::request»,
      «Transfer::ready»,acknowledge,refOf] at *
    all_goals repeat' split
    all_goals (try simp [«Transfer::applyIO»,refOf, «Protocol::request»])
    all_goals first | (solve | grind (splits := 32) only) | skip

theorem reportOrder_holds : holds% reportOrder := by
  intro _ _ _ _ th s hr sent
  obtain ⟨ready,⟨⟨⟨⟨fin,pub⟩,pushed⟩,post⟩,body⟩⟩ := (deliveryInd th s hr).2 sent
  exact ⟨⟨⟨⟨⟨ready,fin⟩,pub⟩,pushed⟩,post⟩,body⟩
#print axioms reportOrder_holds
end Pipeline
