import Quint
import Steps
quint_module "Pipeline.qnt"
set_option maxHeartbeats 5500000
variable {a b : Int} {ids : Quint.Set Int} {t : Target}

def success (o : Reason) := o = .Completed ∨ o = .InputRequired

def draftOK (p : Target) (f : Forge) (why : Reason) :=
  f.pr = true → (p.existing = false ∨ p.questionDraft = true) → (f.draft = true ↔ why = .InputRequired)

def posted (p : Target) (f : Forge) (why : Reason) (changed : Bool) (verified commit : Int) :=
  draftOK p f why ∧ (changed = true → f.pr = true ∧ commit ∈ f.ancestors ∧ verified = commit ∧ verified ≠ 0)

def finishedWork (x : Work) := x.stage = "cleanup" ∨ x.stage = "finish" ∨ x.stage = "done"

def passiveStage (x : Work) := x.stage = "confirm" ∨ x.stage = "discard" ∨ finishedWork x

def lateStage (x : Work) := passiveStage x ∨ x.stage = "stopping" ∨ x.stage = "upload" ∨ x.stage = "record"

def prepared (p : Target) (f : Forge) (x : Work) :=
  (x.stage = "finish" → x.group.leader = false) ∧
  (x.stage = "work" ∧ x.group.stop = "cancel" → x.outcome = .Cancelled) ∧
  (x.stage = "verify" → draftOK p f x.outcome) ∧
  ((x.stage = "confirm" ∨ finishedWork x) → success x.outcome → x.agentEnded = true ∧
     posted p f x.outcome x.changed x.verified x.data.commitId) ∧
  ((x.stage = "write" ∨ x.stage = "publisher" ∨ x.stage = "merge" ∨ x.stage = "push" ∨ x.stage = "record" ∨
    x.stage = "pr" ∨ x.stage = "verify" ∨ x.stage = "message" ∨ x.stage = "confirm" ∨ x.stage = "built") → x.agentEnded = true) ∧
  ((x.stage = "upload" ∨ x.stage = "stopping") → success x.outcome → x.agentEnded = true) ∧
  ((x.stage = "push" ∨ x.stage = "pr" ∨ x.stage = "verify" ∨ x.stage = "built") →
     x.changed = true → x.data.commitId ≠ 0) ∧
  (x.stage = "read" → x.origin ≠ 0)

def validJournal (p : Target) (x : Work) (c : Link) (f : Forge) :=
  ((c.wire = "response" ∨ c.wire = "request" ∨ c.wire = "r2" ∨ c.wire = "download") → c.pending = true) ∧
  (c.pending = true →
    (c.msg.op = .Read → x.origin ≠ 0) ∧
    (c.msg.op = .Publish → x.agentEnded = true ∧ lateStage x) ∧
    (c.msg.op = .Published → x.agentEnded = true ∧ lateStage x ∧
      (success x.outcome → posted p f x.outcome x.changed x.verified x.data.commitId)) ∧
    (c.msg.op = .Finish → (x.group.leader = false ∧ lateStage x ∧
      (success x.outcome → posted p f x.outcome x.changed x.verified x.data.commitId ∧ x.agentEnded = true)) ∧
      (success c.msg.outcome → x.agentEnded = true ∧ lateStage x ∧ posted p f c.msg.outcome x.changed x.verified c.msg.data.commitId)))

def layout (p : Target) (f : Forge) := (f.pr = true → f.base = destination p) ∧
  ((f.pr = true ∧ p.existing = true) ∧ p.questionDraft ≠ true → f.draft = p.originalDraft) ∧
  (p.existing = true → f.pr = true)

def summaryOK (p : Target) (x : World) :=
  layout p x.forge ∧ prepared p x.forge x.worker ∧ validJournal p x.worker x.net x.forge

theorem summaryStep {th : Theory a ids b t} {src dst : State (FieldAbstractType a ids b t)}
    (h : summaryOK t src.sys) (step : Step th src dst) : summaryOK t dst.sys := by
  have alternatives : src.sys.worker.outcome = .Failed ∨ src.sys.worker.outcome = .Cancelled ∨ success src.sys.worker.outcome := by
    cases hx : src.sys.worker.outcome <;> simp [success]
  cases step <;> simp [w,g,f,n,conn,cp,FieldRepresentation.get,getFrom] at *
  all_goals first | exact h | skip
  all_goals simp [summaryOK,layout,prepared,validJournal,«Protocol::success»,passiveStage,lateStage,finishedWork,posted,draftOK,success,link,unassigned,
    «Runtime::idle»,«Runtime::spawn»,«Runtime::quiet»,«Runtime::resume»,«Runtime::stopGroup»,«Runtime::progress»] at *
  all_goals first | (solve | grind (splits := 36) only) | skip
  all_goals try simp [nextReport,needsStart,w,FieldRepresentation.get,getFrom,forWork,«Protocol::request»,acknowledge,«Protocol::success»] at *
  all_goals repeat' split
  all_goals (try simp [«Transfer::applyIO»,«Protocol::success»])
  all_goals first | (solve | grind (splits := 40) only) | skip
  all_goals try simp_all only [Bool.false_eq_true,not_false_eq_true,true_implies,and_true,true_and]
  all_goals try grind (splits := 45) only

def finalReport (_ : Theory a ids b t) (s : State (FieldAbstractType a ids b t)) :=
  (s.sys.net.pending = true ∧ s.sys.net.msg.op = .Finish) ∧ success s.sys.net.msg.outcome →
    (s.sys.worker.changed = true →
      ((s.sys.forge.pr = true ∧ s.sys.net.msg.data.commitId ∈ s.sys.forge.ancestors) ∧
        s.sys.worker.verified = s.sys.net.msg.data.commitId) ∧ s.sys.worker.verified ≠ 0) ∧
      (s.sys.forge.pr = true → s.sys.forge.base = destination t)

theorem verifiedEnvelope_holds : holds% verifiedEnvelope := by
  intro a ids b t th s hr
  have valid : summaryOK t s.sys := by
    apply reachable_induction (fun _ (x : State (FieldAbstractType a ids b t)) => summaryOK t x.sys) _ _ th s hr
    · intro _ _ _ hi; cases hi; simp [summaryOK,layout,prepared,validJournal,initial,unassigned,link,finishedWork] <;> grind
    · intro _ _ _ _ h step; exact summaryStep h step
  suffices finalReport th s from this
  rintro ⟨⟨pending,finish⟩,ok⟩
  have proof := ((valid.2.2.2 pending).2.2.2 finish).2 ok
  exact ⟨fun changed => by have h := proof.2.2.2 changed; exact ⟨⟨⟨h.1,h.2.1⟩,h.2.2.1⟩,h.2.2.2⟩,valid.1.1⟩
#print axioms verifiedEnvelope_holds
end Pipeline
