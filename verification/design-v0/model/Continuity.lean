import Quint
quint_module "UploadWindow.qnt"
#gen_steps
set_option maxHeartbeats 1600000

-- Relate the independently accumulated history to the maximal live interval.
-- In particular, a renewal after a gap cannot repair an old PUT.
def history (x : Window) (lapsed : Bool) :=
  x.since ≤ x.now ∧
  (x.displaced = true → x.visible = x.inherited) ∧
  (pending x = true → x.began < x.due ∧ x.began ≤ x.now ∧
    (lapsed = true ↔ live x = false ∨ x.began < x.since))

def edges (p x : Window) (lapsed : Bool) :=
  ((p.phase = .Idle ∧ x.phase = .Streaming) → live p = true) ∧
  ((p.phase = .Staged ∧ x.phase = .Accepted) → ¬lapsed = true ∧ live p = true) ∧
  ((p.phase = .Staged ∧ ¬pending x = true) →
    (x.phase = .Accepted ∧ x.visible = p.body) ∨
    ((x.phase = .Refused ∧ x.visible = p.visible) ∧ lapsed = true)) ∧
  ((p.phase = .Streaming ∧ x.phase = .Staged) → x.visible = p.visible)

variable {d : Int}
def sound (_ : Theory d) (s : State (FieldAbstractType d)) :=
  d > 0 ∧ history s.io s.gap ∧ edges s.before s.io s.previousGap

theorem continuous (th : Theory d) (s : State (FieldAbstractType d))
    (hr : (relationalTransitionSystem d).reachable th s) : sound th s := by
  apply reachable_induction sound _ _ th s hr
  · intro _ _ _ h; cases h; simp [sound,history,edges,zero,pending] at *; grind
  · intro _ _ _ _ h step
    cases step <;> simp [sound,history,edges,live,pending] at *
    all_goals grind (splits := 20)

theorem admission_holds : holds% admission := by
  intro _ th s hr
  exact (continuous th s hr).2.2.1

theorem uninterrupted_holds : holds% uninterrupted := by
  intro _ th s hr
  exact (continuous th s hr).2.2.2.1

theorem stableHandoff_holds : holds% stableHandoff := by
  intro _ th s hr
  exact (continuous th s hr).2.1.2.1

theorem receiptSound_holds : holds% receiptSound := by
  intro _ th s hr
  exact (continuous th s hr).2.2.2.2.1

theorem privateStaging_holds : holds% privateStaging := by
  intro _ th s hr
  exact (continuous th s hr).2.2.2.2.2

#print axioms admission_holds
#print axioms uninterrupted_holds
#print axioms stableHandoff_holds
#print axioms receiptSound_holds
#print axioms privateStaging_holds
end UploadWindow
