import Quint
import Push
quint_module "Pipeline.qnt"
set_option maxHeartbeats 5400000
variable {a b : Int} {ids : Quint.Set Int} {t : Target}


def effect (j : Job) (r : Request) (d : Decision) :=
  (d.change = .Confirm → r.op = .Published) ∧
  (r.op = .Published → j.latest.release = .Live → (d.code = "ok" ∨ d.code = "cancelling") → d.change = .Confirm)

theorem effectIf {p : Prop} [Decidable p] {j : Job} {r : Request} {x y : Decision}
    (hx : effect j r x) (hy : effect j r y) : effect j r (if p then x else y) := by split <;> assumption

theorem confirmation (j : Job) (r : Request) (n : Int) (o : openRow j) :
    effect j r («Protocol::respond» j r n) := by
  by_cases pub : r.op = Op.Published
  · have gate : «Protocol::gate» j r = "pass" ∨
        («Protocol::gate» j r ≠ "ok" ∧ «Protocol::gate» j r ≠ "cancelling") := by
      unfold «Protocol::gate»
      repeat' split
      all_goals decide
    simp [«Protocol::respond»,pub]
    repeat' split
    all_goals simp [effect,«Protocol::decision»,pub] <;> unfold openRow at o <;> grind only
  · simp [«Protocol::respond»,pub]
    repeat' apply effectIf
    all_goals simp [effect,pub,«Protocol::decision»]

theorem writes (j : Job) (r : Request) (n due : Int) (o : openRow j) :
    let out := «Protocol::transact» j r n (j.latest.token+2) due
    let d := «Protocol::respond» («Protocol::view» j r n) r n
    openRow out ∧ j.latest.token ≤ out.latest.token ∧
    (out.latest.token = j.latest.token → out.latest.release = .Live → j.latest.release = .Live ∧
      (out.latest.published.commitId = j.latest.published.commitId ∨ (r.op = .Published ∧ out.latest.published.commitId = r.confirmation.commitId)) ∧
      (r.op = .Published → d.code = "ok" ∨ d.code = "cancelling" → out.latest.published.commitId = r.confirmation.commitId)) := by
  let v := «Protocol::view» j r n
  let u := «Protocol::touch» v r n due
  have hv : openRow v ∧ v.latest.token = j.latest.token ∧ v.latest.published = j.latest.published ∧
      (v.latest.release = .Live → j.latest.release = .Live) := by
    unfold v «Protocol::view» «Protocol::expire»
    repeat' split
    all_goals first | exact ⟨o,rfl,rfl,id⟩ | (simp [openRow,«Protocol::abortJob»,«Protocol::terminal»] at * <;> grind)
  have hu : openRow u ∧ u.latest.token = j.latest.token ∧ u.latest.published = j.latest.published ∧ u.latest.release = v.latest.release := by
    unfold u «Protocol::touch»; split <;> exact ⟨hv.1,hv.2.1,hv.2.2.1,rfl⟩
  have changes := confirmation v r n hv.1
  simp only [«Protocol::transact»]
  rw [show «Protocol::view» j r n = v from rfl, show «Protocol::touch» v r n due = u from rfl]
  generalize hd : «Protocol::respond» v r n = d at changes ⊢
  clear_value u
  clear_value v
  unfold «Protocol::commit»
  split
  · simp [openRow,effect] at *; grind only
  cases e : d.change <;> simp [e,openRow,effect,«Protocol::grant»,«Protocol::emptyAttempt»,«Protocol::abortJob»] at *
  all_goals repeat' split
  all_goals try simp [«Protocol::terminal»] at *
  all_goals grind only

def late (x : Work) := x.stage = "finish" ∨ x.stage = "discard" ∨ x.stage = "done" ∨ x.stage = "cleanup" ∨
  x.stage = "stopping" ∨ x.stage = "upload" ∨ x.stage = "confirm" ∨ x.stage = "record"

def doneOK (r : Reason) := r = Reason.Completed ∨ r = Reason.InputRequired

def shape (s : World) :=
  ((s.net.wire = "response" ∨ s.net.wire = "request" ∨ s.net.wire = "r2" ∨ s.net.wire = "download") → s.net.pending = true) ∧
  (s.net.wire = "r2" → s.net.msg.op = .Upload) ∧
  ((s.worker.stage = "verify" ∨ s.worker.stage = "pr" ∨ s.worker.stage = "message" ∨ s.worker.stage = "confirm" ∨
    s.worker.stage = "push" ∨ s.worker.stage = "record" ∨ s.worker.stage = "built" ∨ s.worker.stage = "write" ∨
    s.worker.stage = "publisher" ∨ s.worker.stage = "merge") → s.worker.agentEnded = true) ∧
  (s.worker.stage = "work" ∧ s.worker.group.stop = "cancel" → s.worker.outcome = .Cancelled) ∧
  ((s.worker.stage = "stopping" ∨ s.worker.stage = "upload" ∨ s.worker.stage = "cleanup" ∨ s.worker.stage = "finish") →
    doneOK s.worker.outcome → s.worker.agentEnded = true) ∧
  (s.worker.stage = "confirm" → s.worker.verified = s.worker.data.commitId) ∧
  (s.net.pending = true →
    (s.net.msg.op = .Published → s.worker.agentEnded = true ∧ late s.worker ∧ s.worker.verified = s.net.msg.confirmation.commitId) ∧
    (s.net.msg.op = .Publish → s.worker.agentEnded = true) ∧
    (s.net.msg.op = .Finish → doneOK s.net.msg.outcome → s.worker.agentEnded = true ∧ late s.worker))

def receipt (s : World) :=
  openRow s.cp ∧ 0 ≤ s.cp.latest.token ∧ s.worker.lease ≤ s.cp.latest.token ∧ s.net.award.token ≤ s.cp.latest.token ∧
  (s.worker.lease = s.cp.latest.token → s.cp.latest.release = Release.Live → s.worker.changed = true →
    (((s.worker.stage = "finish" ∨ s.worker.stage = "cleanup") ∧ doneOK s.worker.outcome) ∨
     (s.net.pending = true ∧ s.net.msg.op = .Finish ∧ doneOK s.net.msg.outcome) ∨
     (s.net.wire = "response" ∧ s.net.msg.op = .Published ∧ (s.net.code = "ok" ∨ s.net.code = "cancelling")) →
     s.cp.latest.published.commitId = s.worker.verified))

theorem shapeStep {th : Theory a ids b t} {src dst : State (FieldAbstractType a ids b t)}
    (h : shape src.sys) (step : Step th src dst) : shape dst.sys := by
  have allReasons : src.sys.worker.outcome = .Failed ∨ src.sys.worker.outcome = .Cancelled ∨ doneOK src.sys.worker.outcome := by
    cases hx : src.sys.worker.outcome <;> simp [doneOK]
  cases step <;> simp [w,g,f,n,conn,cp,«Protocol::withStorageFor»,FieldRepresentation.get,getFrom] at *
  all_goals first | exact h | skip
  all_goals simp [shape,late,doneOK,link,unassigned,«Runtime::spawn»,«Runtime::quiet»,«Runtime::resume»,«Runtime::stopGroup»,«Runtime::progress»] at *
  all_goals first | (solve | grind (splits := 30) only) | skip
  all_goals try simp [nextReport,needsStart,w,FieldRepresentation.get,getFrom,forWork,«Protocol::request»,acknowledge,refOf,«Protocol::success»] at *
  all_goals repeat' split
  all_goals first | (solve | grind (splits := 40) only) | skip

theorem receiptStep {th : Theory a ids b t} {src dst : State (FieldAbstractType a ids b t)}
    (h : shape src.sys) (old : receipt src.sys) (step : Step th src dst) : receipt dst.sys := by
  have tx (r : Request) := writes src.sys.cp r src.sys.now (src.sys.now+b) old.1
  cases step <;> simp [w,g,f,n,conn,cp,«Protocol::withStorageFor»,FieldRepresentation.get,getFrom] at *
  all_goals first | exact old | skip
  all_goals simp [receipt,shape,late,doneOK,noAward,link,unassigned] at h old tx ⊢
  all_goals first | (solve | grind (splits := 24) only) | skip
  all_goals try simp [acknowledge,«Protocol::request»,forWork,nextReport,needsStart,w,FieldRepresentation.get,getFrom] at *
  all_goals repeat' split
  all_goals first | (solve | grind (splits := 36) only) | skip

theorem acknowledged_holds : holds% acknowledged := by
  intro a ids b t th s hr
  have h : shape s.sys ∧ receipt s.sys := by
    apply reachable_induction (fun _ (s : State (FieldAbstractType a ids b t)) => shape s.sys ∧ receipt s.sys) _ _ th s hr
    · intro _ _ _ hi; cases hi; simp [shape,initial,unassigned,link,receipt,openRow,noAward,«Protocol::fresh»,«Protocol::emptyAttempt»]
    · intro _ _ _ _ h step; exact ⟨shapeStep h.1 step,receiptStep h.1 h.2 step⟩
  rintro ⟨⟨⟨⟨⟨token,live⟩,changed⟩,pending⟩,finish⟩,success⟩
  simp [«Protocol::success»] at success
  exact h.2.2.2.2.2 token.symm live changed (Or.inr (Or.inl ⟨pending,finish,success⟩))
#print axioms acknowledged_holds
end Pipeline
