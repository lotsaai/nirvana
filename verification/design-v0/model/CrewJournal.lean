import Quint
import CrewSteps
quint_module "Crew.qnt"
variable {l cap : Int} {sock tools : Quint.Set Int} {w : Quint.Map Int Int}
local notation "T" => Theory l sock w cap tools
local notation "S" => State (FieldAbstractType l sock w cap tools)
set_option maxHeartbeats 5000000
def identities (s : S) :=
  let a := s.«J::worker»
  (∀ i ∈ Quint.Map.keys w, i ≠ 0 ∧ i ∉ tools ∧
    ((Quint.Map.get a.db i).start > 0 → (Quint.Map.get a.processes i).start = (Quint.Map.get a.db i).start →
      (Quint.Map.get a.processes i).owner = i)) ∧
  (∀ p ∈ Quint.Set.union (Quint.Map.keys w) tools, (Quint.Map.get a.processes p).tag ≠ 0 →
    (Quint.Map.get a.processes p).owner = (Quint.Map.get a.processes p).tag)

theorem idStep {th : T} {src dst : S} (h : identities src) (step : Step th src dst) : identities dst := by
  cases step <;> first | exact h | skip
  all_goals constructor <;> intro p hp
  all_goals have base := h.1 p
  all_goals have tag := h.2 p
  all_goals have mem : p ∈ Quint.Set.union (Quint.Map.keys w) tools := by simp at hp ⊢; grind
  all_goals simp [«J::row»,«Journal::pids»,«J::executions»,«J::tools»,ids,FieldRepresentation.get,getFrom,«Journal::child»,«Journal::empty»,Quint.Map.get_mapBy _ mem] at *
  all_goals try grind

theorem journal {th : T} {s : S} (hr : (relationalTransitionSystem l sock w cap tools).reachable th s) : «J::safeJournal» th s = true := by
  have joint : identities s ∧ «J::safeJournal» th s = true := by
    apply reachable_induction (fun th s => identities s ∧ «J::safeJournal» th s = true) _ _ th s hr
    · intro _ _ _ hi; cases hi
      constructor
      · constructor
        · intro i hi
          have mem : i ∈ Quint.Set.union (Quint.Map.keys w) tools := by simp [hi]
          simp [«Journal::blank»,«Journal::pids»,«J::executions»,«J::tools»,Quint.Map.get_mapBy _ hi,Quint.Map.get_mapBy _ mem,«Journal::vacant»]
          have disjoint : tools.intersect (Quint.Map.keys w) = Quint.Set.ofList [] := by assumption
          simp [«Journal::pids»,«J::executions»,«J::tools»] at *
          constructor
          · grind only
          · intro htool
            have both : i ∈ tools.intersect (Quint.Map.keys w) := by simp [hi,htool]
            simp [disjoint] at both
        · intro p hp; simp [«Journal::blank»,«Journal::pids»,«J::executions»,«J::tools»,Quint.Map.get_mapBy _ hp,«Journal::empty»]
      · simp [«J::safeJournal»,FieldRepresentation.get,getFrom]
    · intro _ src _ _ h step
      refine ⟨idStep h.1 step,?_⟩
      have lead := h.1.1
      have tags := h.1.2
      cases step <;> simp [«J::safeJournal»,«J::row»,«J::quiet»,«J::executions»,«J::tools»,«Journal::pids»,ids,FieldRepresentation.get,getFrom] at *
      all_goals grind
  exact joint.2
end Crew
