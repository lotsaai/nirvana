import Quint
quint_module "Presence.qnt"
#gen_steps

theorem newestOnly_holds : holds% newestOnly := by
  intro a b c th s hr
  let safe := fun (_ : Theory a b c) (x : State (FieldAbstractType a b c)) =>
    (x.link.sockets = Quint.Set.ofList [] ∨ x.link.sockets = Quint.Set.ofList [x.link.newest]) ∧
    (x.delivered = true → x.handle = x.link.newest ∧ x.handle ∈ x.link.sockets)
  apply reachable_induction safe _ _ th s hr
  · intro _ _ _ hi; cases hi; simp [safe,offline]
  · intro _ _ _ _ h step
    obtain ⟨h|h,_⟩ := h
    all_goals cases step <;> simp [safe,h,Quint.Set.ofList] <;> try grind

theorem retryBound_holds : holds% retryBound := by
  intro a b c th s hr
  let safe := fun (_ : Theory a b c) (x : State (FieldAbstractType a b c)) =>
    0 < b ∧ ((0 ≤ x.link.wait ∧ x.link.wait ≤ 2*b) ∧
      (x.event = "register" ∨ x.event = "failed" → x.previous.wait = 0))
  have bound : safe th s := by
    apply reachable_induction safe _ _ th s hr
    · intro _ _ _ hi; cases hi; simp [safe,offline]; omega
    · intro _ _ _ _ h step
      cases step <;> simp [safe] at * <;> try split
      all_goals omega
  exact bound.2

#print axioms newestOnly_holds
#print axioms retryBound_holds
