import Quint
quint_module "Supervisor.qnt"
#gen_steps
set_option maxHeartbeats 3000000

def durable (x : Run) :=
  (x.children = if x.occupant = 1 then 1 else 0) ∧
  (x.occupant = 1 → x.reserved = true) ∧
  (x.recorded = 0 ∨ x.recorded = 1) ∧ (x.linked = 0 ∨ x.linked = 1) ∧
  (x.cancelled = true → x.stop = .Cancel ∨ x.stop = .Stale) ∧
  (x.stop = .Cancel → x.cancelled = true) ∧
  (x.saved = true → x.asked = true) ∧
  (x.removing = true ∨ x.workspace = false →
    x.cancelled = true ∧ x.reserved = false ∧ x.asked = false) ∧
  (x.removing = true → x.workspace = true) ∧ (x.reported = true → x.workspace = false)

def safe (_ : Theory) (s : State FieldAbstractType) :=
  durable s.r ∧
  (s.event = "spawn" → ((s.prev.daemon = true ∧ s.prev.confirmed = true) ∧ ¬s.prev.cancelled = true) ∧ s.prev.stop ≠ .Stale) ∧
  (s.event = "signal" → (s.prev.occupant = 1 ∧ s.prev.recorded = s.prev.occupant) ∧ s.prev.children = 1) ∧
  (s.prev.asked = true → ((s.r.asked = true ∧ s.event ≠ "spawn") ∧ ¬s.r.reported = true) ∧ s.r.workspace = true) ∧
  (s.event = "failed" → s.r.workspace = true ∧ ¬s.r.reported = true)

theorem reachable (th : Theory) (s : State FieldAbstractType)
    (hr : relationalTransitionSystem.reachable th s) : safe th s := by
  apply reachable_induction safe _ _ th s hr
  · intro _ _ _ hi; cases hi; simp [safe,durable,fresh]
  · intro _ _ _ _ h step
    cases step <;> simp [safe,durable] at * <;> grind (splits := 16) only

theorem oneChild_holds : holds% oneChild := by
  intro th s hr
  have h := (reachable th s hr).1.1
  change s.r.children ≥ 0 ∧ s.r.children ≤ 1
  split at h <;> omega

theorem launchAuthority_holds : holds% launchAuthority := by
  intro th s hr
  exact (reachable th s hr).2.1

theorem signalIdentity_holds : holds% signalIdentity := by
  intro th s hr
  exact (reachable th s hr).2.2.1

theorem cancellation_holds : holds% cancellation := by
  intro th s hr
  exact (reachable th s hr).1.2.2.2.2.1

theorem questionRecovery_holds : holds% questionRecovery := by
  intro th s hr
  have h := reachable th s hr
  exact ⟨h.2.2.2.1, h.1.2.2.2.2.2.2.1⟩

theorem cleanupOrder_holds : holds% cleanupOrder := by
  intro th s hr
  have h := reachable th s hr
  refine ⟨?_, h.2.2.2.2⟩
  change s.r.reported = true → (¬s.r.workspace = true ∧ s.r.cancelled = true) ∧ s.r.children = 0
  have d := h.1; unfold durable at d; grind only

#print axioms oneChild_holds
#print axioms launchAuthority_holds
#print axioms signalIdentity_holds
#print axioms cancellation_holds
#print axioms questionRecovery_holds
#print axioms cleanupOrder_holds
end Supervisor
