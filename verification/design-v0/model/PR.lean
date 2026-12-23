import Quint
quint_module "Registry.qnt"
#gen_steps

def Unique (m : Quint.Map Int Int) :=
  ∀ i ∈ Quint.Map.keys m, ∀ j ∈ Quint.Map.keys m,
    (Quint.Map.get m i ≠ 0 ∧ Quint.Map.get m i = Quint.Map.get m j) → i = j

theorem insertSafe (m : Quint.Map Int Int) (i p : Int) (h : Unique m)
    (hp : p = 0 ∨ absent m p = true) : Unique (Quint.Map.put m i p) := by
  simp [Unique, absent, Quint.Map.get_put] at *
  grind

theorem createSafe (s : Index) (p k : Int) (h : Unique s.slots) :
    Unique (create s p k).slots := by
  simp [create, lookup, response]
  repeat' split
  all_goals first | exact h | (apply insertSafe _ _ _ h; grind)

variable {ts ks : Quint.Set Int}
def inv (_ : Theory ts ks) (s : State (FieldAbstractType ts ks)) := Unique s.index.slots

theorem singlePR_holds : holds% singlePR := by
  intro ts ks th s hr
  apply reachable_induction inv _ _ th s hr
  · intro _ _ _ initial
    cases initial
    simp [inv, Unique, emptyIndex, Quint.Map.ofList, Quint.Map.empty]
  · intro _ _ _ _ h step
    cases step with
    | submit => exact createSafe _ _ _ h
    | endJob => exact insertSafe _ _ _ h (Or.inl rfl)

#print axioms insertSafe
#print axioms createSafe
end Registry
