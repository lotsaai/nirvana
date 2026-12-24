import Quint
quint_module "Poll.qnt" (temporalProps := [periodic])
#gen_steps

variable {p w : Int}
def correct (_ : Theory p w) (s : State (FieldAbstractType p w)) :=
  p > 0 ∧ (s.timer.time - s.timer.lastTry < p ∨ s.timer.time - s.timer.blocked < p) ∧
  (s.timer.lastTry ≤ s.timer.time ∧ s.timer.blocked ≤ s.timer.time)

theorem schedule (th : Theory p w) (s : State (FieldAbstractType p w))
    (hr : (relationalTransitionSystem p w).reachable th s) : correct th s := by
  apply reachable_induction correct _ _ th s hr
  · intro _ _ _ hi
    cases hi
    simp [correct, «Timer::zero»]
    omega
  · intro _ _ _ _ h step
    cases step with
    | stutter => exact h
    | tick =>
      simp [correct, «Timer::pulse»] at h ⊢
      repeat' split
      all_goals (dsimp; omega)

theorem deadline_holds : holds% deadline := by
  intro _ _ th s hr
  exact (schedule th s hr).2.1

theorem observed_holds : holds% observed := by
  intro _ _ th s hr
  exact (schedule th s hr).2.2

theorem periodic_holds : holds_temporal% periodic := by
  intro p w th ha e hi hn
  change (∃ i, (e (0+i)).timer.time ≥ w+p ∧ (e (0+i)).timer.blocked ≤ w) →
          ∃ i, (e (0+i)).timer.lastTry > w
  rintro ⟨i,ht,hb⟩
  have hr := Quint.Obligation.reachable_of_behavior
    (sys := relationalTransitionSystem p w) (th := th) (e := e) ha hi hn (0+i)
  have bound := (schedule _ _ hr).2.1
  exact ⟨i, by omega⟩

#print axioms schedule
#print axioms deadline_holds
#print axioms observed_holds
#print axioms periodic_holds
end Poll
