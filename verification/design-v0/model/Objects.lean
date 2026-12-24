import Quint
quint_module "Storage.qnt"
#gen_steps
def Good (s : Receipt) : Prop :=
  (s.ack = true → s.object = true) ∧
  (s.accepted = true → s.ended = true) ∧
  (s.accepted = true ∧ s.file = true → s.object = true) ∧
  (s.session = true → s.file = true)
def inv (_ : Theory) (s : State FieldAbstractType) := Good s.receipt

theorem durable (th : Theory) (s : State FieldAbstractType)
    (hr : relationalTransitionSystem.reachable th s) : inv th s := by
  apply reachable_induction inv _ _ th s hr
  · intro _ _ _ hi
    cases hi
    simp [inv, Good, «Transfer::initialIO»]
  · intro _ _ _ _ h step
    cases step
    rename_i e _ _
    cases e <;> simp [inv, Good, «Transfer::applyIO», «Transfer::enabledIO», «Transfer::ready»] at * <;> grind

theorem ackStored_holds : holds% ackStored := by
  intro th s hr
  exact (durable th s hr).1
theorem finishStored_holds : holds% finishStored := by
  intro th s hr
  exact (durable th s hr).2.2.1
theorem agentStored_holds : holds% agentStored := by
  intro th s hr h
  obtain ⟨_,_,stored,existsFile⟩ := durable th s hr
  exact stored ⟨h.1,existsFile h.2⟩
#print axioms durable
#print axioms ackStored_holds
#print axioms finishStored_holds
#print axioms agentStored_holds
end Storage
