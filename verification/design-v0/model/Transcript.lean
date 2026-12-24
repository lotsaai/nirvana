import Quint
quint_module "Ledger.qnt"

theorem maximumStored (objects : Quint.Set Int) (xs : List Attempt) :
    let n := latestStored xs objects
    (n = 0 ∨ (n ∈ objects ∧ ∃ a ∈ xs, a.eid = n)) ∧
    (∀ a ∈ xs, a.eid ∈ objects → a.eid ≤ n) := by
  rw [← List.reverse_reverse xs]
  generalize xs.reverse = ys
  induction ys with
  | nil => simp [latestStored,Quint.List.foldl]
  | cons a xs ih =>
    simp [latestStored,Quint.List.foldl,List.foldl_append] at ih ⊢
    split <;> grind

theorem latestTranscript_holds : holds% latestTranscript := by
  intro _ _ _ _ _ _ s _
  have h := maximumStored s.objects («Protocol::rows» s.job)
  change (transcript _ s = 0 ∨ (transcript _ s ∈ s.objects ∧ _)) ∧ _
  simp [transcript,FieldRepresentation.get,getFrom,Quint.List.length,Quint.List.select]
  constructor
  · rcases h.1 with h0 | ⟨ho,a,ha,he⟩
    · exact Or.inl h0
    · exact Or.inr ⟨ho,a,ha,by simp [he]⟩
  · exact h.2

#print axioms latestTranscript_holds
