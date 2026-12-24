import Quint
import Origin
import Settled
quint_module "Pipeline.qnt"
set_option maxHeartbeats 4200000
variable {a b : Int} {ids : Quint.Set Int} {t : Target}

-- A job can open a PR only for changes already on the branch, even after takeover.
def creation (_ : Theory a ids b t) (s : State (FieldAbstractType a ids b t)) :=
  (¬s.prev.forge.pr = true ∧ s.sys.forge.pr = true →
    (s.verb = "pr" ∧ s.prev.worker.changed = true) ∧ s.prev.worker.data.commitId ∈ s.prev.forge.ancestors)

theorem opensForChanges_holds : holds% opensForChanges := by
  intro a ids b t th s hr
  have h : cargo s.sys ∧ creation th s := by
    apply reachable_induction (fun th (s : State (FieldAbstractType a ids b t)) => cargo s.sys ∧ creation th s) _ _ th s hr
    · intro _ _ _ hi; cases hi; simp [cargo,initial,unassigned,creation]
    · intro _ _ _ _ h step
      refine ⟨cargoStep h.1 step,?_⟩
      cases step <;> simp [creation,cargo,w,f,FieldRepresentation.get,getFrom] at * <;> grind only
  exact h.2

theorem beforePush (j : Job) (r : Request) (n d : Int) (no : j.latest.pushed.commitId = 0) (op : r.op ≠ .Pushed) :
    («Protocol::transact» j r n (j.latest.token+2) d).latest.pushed.commitId = 0 := by
  let v := «Protocol::view» j r n
  let u := «Protocol::touch» v r n d
  have hv : v.latest.pushed.commitId = 0 := by
    unfold v «Protocol::view» «Protocol::expire»; repeat' split
    all_goals exact no
  have hu : u.latest.pushed.commitId = 0 := by unfold u «Protocol::touch»; split <;> exact hv
  have noPush : («Protocol::respond» v r n).change ≠ .PushRecord := by
    simp [«Protocol::respond»,op,«Protocol::decision»]; grind (splits := 42) only
  change («Protocol::commit» u r («Protocol::respond» v r n).change (j.latest.token+2) d).latest.pushed.commitId = 0
  generalize («Protocol::respond» v r n).change = c at noPush ⊢
  unfold «Protocol::commit»
  split
  · exact hu
  cases c <;> simp [«Protocol::grant»,«Protocol::abortJob»,hu] at noPush ⊢
  split <;> simp [hu,«Protocol::unpublished»]

def changed (t : Target) (s : World) :=
  (s.forge.pr = true → t.existing = true ∨ s.forge.pushed ≠ 0) ∧
  (s.forge.flight = true → s.forge.pendingCommit ≠ 0) ∧
  (s.worker.stage = "pr" → s.worker.changed = true → s.forge.pushed ≠ 0) ∧
  (s.worker.stage = "push" → s.worker.data.commitId ≠ 0) ∧
  (s.worker.stage = "built" → s.worker.changed = true → s.worker.data.commitId ≠ 0) ∧
  (s.worker.remote ≠ 0 → s.forge.pushed ≠ 0) ∧
  (s.forge.pushed = 0 → s.cp.latest.pushed.commitId = 0 ∧ s.net.award.pushed.commitId = 0 ∧
    (s.net.pending = true → s.net.msg.op ≠ .Pushed)) ∧
  ((s.net.wire = "request" ∨ s.net.wire = "response" ∨ s.net.wire = "r2" ∨ s.net.wire = "download") → s.net.pending = true)

theorem publishResult_holds : holds% publishResult := by
  intro a ids b t th s hr
  have history : changed t s.sys := by
    apply reachable_induction (fun _ (x : State (FieldAbstractType a ids b t)) => changed t x.sys) _ _ th s hr
    · intro _ _ _ hi; cases hi; simp [changed,initial,unassigned,link,noAward,«Protocol::fresh»,«Protocol::emptyAttempt»,«Protocol::unpublished»]
    · intro _ src _ _ h step
      have noPush (r : Request) := beforePush src.sys.cp r src.sys.now (src.sys.now+b)
      cases step <;> simp [w,g,f,n,conn,cp,FieldRepresentation.get,getFrom] at *
      all_goals first | exact h | skip
      all_goals simp [changed,unassigned,link,noAward,«Protocol::unpublished»,«Protocol::withStorageFor»,«Protocol::request»] at *
      all_goals first | (solve | grind (splits := 30) only) | skip
      all_goals try simp [acknowledge,nextReport,forWork,needsStart,w,FieldRepresentation.get,getFrom,«Protocol::request»] at *
      all_goals repeat' split
      all_goals try grind (splits := 36) only
  intro accepted
  have last := storedPublication_holds a ids b t th s hr accepted.2
  have created := history.1
  simp [cp,w,f,FieldRepresentation.get,getFrom] at last accepted ⊢
  grind only
#print axioms opensForChanges_holds
#print axioms publishResult_holds
end Pipeline
