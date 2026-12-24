import Quint
import Steps
quint_module "Pipeline.qnt"
set_option maxHeartbeats 3500000
variable {a b : Int} {ids : Quint.Set Int} {t : Target}

def cargo (s : World) :=
  (∀ k ∈ s.worker.fetched, k ∈ s.forge.ancestors) ∧
  (s.worker.stage = "pr" → s.worker.changed = true → s.worker.data.commitId ∈ s.forge.ancestors)

theorem cargoStep {th : Theory a ids b t} {src dst : State (FieldAbstractType a ids b t)}
    (h : cargo src.sys) (step : Step th src dst) : cargo dst.sys := by
  cases step <;> simp [w,g,f,n,conn,cp,FieldRepresentation.get,getFrom] at *
  all_goals first | exact h | skip
  all_goals simp [cargo,unassigned] at *
  all_goals first | (solve | grind only) | skip
  all_goals try simp [acknowledge] at *
  all_goals repeat' split
  all_goals grind only

theorem branchReached_holds : holds% branchReached := by
  intro a ids b t th s hr
  have h : cargo s.sys := by
    apply reachable_induction (fun _ (s : State (FieldAbstractType a ids b t)) => cargo s.sys) _ _ th s hr
    · intro _ _ _ hi; cases hi; simp [cargo,initial,unassigned]
    · intro _ _ _ _ h step; exact cargoStep h step
  exact fun ready => h.2 ready.1 ready.2
#print axioms branchReached_holds
end Pipeline
