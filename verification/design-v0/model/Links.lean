import Quint
quint_module "Connection.qnt"
#gen_steps

set_option maxHeartbeats 1600000
theorem emptyOfSize (x : Quint.Set Int) (h : Quint.Set.size x = 0) : x = Quint.Set.ofList [] := by
  have hempty := Std.ExtTreeSet.eq_empty_iff_size_eq_zero (t := x)
  simp [Quint.Set.size] at h
  exact hempty.mpr h

theorem confirmed (c : Client) (h : up c = true) :
    (c.due = Quint.Set.ofList [] ∧ c.socket = true) ∧ c.responsive = true := by
  simp [up] at h
  exact ⟨⟨emptyOfSize _ h.2,h.1.1⟩,h.1.2⟩

variable {ids : Quint.Set Int} {p d r : Int}
def safe (_ : Theory ids p d r) (s : State (FieldAbstractType ids p d r)) :=
  s.client.clock.lastTry ≤ s.client.clock.time ∧
  s.client.issued-s.client.resolved = (if s.client.busy then 1 else 0) ∧
  (s.event = "claim" ∨ s.event = "replay" →
    (s.old.due = Quint.Set.ofList [] ∧ s.old.socket = true) ∧ s.old.responsive = true) ∧
  (s.event = "claim" →
    (s.old.replay = Quint.Set.ofList [] ∧ ¬s.old.busy = true) ∧ s.old.free = true) ∧
  (s.event = "open" → (s.client.due = s.old.held ∧ s.client.replay = s.old.pending) ∧
    s.client.pending = s.old.pending)

theorem links (th : Theory ids p d r) (s : State (FieldAbstractType ids p d r))
    (hr : (relationalTransitionSystem ids p d r).reachable th s) : safe th s := by
  apply reachable_induction safe _ _ th s hr
  · intro _ _ _ hi
    cases hi
    simp [safe, asleep, «Timer::zero»]
  · intro _ src _ _ h step
    obtain ⟨ht, hc, _⟩ := h
    cases step
    case act =>
      by_cases hw : willing src.client = true
      · have hl := hw
        simp [willing] at hl
        obtain ⟨⟨⟨hu,he⟩,hf⟩,hb⟩ := hl
        have ok := confirmed _ hu
        have hem := emptyOfSize _ he
        simp [safe, «Timer::pulse», hw, hb, hf, hem] at hc ⊢
        split <;> simp [ok] <;> grind
      · have hw' := Bool.eq_false_iff.mpr hw
        have ne : src.client.clock.lastTry ≠ src.client.clock.time+1 := by omega
        simp [safe, «Timer::pulse», hw', ne, hc]
        omega
    case reportAck_act =>
      have ok := confirmed src.client (by assumption)
      simp [safe, ht, hc, ok]
    all_goals
      simp [safe, ht] at *
      try grind

theorem outstanding_holds : holds% outstanding := by
  intro _ _ _ _ th s hr
  exact (links th s hr).2.1
theorem confirmationFirst_holds : holds% confirmationFirst := by
  intro _ _ _ _ th s hr
  exact (links th s hr).2.2.1
theorem replayFirst_holds : holds% replayFirst := by
  intro _ _ _ _ th s hr
  exact (links th s hr).2.2.2.1
theorem heldBack_holds : holds% heldBack := by
  intro _ _ _ _ th s hr
  exact (links th s hr).2.2.2.2
def followUp (_ : Theory ids p d r) (s : State (FieldAbstractType ids p d r)) :=
  (s.event = "answer" ∧ (s.old.follow = true ∨ s.old.scheduled = true)) →
    s.client.scheduled = true ∧ ¬s.client.follow = true

theorem coalesced_holds : holds% coalesced := by
  intro _ _ _ _ th s hr
  apply reachable_induction followUp _ _ th s hr
  · intro _ _ _ hi
    cases hi
    simp [followUp]
  · intro _ _ _ _ _ step
    cases step <;> simp [followUp] <;> grind

#print axioms emptyOfSize
#print axioms confirmed
#print axioms links
end Connection
