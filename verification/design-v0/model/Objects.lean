import Quint
quint_module "Storage.qnt"
#gen_steps
def Good (a : Bool) (s : Receipt) : Prop :=
  (s.ack = true → s.object = true) ∧
  (s.accepted = true → s.ended = true) ∧
  (s.accepted = true ∧ s.file = true → s.object = true) ∧
  (a = true → s.ended = true → s.ran = true → s.file = true)
variable {a : Bool}
def inv (_ : Theory a) (s : State (FieldAbstractType a)) := Good a s.receipt

theorem durable (th : Theory a) (s : State (FieldAbstractType a))
    (hr : (relationalTransitionSystem a).reachable th s) : inv th s := by
  apply reachable_induction inv _ _ th s hr
  · intro _ _ _ hi
    cases hi
    simp [inv, Good, «Transfer::initialIO»]
  · intro _ _ _ _ h step
    cases step
    rename_i e _ _ _
    cases e <;> simp [inv, Good, «Transfer::applyIO», «Transfer::enabledIO», «Transfer::ready»] at * <;> grind

theorem ackStored_holds : holds% ackStored := by
  intro _ th s hr
  exact (durable th s hr).1
theorem finishStored_holds : holds% finishStored := by
  intro _ th s hr
  exact (durable th s hr).2.2.1
theorem agentStored_holds : holds% agentStored := by
  intro _ th s hr h
  obtain ⟨⟨ha,hf⟩,hrun⟩ := h
  obtain ⟨_,ended,stored,existsFile⟩ := durable th s hr
  exact stored ⟨hf,existsFile ha (ended hf) hrun⟩
#print axioms durable
end Storage
