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
    | openPR => exact insertSafe _ _ _ h (Or.inr (by assumption))

theorem lastMatching (xs : List Int) (i : Int) (p : Int → Prop)
    (h : ∀ j ∈ xs, p j) (initial : xs ≠ [] ∨ p i) : p (xs.foldl (fun _ j => j) i) := by
  induction xs generalizing i with
  | nil => exact initial.resolve_left (by simp)
  | cons x xs ih => exact ih x (fun k hk => h k (by simp [hk])) (Or.inr (h x (by simp)))

theorem found (m : Quint.Map Int Int) (p : Int) (h : absent m p = false) :
    Quint.Map.get m (Quint.Set.fold (Quint.Set.filter (Quint.Map.keys m)
      (fun j => decide (Quint.Map.get m j = p))) 0 (fun _ j => j)) = p := by
  unfold Quint.Set.fold
  apply lastMatching _ _ (fun k => Quint.Map.get m k = p)
  · simp [Quint.Set.filter]
  · left
    intro he
    apply Bool.false_ne_true
    rw [← h]
    simp [absent]
    intro j hj
    intro hp
    have hm : j ∈ (Quint.Set.filter (Quint.Map.keys m) (fun k => decide (Quint.Map.get m k = p))).toList := by
      simp [Quint.Set.filter, hj, hp]
    simp [he] at hm

def keyRule (_ : Theory ts ks) (s : State (FieldAbstractType ts ks)) :=
  s.askedKey ≠ 0 ∧ s.askedKey ∈ Quint.Map.keys s.prev.lookup →
    (s.index = s.prev ∧ ((Quint.Map.get s.prev.lookup s.askedKey).target = s.askedPR →
      s.answer = response "repeat" (Quint.Map.get s.prev.lookup s.askedKey).id)) ∧
      ((Quint.Map.get s.prev.lookup s.askedKey).target ≠ s.askedPR → s.answer = response "refused" 0)

theorem keyFirst_holds : holds% keyFirst := by
  intro _ _ th s hr
  apply reachable_induction keyRule _ _ th s hr
  · intro _ _ _ hi; cases hi; simp [keyRule]
  · intro _ _ _ _ _ step
    cases step <;> simp [keyRule]
    intro hk hm
    simp [create,lookup,response,hk,hm]
    split <;> simp_all

def orderRule (_ : Theory ts ks) (s : State (FieldAbstractType ts ks)) :=
  s.answer.code = "created" → s.answer.id > s.prev.last ∧ Quint.Map.get s.index.slots s.answer.id = s.askedPR

theorem freshOrder_holds : holds% freshOrder := by
  intro _ _ th s hr
  apply reachable_induction orderRule _ _ th s hr
  · intro _ _ _ hi; cases hi; simp [orderRule,response]
  · intro _ _ _ _ _ step
    cases step <;> simp [orderRule,create,lookup,response]
    repeat' split
    all_goals simp_all <;> omega

def conflictRule (_ : Theory ts ks) (s : State (FieldAbstractType ts ks)) :=
  s.answer.code = "busy" → (s.index = s.prev ∧ Quint.Map.get s.index.slots s.answer.id = s.askedPR) ∧ s.askedPR ≠ 0

theorem namesConflict_holds : holds% namesConflict := by
  intro _ _ th s hr
  apply reachable_induction conflictRule _ _ th s hr
  · intro _ _ _ hi; cases hi; simp [conflictRule,response]
  · intro _ _ _ _ _ step
    cases step <;> simp [conflictRule,create,lookup,response]
    repeat' split
    all_goals simp_all
    all_goals apply found; grind


#print axioms insertSafe
#print axioms createSafe
#print axioms singlePR_holds
#print axioms keyFirst_holds
#print axioms freshOrder_holds
#print axioms namesConflict_holds
end Registry
