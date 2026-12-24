import Quint
import CrewSteps
quint_module "Crew.qnt"
variable {l cap : Int} {sock tools : Quint.Set Int} {w : Quint.Map Int Int}
local notation "T" => Theory l sock w cap tools
local notation "S" => State (FieldAbstractType l sock w cap tools)
set_option maxHeartbeats 5000000
theorem once (x : Int) (xs : List Int) (nd : xs.Nodup) : xs.count x ≤ 1 := by
  induction xs with
  | nil => simp
  | cons y ys ih =>
    simp at nd
    by_cases eq : y = x
    · subst y
      have z : ys.count x = 0 := by
        have neg : ¬0 < ys.count x := fun p => nd.1 (List.count_pos_iff.mp p)
        omega
      simp [List.count_cons,z]
    · simpa [List.count_cons,eq] using ih nd.2

theorem sumPerm {a b : List Int} (p : a.Perm b) : a.sum = b.sum := by
  induction p with
  | nil => rfl
  | cons _ _ h => simp [h]
  | swap => simp; omega
  | trans _ _ h g => exact h.trans g
theorem noDup (a : Quint.Set Int) : a.toList.Nodup := by
  apply (Std.ExtTreeSet.ordered_toList (t := a)).imp
  intro u v order eq
  subst v
  simp at order

theorem mass (th : T) (pool : Quint.Set Int) : cost pool th =
    (pool.toList.map fun i => Quint.Map.get w i).sum := by
  unfold cost Quint.Set.fold
  suffices h : ∀ (items : List Int) (n : Int),
      items.foldl (fun a i => a+Quint.Map.get w i) n = n+(items.map fun i => Quint.Map.get w i).sum by
    rw [h]; simp
  intro items
  induction items with
  | nil => simp
  | cons i is ih => intro n; simp [ih,Int.add_assoc]

theorem addMass (th : T) (a b : Quint.Set Int) (dis : ∀ i ∈ a, i ∉ b) :
    cost (Quint.Set.union a b) th = cost a th + cost b th := by
  have perm : (Quint.Set.union a b).toList.Perm (a.toList ++ b.toList) := by
    apply List.perm_iff_count.mpr
    intro i
    have n := once i _ (noDup (Quint.Set.union a b))
    have na := once i _ (noDup a)
    have nb := once i _ (noDup b)
    rw [List.count_append]
    have test (s : Quint.Set Int) : 0 < s.toList.count i ↔ i ∈ s := by simp [List.count_pos_iff]
    have u : 0 < (Quint.Set.union a b).toList.count i ↔ i ∈ a ∨ i ∈ b := by
      rw [test]; simp
    have x := test a
    have y := test b
    have z := dis i
    by_cases ha : i ∈ a
    · have p := x.mpr ha
      have q := mt y.mp (z ha)
      have v := u.mpr (Or.inl ha)
      omega
    · have p := mt x.mp ha
      by_cases hb : i ∈ b
      · have q := y.mpr hb
        have v := u.mpr (Or.inr hb)
        omega
      · have q := mt y.mp hb
        have v := mt u.mp (not_or.mpr ⟨ha,hb⟩)
        omega
  rw [mass,mass,mass]
  simpa using sumPerm (perm.map (fun k => Quint.Map.get w k))

theorem releaseMass (th : T) (a : Quint.Set Int) (i : Int) (hi : i ∈ a) :
    cost a th = cost (Quint.Set.exclude a (Quint.Set.ofList [i])) th + Quint.Map.get w i := by
  let rem := Quint.Set.exclude a (Quint.Set.ofList [i])
  have e : Quint.Set.union rem (Quint.Set.ofList [i]) = a := by
    apply Std.ExtTreeSet.ext_mem; intro k; simp [rem]; grind
  have add := addMass th rem (Quint.Set.ofList [i]) (by simp [rem])
  rw [e] at add
  have one : cost (Quint.Set.ofList [i]) th = Quint.Map.get w i := by
    change 0 + Quint.Map.get w i = _; omega
  rw [one] at add
  exact add

def budget (th : T) (c : Client) :=
  (∀ i ∈ Quint.Map.keys w, Quint.Map.get w i > 0) ∧
  (∀ i ∈ c.running, i ∈ Quint.Map.keys w ∧ i ∈ c.seen) ∧
  (∀ i ∈ c.held, i ∈ c.running) ∧ cost c.running th ≤ cap ∧
  (c.free = true ↔ cost c.running th < cap)

theorem budgetStep {th : T} {src dst : S} (h : budget th src.«C::client») (st : Step th src dst) :
    budget th dst.«C::client» := by
  have add (x : Quint.Set Int) (f : x.intersect src.«C::client».seen = Quint.Set.ofList []) :
      cost (Quint.Set.union src.«C::client».running x) th = cost src.«C::client».running th + cost x th := by
    apply addMass
    intro i hi hx
    have joint : i ∈ x.intersect src.«C::client».seen := by simp [hx,(h.2.1 i hi).2]
    simp [f] at joint
  have drop (i : Int) (mem : i ∈ src.«C::client».running) :=
    And.intro (releaseMass th _ _ mem) (h.1 i (h.2.1 i mem).1)
  cases st <;> first | exact h | skip
  all_goals simp [budget,«C::ids»,slots,FieldRepresentation.get,getFrom] at *
  all_goals try grind

def heldProcesses (s : S) := ∀ i ∈ Quint.Map.keys w, i ≠ 0 ∧
    (i ∉ s.«C::client».running → ∀ p ∈ Quint.Set.union (Quint.Map.keys w) tools,
      (Quint.Map.get s.«J::worker».processes p).owner ≠ i)

theorem heldStep {th : T} {src dst : S} (h : heldProcesses src) (b : budget th src.«C::client») (st : Step th src dst) : heldProcesses dst := by
  intro i hi
  have base := h i hi
  refine ⟨base.1,?_⟩
  intro free p hp
  have prev := base.2
  have held := b.2.2.1
  cases st <;> first | exact prev free p hp | skip
  all_goals simp [«J::quiet»,«Journal::pids»,«J::executions»,«J::tools»,«Journal::child»,«Journal::empty»,
    FieldRepresentation.get,getFrom,Quint.Map.get_mapBy _ hp] at *
  all_goals try grind

def stopped (s : S) := s.«C::event» = "stop" → s.«C::which» ∉ s.«C::old».held ∧
  ∀ p ∈ Quint.Set.union (Quint.Map.keys w) tools, (Quint.Map.get s.«J::worker».processes p).owner ≠ s.«C::which»

theorem accounted_holds : holds% accounted := by
  intro l sock w cap tools th s hr
  have h : budget th s.«C::client» ∧ heldProcesses s ∧ stopped s := by
    apply reachable_induction (fun th s => budget th s.«C::client» ∧ heldProcesses s ∧ stopped s) _ _ th s hr
    · intro th _ _ hi; cases hi
      have z : cost (Quint.Set.ofList []) th = 0 := rfl
      simp [budget,heldProcesses,stopped,«Connection::asleep»,«Journal::blank»,«Journal::pids»,«J::executions»,«J::tools»,ids,
        FieldRepresentation.get,getFrom,z] at *
      repeat' apply And.intro
      all_goals first | (solve | grind) | skip
      all_goals intro i hi; constructor
      all_goals first | (solve | grind) | skip
      all_goals intro p hp
      all_goals have mem : p ∈ Quint.Set.union (Quint.Map.keys w) tools := by simpa using hp
      all_goals simp [Quint.Map.get_mapBy _ mem,«Journal::empty»]; grind
    · intro _ src _ _ h st
      refine ⟨budgetStep h.1 st,heldStep h.2.1 h.1 st,?_⟩
      cases st <;> simp [stopped,«J::quiet»,«Journal::pids»,«J::executions»,«J::tools»,FieldRepresentation.get,getFrom] at * <;> try grind
  simp [accounted,budget,heldProcesses,stopped,slots,ids,«J::quiet»,«Journal::pids»,«J::executions»,«J::tools»,FieldRepresentation.get,getFrom] at h ⊢
  grind
#print axioms accounted_holds
end Crew
