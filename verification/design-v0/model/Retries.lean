import Quint
quint_module "Transport.qnt"
#gen_steps
set_option maxHeartbeats 1800000
variable {a b c d e f : Int}
def inv (_ : Theory a b c d e f) (s : State (FieldAbstractType a b c d e f)) :=
  (s.wire.phase = "idle" → s.wire.pending = false) ∧
  (s.prev.pending = true ∧ s.event ≠ "answered" →
    (s.wire.pending = true ∧ s.wire.kind = s.prev.kind) ∧ s.wire.payload = s.prev.payload) ∧
  (s.event = "ping" → (s.wire.count = s.prev.count ∧ s.wire.phase = s.prev.phase) ∧ s.wire.payload = s.prev.payload)

theorem transitions (th : Theory a b c d e f) (s : State (FieldAbstractType a b c d e f))
    (hr : (relationalTransitionSystem a b c d e f).reachable th s) : inv th s := by
  apply reachable_induction inv _ _ th s hr
  · intro _ _ _ hi; cases hi; simp [inv,empty]
  · intro _ _ _ _ h step
    cases step <;> simp [inv,retried,onSecond,failed,offline] at * <;> grind

theorem payloadImmutable_holds : holds% payloadImmutable := by
  intro _ _ _ _ _ _ th s hr
  exact (transitions th s hr).2.1

theorem noProbe_holds : holds% noProbe := by
  intro _ _ _ _ _ _ th s hr
  exact (transitions th s hr).2.2

def limits (_ : Theory a b c d e f) (s : State (FieldAbstractType a b c d e f)) :=
  0 ≤ d ∧ 0 < e ∧ 0 < s.wire.delay ∧
  (s.wire.phase = "backoff" → s.wire.count < d ∧
     (s.wire.kind = .Extend → s.wire.now < s.wire.expiry)) ∧
  s.wire.count ≤ d ∧ (s.event = "retry" →
    ((((s.wire.kind = s.prev.kind ∧ s.wire.payload = s.prev.payload) ∧ s.wire.count = s.prev.count+1) ∧
      s.wire.delay > s.prev.delay) ∧ s.wire.now ≥ s.prev.retryAt) ∧
    (s.wire.kind ≠ .Extend ∨ s.wire.now < s.wire.expiry))

theorem bounded_holds : holds% bounded := by
  intro a b c d e f th s hr
  have h : limits th s := by
    apply reachable_induction limits _ _ th s hr
    · intro _ _ _ hi; cases hi; simp [limits,empty]; omega
    · intro _ _ _ _ h step
      cases step <;> simp [limits,retried,onSecond,failed,offline] at * <;> grind (splits := 32)
  exact h.2.2.2.2
def abandoned (_ : Theory a b c d e f) (s : State (FieldAbstractType a b c d e f)) :=
  ((s.wire.kind = .Acquire ∨ s.wire.disposition = "abandon") → s.wire.pending = false) ∧
  ((s.wire.phase = "waiting" ∨ s.wire.phase = "backoff") → s.wire.disposition ≠ "abandon") ∧
  ((s.event = "timeout" ∨ s.event = "temporary") ∧ s.wire.disposition = "abandon" →
    (s.wire.kind = .Acquire ∧ s.wire.count = d) ∧ ¬s.wire.pending = true)

theorem abandonedOnlyAfterRetries_holds : holds% abandonedOnlyAfterRetries := by
  intro a b c d e f th s hr
  have h : limits th s ∧ abandoned th s := by
    apply reachable_induction (fun th s => limits th s ∧ abandoned th s) _ _ th s hr
    · intro _ _ _ hi; cases hi; simp [limits,abandoned,empty]; omega
    · intro _ _ _ _ h step
      cases step <;> simp [limits,abandoned,retried,onSecond,failed,offline] at * <;> grind (splits := 32)
  exact h.2.2.2
def claims (_ : Theory a b c d e f) (s : State (FieldAbstractType a b c d e f)) :=
  s.wire.lastHandled ≤ s.wire.count ∧ (s.wire.kind = .Acquire →
    ((((¬s.wire.pending = true ∧ (s.event = "retry" →
      (s.prev.phase = "backoff" ∧ s.wire.lastHandled = s.prev.lastHandled) ∧ s.wire.lastHandled < s.wire.count)) ∧
      (s.event = "claim" → s.prev.lastHandled < s.prev.count ∧ s.wire.lastHandled = s.prev.count)) ∧
      (s.event = "restore" → s.wire.phase = "idle" ∧ s.wire.lastHandled = -1)) ∧
      s.event ≠ "replay"))

theorem noAcquisitionReplay_holds : holds% noAcquisitionReplay := by
  intro a b c d e f th s hr
  refine (show claims th s from ?_).2
  apply reachable_induction claims _ _ th s hr
  · intro _ _ _ hi; cases hi; simp [claims,empty]
  · intro _ _ _ _ h step
    cases step <;> simp [claims,retried,onSecond,failed,offline] at * <;> grind (splits := 32)
#print axioms noAcquisitionReplay_holds
#print axioms payloadImmutable_holds
#print axioms bounded_holds
#print axioms noProbe_holds
#print axioms abandonedOnlyAfterRetries_holds
#print axioms transitions
end Transport
