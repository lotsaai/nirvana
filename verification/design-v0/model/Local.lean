import Quint
-- Re-elaborated in the calling Quint module, with exactly its generated types.
quint_module "Protocol.qnt"

-- The history invariant strengthens the two counting properties.
def Safe (j : Job) : Prop :=
  (∀ a ∈ j.prior, a.release ≠ Release.Live ∧ a.result = false) ∧
  j.settlements ≤ 1 ∧ («Protocol::terminal» j.phase ≠ true → j.settlements = 0) ∧
  (j.latest.result = true → j.phase = .Ended j.latest.reason ∧ j.latest.release = .Finished ∧
    (j.latest.reason = .InputRequired → j.comment = true))

theorem unfinished (j : Job) (h : Safe j) (ht : «Protocol::terminal» j.phase ≠ true) :
    j.latest.result = false := by
  cases he : j.latest.result
  · rfl
  · exact False.elim (ht (by rw [(h.2.2.2 he).1]; rfl))

theorem afterCommit (j : Job) (r : Request) (e : Change) (t due : Int)
    (h : Safe j) : Safe («Protocol::commit» j r e t due) := by
  by_cases ht : «Protocol::terminal» j.phase = true
  · simpa [«Protocol::commit», ht] using h
  have no := unfinished j h ht
  have z := h.2.2.1 ht
  have ends : «Protocol::terminal» (.Ended r.outcome) = true := rfl
  cases e <;> simp [Safe, «Protocol::commit», «Protocol::grant», «Protocol::abortJob», «Protocol::emptyAttempt», ht, z, ends, no] <;> try exact h.1
  split
  · exact h.1
  · intro a mem
    rcases List.mem_append.mp mem with m | m
    · exact h.1 a m
    · obtain rfl := List.mem_singleton.mp m
      simp

theorem viewSafe (j : Job) (r : Request) (n : Int) (h : Safe j) :
    Safe («Protocol::view» j r n) ∧ («Protocol::terminal» j.phase = true → «Protocol::view» j r n = j) := by
  by_cases ht : «Protocol::terminal» j.phase = true
  · have l : j.phase ≠ Status.Leased := fun e => by rw [e] at ht; contradiction
    have k : j.phase ≠ Status.Running := fun e => by rw [e] at ht; contradiction
    have c : j.phase ≠ Status.Cancelling := fun e => by rw [e] at ht; contradiction
    simp [«Protocol::view», «Protocol::expire», l, k, c, h]
  · have z := h.2.2.1 ht
    have no := unfinished j h ht
    simp [«Protocol::view», «Protocol::expire», ht]
    repeat' first | exact h | split
    all_goals simp [Safe, «Protocol::abortJob», z, no]; exact h.1

theorem touchSafe (j : Job) (r : Request) (n due : Int) (h : Safe j) :
    Safe («Protocol::touch» j r n due) := by
  unfold «Protocol::touch»
  split <;> exact h

theorem transactionSafe (j : Job) (r : Request) (n t due : Int) (h : Safe j) :
    Safe («Protocol::transact» j r n t due) ∧
    («Protocol::terminal» j.phase = true → «Protocol::transact» j r n t due = j) := by
  obtain ⟨hv, hv'⟩ := viewSafe j r n h
  constructor
  · exact afterCommit _ _ _ _ _ (touchSafe _ _ _ _ hv)
  · intro ht
    simp [«Protocol::transact», hv' ht, «Protocol::touch», «Protocol::commit», ht]

theorem atMostOne (j : Job) (p : Attempt → Bool)
    (hp : ∀ a, p a = true → a.release = Release.Live ∨ a.result = true) (h : Safe j) :
    Quint.List.length (Quint.List.select («Protocol::rows» j) p) ≤ 1 := by
  have z : j.prior.filter p = [] := by
    apply List.filter_eq_nil_iff.mpr
    intro a mem ha
    obtain ⟨h1,h2⟩ := h.1 a mem
    exact (hp a ha).elim h1 (fun e => by rw [e] at h2; contradiction)
  unfold «Protocol::rows»
  split <;> simp [Quint.List.length, Quint.List.select, z]
  cases he : p j.latest <;> simp [List.filter, he]

#print axioms unfinished
#print axioms touchSafe
#print axioms atMostOne
#print axioms transactionSafe
#print axioms afterCommit
#print axioms viewSafe
