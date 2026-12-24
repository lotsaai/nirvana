import Quint
quint_module "Connection.qnt"
#gen_steps

set_option maxHeartbeats 1600000
theorem emptyOfSize (x : Quint.Set Int) (h : Quint.Set.size x = 0) : x = Quint.Set.ofList [] := by
  have hempty := Std.ExtTreeSet.eq_empty_iff_size_eq_zero (t := x)
  simp [Quint.Set.size] at h
  exact hempty.mpr h

theorem confirmed (c : Client) (h : up c = true) :
    (c.due = Quint.Set.ofList [] ∧ c.socket = true) ∧ c.responsive = true := by
  simp [up] at h
  exact ⟨⟨emptyOfSize _ h.2,h.1.1⟩,h.1.2⟩

variable {ids : Quint.Set Int} {p d r : Int}
def safe (_ : Theory ids p d r) (s : State (FieldAbstractType ids p d r)) :=
  s.client.clock.lastTry ≤ s.client.clock.time ∧
  s.client.issued-s.client.resolved = (if s.client.busy then 1 else 0) ∧
  (s.event = "claim" ∨ s.event = "replay" →
    (s.old.due = Quint.Set.ofList [] ∧ s.old.socket = true) ∧ s.old.responsive = true) ∧
  (s.event = "claim" →
    (s.old.replay = Quint.Set.ofList [] ∧ ¬s.old.busy = true) ∧ s.old.free = true) ∧
  (s.event = "open" → (s.client.due = s.old.held ∧ s.client.replay = s.old.pending) ∧
    s.client.pending = s.old.pending)

theorem links (th : Theory ids p d r) (s : State (FieldAbstractType ids p d r))
    (hr : (relationalTransitionSystem ids p d r).reachable th s) : safe th s := by
  apply reachable_induction safe _ _ th s hr
  · intro _ _ _ hi
    cases hi
    simp [safe, asleep, «Timer::zero»]
  · intro _ src _ _ h step
    obtain ⟨ht, hc, _⟩ := h
    cases step
    case act =>
      by_cases hw : willing src.client = true
      · have hl := hw
        simp [willing] at hl
        obtain ⟨⟨⟨hu,he⟩,hf⟩,hb⟩ := hl
        have ok := confirmed _ hu
        have hem := emptyOfSize _ he
        simp [safe, «Timer::pulse», hw, hb, hf, hem] at hc ⊢
        split <;> simp [ok] <;> grind
      · have hw' := Bool.eq_false_iff.mpr hw
        have ne : src.client.clock.lastTry ≠ src.client.clock.time+1 := by omega
        simp [safe, «Timer::pulse», hw', ne, hc]
        omega
    case reportAck_act =>
      have ok := confirmed src.client (by assumption)
      simp [safe, ht, hc, ok]
    all_goals
      simp [safe, ht] at *
      try grind

theorem outstanding_holds : holds% outstanding := by
  intro _ _ _ _ th s hr
  exact (links th s hr).2.1
theorem confirmationFirst_holds : holds% confirmationFirst := by
  intro _ _ _ _ th s hr
  exact (links th s hr).2.2.1
theorem replayFirst_holds : holds% replayFirst := by
  intro _ _ _ _ th s hr
  exact (links th s hr).2.2.2.1
theorem heldBack_holds : holds% heldBack := by
  intro _ _ _ _ th s hr
  exact (links th s hr).2.2.2.2
def followUp (_ : Theory ids p d r) (s : State (FieldAbstractType ids p d r)) :=
  (s.event = "answer" ∧ (s.old.follow = true ∨ s.old.scheduled = true)) →
    s.client.scheduled = true ∧ ¬s.client.follow = true

theorem coalesced_holds : holds% coalesced := by
  intro _ _ _ _ th s hr
  apply reachable_induction followUp _ _ th s hr
  · intro _ _ _ hi
    cases hi
    simp [followUp]
  · intro _ _ _ _ _ step
    cases step <;> simp [followUp] <;> grind

def pendingRule (_ : Theory ids p d r) (s : State (FieldAbstractType ids p d r)) :=
  ∀ i ∈ s.old.pending, i ∈ s.client.pending ∨ (s.event = "replay" ∧ s.which = i)

theorem preservesPending_holds : holds% preservesPending := by
  intro _ _ _ _ th s hr
  apply reachable_induction pendingRule _ _ th s hr
  · intro _ _ _ hi; cases hi; simp [pendingRule,asleep]
  · intro _ _ _ _ _ step
    cases step <;> simp [pendingRule] <;> grind

def quietRule (_ : Theory ids p d r) (s : State (FieldAbstractType ids p d r)) :=
  s.event = "tick" ∨ s.event = "claim" → s.client.notices = s.old.notices

theorem quietCP_holds : holds% quietCP := by
  intro _ _ _ _ th s hr
  apply reachable_induction quietRule _ _ th s hr
  · intro _ _ _ hi; cases hi; simp [quietRule]
  · intro _ _ _ _ _ step
    cases step <;> simp [quietRule] <;> grind

def slotRule (_ : Theory ids p d r) (s : State (FieldAbstractType ids p d r)) :=
  (¬s.old.free = true ∧ s.client.free = true) ∧ s.event ≠ "answer" →
    s.event = "stop" ∧ ¬(s.which ∈ s.client.held ∨ s.which ∈ s.client.running)

theorem noEarlySlot_holds : holds% noEarlySlot := by
  intro _ _ _ _ th s hr
  apply reachable_induction slotRule _ _ th s hr
  · intro _ _ _ hi; cases hi; simp [slotRule]
  · intro _ _ _ _ _ step
    cases step <;> simp [slotRule] at * <;> grind

theorem older (xs : List Int) (t d : Int) :
    (xs.filter fun x => decide (t+1-x < d)).length ≤ (xs.filter fun x => decide (t-x < d)).length := by
  induction xs with
  | nil => simp
  | cons x xs ih =>
    by_cases a : t+1-x < d <;> by_cases b : t-x < d <;> simp [List.filter,a,b] <;> omega

theorem noticeBound (xs : List Int) (t r : Int) (f : Int → Bool)
    (bound : ((xs.filter f).length : Int) ≤ r) :
    (((if ((xs.filter f).length : Int) < r then xs.filter f ++ [t] else xs).filter f).length : Int) ≤ r := by
  split
  · have h := List.length_filter_le f (xs.filter f ++ [t])
    simp only [List.length_append,List.length_cons,List.length_nil] at h
    omega
  · exact bound

def rateRule (_ : Theory ids p d r) (s : State (FieldAbstractType ids p d r)) :=
  0 < d ∧ 0 < r ∧ Int.ofNat (s.client.notices.filter fun x => decide (s.client.clock.time-x < d)).length ≤ r

theorem throttled_holds : holds% throttled := by
  intro ids p d r th s hr
  have h : rateRule th s := by
    apply reachable_induction rateRule _ _ th s hr
    · intro _ _ _ hi; cases hi; simp [rateRule,asleep]; omega
    · intro _ src _ _ h step
      have next := older src.client.notices src.client.clock.time d
      have pulse (a b : Bool) : («Timer::pulse» src.client.clock p a b).time = src.client.clock.time+1 := by
        simp [«Timer::pulse»]
        split <;> first | rfl | (split <;> rfl)
      cases step <;> simp [rateRule,pulse,Quint.List.select,Quint.List.length] at h ⊢
      all_goals first | exact h | omega | exact ⟨h.1,h.2.1,noticeBound _ src.client.clock.time _ _ h.2.2⟩
  exact h.2.2

def renewAll (_ : Theory ids p d r) (s : State (FieldAbstractType ids p d r)) :=
  s.event = "cancel" → s.client.due = s.old.held

theorem cancelAll_holds : holds% cancelAll := by
  intro _ _ _ _ th s hr
  apply reachable_induction renewAll _ _ th s hr
  · intro _ _ _ hi; cases hi; simp [renewAll]
  · intro _ _ _ _ _ step
    cases step <;> simp [renewAll] <;> grind

#print axioms cancelAll_holds
#print axioms emptyOfSize
#print axioms confirmed
#print axioms links
#print axioms outstanding_holds
#print axioms confirmationFirst_holds
#print axioms replayFirst_holds
#print axioms heldBack_holds
#print axioms coalesced_holds
#print axioms preservesPending_holds
#print axioms quietCP_holds
#print axioms noEarlySlot_holds
#print axioms throttled_holds
end Connection
