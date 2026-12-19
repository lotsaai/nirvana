import Quint

/-! R2-U03: Veil step-route proof, for every size, of C12_StoredPrefix and C13_DeleteOnlyStored of the repaired
U2b design model (event ids, no integer sequence number). The spec is loaded as written; the supporting invariants
are the structures InvA, InvB and InvC below (Inv is their conjunction): inv_init proves that every Initial state
has them and inv_step that every Step keeps them, and the two properties are projected out through
reachable_induction (C12 from InvA.pre, C13 from InvA.c13). The no-gap argument is InvC: the batches of a session in
flight, in send order, each extend what the ones before them store (Chain), and every emitted item beyond what they
reach is still in the outbox and not yet sent on this connection (InvC.w). Every theorem besides the two obligations
is audited with #guard_msgs in #print axioms. The proved object is the design model, not the code. -/

quint_module "props.qnt" (main := props) (declared := false) (invariants := [C12_StoredPrefix, C13_DeleteOnlyStored])

#gen_steps

/-! ## Lists of items -/

theorem id_inj : ∀ {E : List Item}, (E.map (·.id)).Nodup → ∀ {a b : Item}, a ∈ E → b ∈ E → a.id = b.id → a = b
  | [], _, _, _, ha, _, _ => by simp at ha
  | x :: l, h, a, b, ha, hb, he => by
    rw [List.map_cons, List.nodup_cons] at h
    rcases List.mem_cons.mp ha with rfl | ha' <;> rcases List.mem_cons.mp hb with rfl | hb'
    · rfl
    · exact absurd (he ▸ List.mem_map_of_mem (f := (·.id)) hb') h.1
    · exact absurd (he.symm ▸ List.mem_map_of_mem (f := (·.id)) ha') h.1
    · exact id_inj h.2 ha' hb' he

/-- info: 'props.id_inj' depends on axioms: [propext, Quot.sound] -/
#guard_msgs in
#print axioms id_inj

theorem nodup_of_ids : ∀ {E : List Item}, (E.map (·.id)).Nodup → E.Nodup
  | [], _ => List.nodup_nil
  | x :: l, h => by
    rw [List.map_cons, List.nodup_cons] at h
    exact List.nodup_cons.mpr ⟨fun hx => h.1 (List.mem_map_of_mem (f := (·.id)) hx), nodup_of_ids h.2⟩

/-- info: 'props.nodup_of_ids' depends on axioms: [propext, Quot.sound] -/
#guard_msgs in
#print axioms nodup_of_ids

theorem hasId_iff (l : List Item) (x : Int) : «model::hasId» l x = true ↔ ∃ i ∈ l, i.id = x := by
  unfold «model::hasId»
  simp only [decide_eq_true_eq, Quint.List.length, Quint.List.select, gt_iff_lt]
  constructor
  · intro h
    obtain ⟨e, he⟩ := List.exists_mem_of_length_pos (l := l.filter (fun i => decide (i.id = x))) (by omega)
    simp only [List.mem_filter, decide_eq_true_eq] at he
    exact ⟨e, he.1, he.2⟩
  · rintro ⟨e, he, ht⟩
    have : e ∈ l.filter (fun i => decide (i.id = x)) := by simp [he, ht]
    have := List.length_pos_of_mem this
    omega

/-- info: 'props.hasId_iff' depends on axioms: [propext, Quot.sound] -/
#guard_msgs in
#print axioms hasId_iff

theorem mem_idsOf (x : Int) (l : List Item) : x ∈ «model::idsOf» l ↔ ∃ i ∈ l, i.id = x := by
  unfold «model::idsOf»
  suffices h : ∀ (init : Quint.Set Int), x ∈ Quint.List.foldl l init
      (fun acc i => Quint.Set.union acc (Quint.Set.ofList [i.id])) ↔ x ∈ init ∨ ∃ i ∈ l, i.id = x by
    rw [h]; simp
  induction l with
  | nil => intro init; simp
  | cons a l ih => intro init; simp only [Quint.List.foldl_cons, ih]; grind

/-- info: 'props.mem_idsOf' depends on axioms: [propext, Classical.choice, Quot.sound] -/
#guard_msgs in
#print axioms mem_idsOf

theorem hasResult_iff (l : List Item) : «model::hasResult» l = true ↔ ∃ e ∈ l, e.typ = "result" := by
  unfold «model::hasResult»
  simp only [decide_eq_true_eq, Quint.List.length, Quint.List.select, gt_iff_lt]
  constructor
  · intro h
    obtain ⟨e, he⟩ := List.exists_mem_of_length_pos (l := l.filter (fun i => decide (i.typ = "result")))
      (by omega)
    simp only [List.mem_filter, decide_eq_true_eq] at he
    exact ⟨e, he.1, he.2⟩
  · rintro ⟨e, he, ht⟩
    have : e ∈ l.filter (fun i => decide (i.typ = "result")) := by simp [he, ht]
    have := List.length_pos_of_mem this
    omega

/-- info: 'props.hasResult_iff' depends on axioms: [propext, Quot.sound] -/
#guard_msgs in
#print axioms hasResult_iff

/-- A result item is the last item of the list. -/
def ResLast (E : List Item) : Prop :=
  ∀ (i : Nat) (h : i < E.length), E[i].typ = "result" → i + 1 = E.length

/-- A prefix of `E` that holds a result item is `E` itself. -/
theorem ResLast.prefix_eq {E P : List Item} (hr : ResLast E) (hp : P <+: E) {r : Item} (hm : r ∈ P)
    (ht : r.typ = "result") : P = E := by
  obtain ⟨i, hi, rfl⟩ := List.getElem_of_mem hm
  have hiE : i < E.length := Nat.lt_of_lt_of_le hi hp.length_le
  have := hr i hiE (by rw [← hp.getElem hi]; exact ht)
  exact hp.eq_of_length (by have := hp.length_le; omega)

/-- info: 'props.ResLast.prefix_eq' depends on axioms: [propext, Quot.sound] -/
#guard_msgs in
#print axioms ResLast.prefix_eq

/-- Nothing follows a result item in a prefix of `E`. -/
theorem ResLast.no_after {E X Y : List Item} (hr : ResLast E) (hp : X ++ Y <+: E) {r : Item} (hm : r ∈ X)
    (ht : r.typ = "result") : Y = [] := by
  have h1 := hr.prefix_eq ((List.prefix_append X Y).trans hp) hm ht
  have h2 := hp.length_le
  rw [← h1] at h2
  simp only [List.length_append] at h2
  exact List.eq_nil_of_length_eq_zero (by omega)

/-- info: 'props.ResLast.no_after' depends on axioms: [propext, Quot.sound] -/
#guard_msgs in
#print axioms ResLast.no_after

theorem ResLast.append {E : List Item} (hn : ∀ e ∈ E, e.typ ≠ "result") (it : Item) : ResLast (E ++ [it]) := by
  intro i hi ht
  simp only [List.length_append, List.length_singleton] at hi ⊢
  by_cases h : i < E.length
  · rw [List.getElem_append_left h] at ht; exact absurd ht (hn _ (List.getElem_mem h))
  · omega

/-- info: 'props.ResLast.append' depends on axioms: [propext, Quot.sound] -/
#guard_msgs in
#print axioms ResLast.append

/-- `Q` is a sublist of `D` that has every element of `D`, and `D` has no repeats: they are equal. -/
theorem sub_eq {α : Type} : ∀ {Q D : List α}, List.Sublist Q D → D.Nodup → (∀ d ∈ D, d ∈ Q) → Q = D
  | _, _, .slnil, _, _ => rfl
  | Q, _ :: D, .cons a h, hn, hd => by
    rw [List.nodup_cons] at hn
    exact absurd (h.subset (hd a List.mem_cons_self)) hn.1
  | _ :: Q, _ :: D, .cons_cons a h, hn, hd => by
    rw [List.nodup_cons] at hn
    have : ∀ d ∈ D, d ∈ Q := fun d hdD => by
      rcases List.mem_cons.mp (hd d (List.mem_cons_of_mem a hdD)) with rfl | h'
      · exact absurd hdD hn.1
      · exact h'
    rw [sub_eq h hn.2 this]

/-- info: 'props.sub_eq' depends on axioms: [propext] -/
#guard_msgs in
#print axioms sub_eq

theorem filter_take_prefix {α : Type} (l : List α) (k : Nat) (p : α → Bool) : (l.take k).filter p <+: l.filter p := by
  conv => rhs; rw [← List.take_append_drop k l]
  rw [List.filter_append]
  exact List.prefix_append _ _

/-- info: 'props.filter_take_prefix' depends on axioms: [propext] -/
#guard_msgs in
#print axioms filter_take_prefix

/-! ## Delivery order: the batches in flight extend the stored prefix without a gap -/

/-- The stored list `P` after the control plane stores the batch `l`: the items of `l` not in `P`, in batch
order. -/
def nxt (P l : List Item) : List Item := P ++ l.filter (fun e => decide (e ∉ P))

/-- The batches in flight, in order, each extend what the ones before them store, and stay a prefix of `E`. -/
def Chain (E : List Item) : List Item → List (List Item) → Prop
  | _, [] => True
  | P, l :: r => (∀ e ∈ l, e ∈ E) ∧ nxt P l <+: E ∧ Chain E (nxt P l) r

/-- What the control plane has stored once every batch in flight is stored. -/
def reach : List Item → List (List Item) → List Item
  | P, [] => P
  | P, l :: r => reach (nxt P l) r

theorem reach_prefix : ∀ (P : List Item) (fs : List (List Item)), P <+: reach P fs
  | P, [] => List.prefix_refl P
  | P, l :: r => (List.prefix_append P _).trans (reach_prefix (nxt P l) r)

/-- info: 'props.reach_prefix' depends on axioms: [propext] -/
#guard_msgs in
#print axioms reach_prefix

theorem chain_reach {E : List Item} : ∀ {P : List Item} {fs : List (List Item)}, P <+: E → Chain E P fs →
    reach P fs <+: E
  | _, [], hP, _ => hP
  | _, _ :: _, _, h => by show reach (nxt _ _) _ <+: E; exact chain_reach h.2.1 h.2.2

/-- info: 'props.chain_reach' depends on axioms: [propext] -/
#guard_msgs in
#print axioms chain_reach

theorem chain_extend {E : List Item} (x : Item) : ∀ {P : List Item} {fs : List (List Item)}, Chain E P fs →
    Chain (E ++ [x]) P fs
  | _, [], _ => trivial
  | _, _ :: _, h => ⟨fun e he => List.mem_append_left _ (h.1 e he),
      h.2.1.trans (List.prefix_append _ _), chain_extend x h.2.2⟩

/-- info: 'props.chain_extend' depends on axioms: [propext] -/
#guard_msgs in
#print axioms chain_extend

theorem chain_append {E : List Item} {l : List Item} : ∀ {P : List Item} {fs : List (List Item)}, Chain E P fs →
    (∀ e ∈ l, e ∈ E) → nxt (reach P fs) l <+: E → Chain E P (fs ++ [l]) ∧ reach P (fs ++ [l]) = nxt (reach P fs) l
  | _, [], _, hl, hp => ⟨⟨hl, hp, trivial⟩, rfl⟩
  | _, _ :: _, h, hl, hp => by
    obtain ⟨h1, h2⟩ := chain_append h.2.2 hl hp
    exact ⟨⟨h.1, h.2.1, h1⟩, h2⟩

/-- info: 'props.chain_append' depends on axioms: [propext] -/
#guard_msgs in
#print axioms chain_append

theorem nxt_idem {P l : List Item} : nxt (nxt P l) l = nxt P l := by
  show nxt P l ++ l.filter (fun e => decide (e ∉ nxt P l)) = nxt P l
  rw [List.filter_eq_nil_iff.mpr, List.append_nil]
  intro e he
  unfold nxt
  simp only [decide_eq_true_eq, List.mem_append, List.mem_filter]
  intro h
  by_cases hP : e ∈ P
  · exact h (Or.inl hP)
  · exact h (Or.inr ⟨he, by simpa using hP⟩)

/-- info: 'props.nxt_idem' depends on axioms: [propext, Classical.choice, Quot.sound] -/
#guard_msgs in
#print axioms nxt_idem

theorem chain_repeat {E P : List Item} {l : List Item} {r : List (List Item)} (h : Chain E P (l :: r)) :
    Chain E P (l :: l :: r) ∧ reach P (l :: l :: r) = reach P (l :: r) := by
  refine ⟨⟨h.1, h.2.1, h.1, ?_, ?_⟩, ?_⟩
  · rw [nxt_idem]; exact h.2.1
  · rw [nxt_idem]; exact h.2.2
  · show reach (nxt (nxt P l) l) r = reach (nxt P l) r
    rw [nxt_idem]

/-- info: 'props.chain_repeat' depends on axioms: [propext, Classical.choice, Quot.sound] -/
#guard_msgs in
#print axioms chain_repeat

/-- The batches in flight of session `s`, in order. -/
def fr (toCp : List Frame) (s : Int) : List (List Item) :=
  (toCp.filter (fun f => decide (f.tag = "events" ∧ f.s = s))).map (·.items)

theorem fr_append (toCp : List Frame) (f : Frame) (s : Int) :
    fr (toCp ++ [f]) s = fr toCp s ++ (if f.tag = "events" ∧ f.s = s then [f.items] else []) := by
  unfold fr; rw [List.filter_append, List.map_append]; congr 1; by_cases h : f.tag = "events" ∧ f.s = s <;> simp [h]

/-- info: 'props.fr_append' depends on axioms: [propext, Classical.choice, Quot.sound] -/
#guard_msgs in
#print axioms fr_append

theorem fr_cons (f : Frame) (toCp : List Frame) (s : Int) :
    fr (f :: toCp) s = (if f.tag = "events" ∧ f.s = s then f.items :: fr toCp s else fr toCp s) := by
  unfold fr; by_cases h : f.tag = "events" ∧ f.s = s <;> simp [h]

/-- info: 'props.fr_cons' depends on axioms: [propext, Classical.choice, Quot.sound] -/
#guard_msgs in
#print axioms fr_cons

/-! ## The control plane's ingest stores exactly the batch's items not stored yet -/

/-- The step of `newItems`'s fold, as the spec writes it. -/
def niStep (C : List Item) (acc : Rec_out_stop) (e : Item) : Rec_out_stop :=
  if (acc.stop || «model::hasId» C e.id || «model::hasId» acc.out e.id) = true then acc
  else { out := acc.out ++ [e], stop := decide (e.typ = "result") }

theorem newItems_def (l C : List Item) :
    «model::newItems» l C = (l.foldl (niStep C) { out := [], stop := false }).out := rfl

/-- info: 'props.newItems_def' does not depend on any axioms -/
#guard_msgs in
#print axioms newItems_def

theorem hasId_false_of {l : List Item} {x : Int} (h : ∀ i ∈ l, i.id ≠ x) : «model::hasId» l x = false := by
  cases hh : «model::hasId» l x
  · rfl
  · obtain ⟨i, hi, he⟩ := (hasId_iff l x).mp hh; exact absurd he (h i hi)

/-- info: 'props.hasId_false_of' depends on axioms: [propext, Quot.sound] -/
#guard_msgs in
#print axioms hasId_false_of

theorem newItems_fold {E C : List Item} (hn : (E.map (·.id)).Nodup) (hr : ResLast E) (hC : C <+: E) :
    ∀ (l X : List Item) (b : Bool), (∀ e ∈ l, e ∈ E) → (∀ x ∈ X, x ∈ E) →
      (b = true ↔ ∃ r ∈ X, r.typ = "result") → C ++ X ++ l.filter (fun e => decide (e ∉ C)) <+: E →
      (l.foldl (niStep C) { out := X, stop := b }).out = X ++ l.filter (fun e => decide (e ∉ C)) := by
  intro l
  induction l with
  | nil => intro X b _ _ _ _; simp
  | cons e l ih =>
    intro X b hl hX hb hp
    have heE := hl e List.mem_cons_self
    have hlE : ∀ e ∈ l, e ∈ E := fun x hx => hl x (List.mem_cons_of_mem e hx)
    rw [List.foldl_cons]
    by_cases heC : e ∈ C
    · have hid : «model::hasId» C e.id = true := (hasId_iff C e.id).mpr ⟨e, heC, rfl⟩
      have hs : niStep C { out := X, stop := b } e = { out := X, stop := b } := by
        unfold niStep; simp [hid]
      rw [hs]
      have hf : (e :: l).filter (fun e => decide (e ∉ C)) = l.filter (fun e => decide (e ∉ C)) := by
        simp [heC]
      rw [hf] at hp ⊢
      exact ih X b hlE hX hb hp
    · have hf : (e :: l).filter (fun e => decide (e ∉ C)) = e :: l.filter (fun e => decide (e ∉ C)) := by
        simp [heC]
      rw [hf] at hp ⊢
      have hnd : (C ++ X ++ e :: l.filter (fun e => decide (e ∉ C))).Nodup := (nodup_of_ids hn).sublist hp.sublist
      have heX : e ∉ C ++ X := by
        rw [List.nodup_append] at hnd
        intro h; exact hnd.2.2 e h e List.mem_cons_self rfl
      have h1 : «model::hasId» C e.id = false :=
        hasId_false_of fun i hi he => heC (id_inj hn (hC.subset hi) heE he ▸ hi)
      have h2 : «model::hasId» X e.id = false :=
        hasId_false_of fun i hi he => heX (List.mem_append_right C (id_inj hn (hX i hi) heE he ▸ hi))
      have h3 : b = false := by
        cases hbb : b
        · rfl
        · obtain ⟨r, hrX, hrt⟩ := hb.mp hbb
          have := hr.no_after hp (List.mem_append_right C hrX) hrt
          simp at this
      have hs : niStep C { out := X, stop := b } e = { out := X ++ [e], stop := decide (e.typ = "result") } := by
        unfold niStep; simp [h1, h2, h3]
      rw [hs]
      have hb' : decide (e.typ = "result") = true ↔ ∃ r ∈ X ++ [e], r.typ = "result" := by
        constructor
        · intro h; exact ⟨e, by simp, by simpa using h⟩
        · rintro ⟨r, hr', ht⟩
          rcases List.mem_append.mp hr' with h | h
          · exact absurd (hb.mpr ⟨r, h, ht⟩) (by simp [h3])
          · simp at h; subst h; simpa using ht
      have := ih (X ++ [e]) _ hlE (fun x hx => by
          rcases List.mem_append.mp hx with h | h
          · exact hX x h
          · simp at h; subst h; exact heE) hb' (by simpa using hp)
      rw [this]; simp

/-- info: 'props.newItems_fold' depends on axioms: [propext, Quot.sound] -/
#guard_msgs in
#print axioms newItems_fold

theorem newItems_eq {E C l : List Item} (hn : (E.map (·.id)).Nodup) (hr : ResLast E) (hC : C <+: E)
    (hl : ∀ e ∈ l, e ∈ E) (hp : nxt C l <+: E) :
    «model::newItems» l C = l.filter (fun e => decide (e ∉ C)) := by
  rw [newItems_def]
  have := newItems_fold hn hr hC l [] false hl (by simp) (by simp) (by simpa [nxt] using hp)
  simpa using this

/-- info: 'props.newItems_eq' depends on axioms: [propext, Quot.sound] -/
#guard_msgs in
#print axioms newItems_eq

/-! ## A send extends the batches in flight without a gap -/

theorem filter_not_mem_self {α : Type} [DecidableEq α] (R : List α) : R.filter (fun e => decide (e ∉ R)) = [] := by
  rw [List.filter_eq_nil_iff]; intro a ha; simp [ha]

/-- info: 'props.filter_not_mem_self' depends on axioms: [propext, Classical.choice, Quot.sound] -/
#guard_msgs in
#print axioms filter_not_mem_self

theorem send_nxt {E R O page : List Item} {sent : Quint.Set Int} (hn : (E.map (·.id)).Nodup) (hR : R <+: E)
    (hO : List.Sublist O E) (hW : ∀ e ∈ E, e ∉ R → e ∈ O ∧ e.id ∉ sent)
    (hpage : page = O.filter (fun i => !Quint.Set.mem i.id sent)) (k : Nat) :
    nxt R (page.take k) <+: E := by
  obtain ⟨D, hD⟩ := hR
  have hnd : E.Nodup := nodup_of_ids hn
  have hdis : ∀ a ∈ R, ∀ b ∈ D, a ≠ b := by
    rw [← hD, List.nodup_append] at hnd; exact hnd.2.2
  have hDn : D.Nodup := by rw [← hD, List.nodup_append] at hnd; exact hnd.2.1
  have hEf : E.filter (fun e => decide (e ∉ R)) = D := by
    rw [← hD, List.filter_append, filter_not_mem_self, List.nil_append, List.filter_eq_self]
    intro a ha; simpa using fun h => hdis a h a ha rfl
  have hpE : List.Sublist page E := hpage ▸ (List.filter_sublist).trans hO
  have hQ : page.filter (fun e => decide (e ∉ R)) = D := by
    refine sub_eq (hEf ▸ hpE.filter _) hDn fun d hd => ?_
    have hdE : d ∈ E := hD ▸ List.mem_append_right R hd
    have hdR : d ∉ R := fun h => hdis d h d hd rfl
    obtain ⟨h1, h2⟩ := hW d hdE hdR
    rw [List.mem_filter, hpage, List.mem_filter]
    simp [h1, h2, hdR]
  unfold nxt
  rw [← hD]
  exact (List.prefix_append_right_inj R).mpr (hQ ▸ filter_take_prefix page k _)

/-- info: 'props.send_nxt' depends on axioms: [propext, Classical.choice, Quot.sound] -/
#guard_msgs in
#print axioms send_nxt

theorem send_w {E R O page : List Item} {sent : Quint.Set Int} (hn : (E.map (·.id)).Nodup)
    (hO : List.Sublist O E) (hW : ∀ e ∈ E, e ∉ R → e ∈ O ∧ e.id ∉ sent)
    (hpage : page = O.filter (fun i => !Quint.Set.mem i.id sent)) (k : Nat) :
    ∀ e ∈ E, e ∉ nxt R (page.take k) → e ∈ O ∧ e.id ∉ Quint.Set.union sent («model::idsOf» (page.take k)) := by
  intro e he hnot
  have heR : e ∉ R := fun h => hnot (List.mem_append_left _ h)
  obtain ⟨h1, h2⟩ := hW e he heR
  refine ⟨h1, fun hm => ?_⟩
  rcases (Quint.Set.mem_union _ _ _).mp hm with h | h
  · exact h2 h
  · obtain ⟨i, hi, hie⟩ := (mem_idsOf _ _).mp h
    have hiE : i ∈ E := hO.subset ((List.filter_sublist).subset (hpage ▸ List.mem_of_mem_take hi))
    have := id_inj hn hiE he hie
    subst this
    exact hnot (List.mem_append_right _ (List.mem_filter.mpr ⟨hi, by simpa using heR⟩))

/-- info: 'props.send_w' depends on axioms: [propext, Classical.choice, Quot.sound] -/
#guard_msgs in
#print axioms send_w

/-! ## Ghost updates leave the fields the invariants read -/

@[simp] theorem confirmIf_enqueued (gh : Ghost) (s : Int) (c : Bool) :
    («model::confirmIf» gh s c).enqueued = gh.enqueued := by unfold «model::confirmIf»; split <;> rfl
@[simp] theorem confirmIf_leaseLostEver (gh : Ghost) (s : Int) (c : Bool) :
    («model::confirmIf» gh s c).leaseLostEver = gh.leaseLostEver := by unfold «model::confirmIf»; split <;> rfl
@[simp] theorem confirmIf_interruptAfterLoss (gh : Ghost) (s : Int) (c : Bool) :
    («model::confirmIf» gh s c).interruptAfterLoss = gh.interruptAfterLoss := by unfold «model::confirmIf»; split <;> rfl
@[simp] theorem confirmIf_interruptDropped (gh : Ghost) (s : Int) (c : Bool) :
    («model::confirmIf» gh s c).interruptDropped = gh.interruptDropped := by unfold «model::confirmIf»; split <;> rfl
@[simp] theorem recordLostAcks_enqueued (gh : Ghost) (r : List Reply) :
    («model::recordLostAcks» gh r).enqueued = gh.enqueued := rfl
@[simp] theorem recordLostAcks_leaseLostEver (gh : Ghost) (r : List Reply) :
    («model::recordLostAcks» gh r).leaseLostEver = gh.leaseLostEver := rfl
@[simp] theorem recordLostAcks_interruptAfterLoss (gh : Ghost) (r : List Reply) :
    («model::recordLostAcks» gh r).interruptAfterLoss = gh.interruptAfterLoss := rfl
@[simp] theorem recordLostAcks_interruptDropped (gh : Ghost) (r : List Reply) :
    («model::recordLostAcks» gh r).interruptDropped = gh.interruptDropped := rfl
@[simp] theorem recordLossInterrupt_enqueued (gh : Ghost) (s : Int) (ob : List Item) :
    («model::recordLossInterrupt» gh s ob).enqueued = gh.enqueued := rfl
@[simp] theorem recordLossInterrupt_leaseLostEver (gh : Ghost) (s : Int) (ob : List Item) :
    («model::recordLossInterrupt» gh s ob).leaseLostEver = gh.leaseLostEver := rfl
@[simp] theorem recordLossInterrupt_interruptAfterLoss (gh : Ghost) (s : Int) (ob : List Item) :
    («model::recordLossInterrupt» gh s ob).interruptAfterLoss =
      Quint.Map.put gh.interruptAfterLoss s (Quint.Map.get gh.leaseLostEver s) := rfl
@[simp] theorem recordLossInterrupt_interruptDropped (gh : Ghost) (s : Int) (ob : List Item) :
    («model::recordLossInterrupt» gh s ob).interruptDropped =
      Quint.Map.put gh.interruptDropped s («model::idsOf» ob) := rfl

@[simp] theorem isFinal_eq (ws : WSess) :
    «model::isFinal» ws = decide (ws.state = "closed" ∨ ws.state = "interrupted") := by
  simp [«model::isFinal», «model::FINAL»]

theorem ackSess_state (ws : WSess) (ob : List Item) (ids : Quint.Set Int) :
    («model::ackSess» ws ob ids).state = ws.state ∨
      ((«model::ackSess» ws ob ids).state = "closed" ∧ ws.state ≠ "closed" ∧ ws.state ≠ "interrupted") := by
  unfold «model::ackSess»
  split
  · rename_i h; simp only [Bool.and_eq_true, Bool.not_eq_true', isFinal_eq, decide_eq_false_iff_not, not_or] at h
    exact Or.inr ⟨rfl, h.1.1, h.1.2⟩
  · exact Or.inl rfl

/-- info: 'props.ackSess_state' depends on axioms: [propext, Classical.choice, Quot.sound] -/
#guard_msgs in
#print axioms ackSess_state

theorem mem_ackOutbox {e : Item} {ob : List Item} {ids : Quint.Set Int} :
    e ∈ «model::ackOutbox» ob ids ↔ e ∈ ob ∧ e.id ∉ ids := by
  unfold «model::ackOutbox»; simp

/-- info: 'props.mem_ackOutbox' depends on axioms: [propext, Classical.choice, Quot.sound] -/
#guard_msgs in
#print axioms mem_ackOutbox

theorem ackOutbox_sub (ob : List Item) (ids : Quint.Set Int) : List.Sublist («model::ackOutbox» ob ids) ob :=
  List.filter_sublist

/-- info: 'props.ackOutbox_sub' depends on axioms: [propext, Classical.choice, Quot.sound] -/
#guard_msgs in
#print axioms ackOutbox_sub

theorem head_mem' {α : Type} [Inhabited α] {l : List α} (h : Quint.List.length l > 0) :
    Quint.List.head l ∈ l := by
  cases l with
  | nil => simp at h
  | cons a t => simp

/-- info: 'props.head_mem'' depends on axioms: [propext] -/
#guard_msgs in
#print axioms head_mem'

theorem mem_of_mem_tail' {α : Type} {l : List α} {x : α} (h : x ∈ Quint.List.tail l) : x ∈ l := by
  cases l with
  | nil => exact h
  | cons a t => exact List.mem_cons_of_mem a h

/-- info: 'props.mem_of_mem_tail'' does not depend on any axioms -/
#guard_msgs in
#print axioms mem_of_mem_tail'

theorem eq_head_tail {α : Type} [Inhabited α] {l : List α} (h : Quint.List.length l > 0) :
    l = Quint.List.head l :: Quint.List.tail l := by
  cases l with
  | nil => simp at h
  | cons a t => rfl

/-- info: 'props.eq_head_tail' depends on axioms: [propext] -/
#guard_msgs in
#print axioms eq_head_tail

theorem isPrefix_of {a b : List Item} (h : a <+: b) : isPrefix a b = true := by
  unfold isPrefix
  simp only [Bool.and_eq_true, decide_eq_true_eq, Quint.Set.forall_eq_true, Quint.List.mem_indices]
  refine ⟨by simp only [Quint.List.length_eq]; exact_mod_cast h.length_le, ?_⟩
  intro j hj
  exact (Quint.List.nth_of_prefix h hj.2).symm

/-- info: 'props.isPrefix_of' depends on axioms: [propext, Classical.choice, Quot.sound] -/
#guard_msgs in
#print axioms isPrefix_of

theorem containsItem_of_mem {l : List Item} {e : Item} (h : e ∈ l) : containsItem l e = true := by
  unfold containsItem
  simp only [Quint.Set.exists_eq_true, Quint.List.mem_indices, decide_eq_true_eq]
  obtain ⟨k, hk, rfl⟩ := List.getElem_of_mem h
  refine ⟨(k : Int), ⟨by omega, by simp only [Quint.List.length_eq]; omega⟩, ?_⟩
  simp [Quint.List.nth_eq, hk, show ¬ ((k : Int) < 0) by omega]

/-- info: 'props.containsItem_of_mem' depends on axioms: [propext, Classical.choice, Quot.sound] -/
#guard_msgs in
#print axioms containsItem_of_mem

/-! ## The supporting invariants -/

/-- The session's lease was once lost, or its result is stored. -/
def Gone (lease : Quint.Map Int String) (lle : Quint.Map Int Bool) (s : Int) : Prop :=
  Quint.Map.get lle s = true ∨ Quint.Map.get lease s = "settled"

/-- The control plane will never store an item of the session again: its lease is released other than by
the result (swept or cancelled), so it is neither live, nor expired (a backward clock step could revive it), nor
settled. -/
def Dead (lease : Quint.Map Int String) (s : Int) : Prop :=
  Quint.Map.get lease s ≠ "live" ∧ Quint.Map.get lease s ≠ "settled" ∧ Quint.Map.get lease s ≠ "expired"

/-- What a hello_ok says: the ids it returns as stored are stored, and a session missing from the live leases
is gone. -/
def SyncOK (S : Quint.Set Int) (st : Quint.Map Int (Quint.Set Int)) (lv : Quint.Set Int)
    (C : Quint.Map Int (List Item)) (lease : Quint.Map Int String) (lle : Quint.Map Int Bool) : Prop :=
  (∀ s ∈ S, ∀ x ∈ Quint.Map.get st s, ∃ c ∈ Quint.Map.get C s, c.id = x) ∧ ∀ s ∈ S, s ∉ lv → Gone lease lle s

def ReplyOK (S : Quint.Set Int) (C : Quint.Map Int (List Item)) (lease : Quint.Map Int String)
    (lle : Quint.Map Int Bool) (r : Reply) : Prop :=
  (r.tag = "ack" → ∀ x ∈ r.ids, ∃ c ∈ Quint.Map.get C r.s, c.id = x) ∧
  (r.tag = "hello_ok" → SyncOK S r.stored r.live C lease lle) ∧
  (r.tag = "nack" → r.s ∈ S → Gone lease lle r.s) ∧
  (r.tag = "cancel" → r.s ∈ S → Quint.Map.get lle r.s = true)

def Grow (S : Quint.Set Int) (C : Quint.Map Int (List Item)) (lease : Quint.Map Int String) (lle : Quint.Map Int Bool)
    (C' : Quint.Map Int (List Item)) (lease' : Quint.Map Int String) (lle' : Quint.Map Int Bool) : Prop :=
  (∀ k, Quint.Map.get C k <+: Quint.Map.get C' k) ∧
  (∀ s ∈ S, Quint.Map.get lle s = true → Quint.Map.get lle' s = true) ∧
  (∀ s ∈ S, Gone lease lle s → Gone lease' lle' s)

theorem Grow.refl {S C lease lle} : Grow S C lease lle C lease lle :=
  ⟨fun _ => List.prefix_refl _, fun _ _ h => h, fun _ _ h => h⟩

/-- info: 'props.Grow.refl' depends on axioms: [propext, Classical.choice, Quot.sound] -/
#guard_msgs in
#print axioms Grow.refl

theorem SyncOK.grow {S st lv C lease lle C' lease' lle'} (h : SyncOK S st lv C lease lle)
    (g : Grow S C lease lle C' lease' lle') : SyncOK S st lv C' lease' lle' :=
  ⟨fun s hs x hx => by
      obtain ⟨c, hc, he⟩ := h.1 s hs x hx
      exact ⟨c, (g.1 s).subset hc, he⟩,
    fun s hs hl => g.2.2 s hs (h.2 s hs hl)⟩

/-- info: 'props.SyncOK.grow' depends on axioms: [propext, Classical.choice, Quot.sound] -/
#guard_msgs in
#print axioms SyncOK.grow

theorem ReplyOK.grow {S C lease lle C' lease' lle' r} (h : ReplyOK S C lease lle r)
    (g : Grow S C lease lle C' lease' lle') : ReplyOK S C' lease' lle' r :=
  ⟨fun t x hx => by
      obtain ⟨c, hc, he⟩ := h.1 t x hx
      exact ⟨c, (g.1 _).subset hc, he⟩,
    fun t => (h.2.1 t).grow g, fun t hs => g.2.2 _ hs (h.2.2.1 t hs), fun t hs => g.2.1 _ hs (h.2.2.2 t hs)⟩

/-- info: 'props.ReplyOK.grow' depends on axioms: [propext, Classical.choice, Quot.sound] -/
#guard_msgs in
#print axioms ReplyOK.grow

theorem ReplyOK.ack {S C lease lle} {x : Int} {ids : Quint.Set Int}
    (h : ∀ y ∈ ids, ∃ c ∈ Quint.Map.get C x, c.id = y) : ReplyOK S C lease lle («model::ackReply» x ids) :=
  ⟨fun _ => h, fun h => by simp [«model::ackReply»] at h, fun h => by simp [«model::ackReply»] at h,
    fun h => by simp [«model::ackReply»] at h⟩

/-- info: 'props.ReplyOK.ack' depends on axioms: [propext, Classical.choice, Quot.sound] -/
#guard_msgs in
#print axioms ReplyOK.ack

theorem ReplyOK.nack {S C lease lle} {x : Int} {reason : String} (h : x ∈ S → Gone lease lle x) :
    ReplyOK S C lease lle («model::nackReply» x reason) :=
  ⟨fun h => by simp [«model::nackReply»] at h, fun h => by simp [«model::nackReply»] at h, fun _ => h,
    fun h => by simp [«model::nackReply»] at h⟩

/-- info: 'props.ReplyOK.nack' depends on axioms: [propext, Classical.choice, Quot.sound] -/
#guard_msgs in
#print axioms ReplyOK.nack

theorem ReplyOK.cancel {S C lease lle} {x : Int} (h : x ∈ S → Quint.Map.get lle x = true) :
    ReplyOK S C lease lle («model::cancelReply» x) :=
  ⟨fun h => by simp [«model::cancelReply»] at h, fun h => by simp [«model::cancelReply»] at h,
    fun h => by simp [«model::cancelReply»] at h, fun _ => h⟩

/-- info: 'props.ReplyOK.cancel' depends on axioms: [propext, Classical.choice, Quot.sound] -/
#guard_msgs in
#print axioms ReplyOK.cancel

structure InvB (S : Quint.Set Int) (phase : String) (st : Quint.Map Int (Quint.Set Int)) (lv : Quint.Set Int)
    (toW : List Reply) (C : Quint.Map Int (List Item)) (lease : Quint.Map Int String) (lle : Quint.Map Int Bool) :
    Prop where
  replies : ∀ r ∈ toW, ReplyOK S C lease lle r
  sync : phase = "sync" → SyncOK S st lv C lease lle

theorem InvB.mono {S ph st lv w C lease lle ph' st' lv' w' C' lease' lle'}
    (h : InvB S ph st lv w C lease lle)
    (hw : ∀ r ∈ w', r ∈ w ∨ ReplyOK S C' lease' lle' r)
    (hph : ph' = "sync" → SyncOK S st' lv' C' lease' lle')
    (g : Grow S C lease lle C' lease' lle') : InvB S ph' st' lv' w' C' lease' lle' :=
  { replies := fun r hr => by
      rcases hw r hr with h' | h'
      · exact (h.replies r h').grow g
      · exact h'
    sync := hph }

/-- info: 'props.InvB.mono' depends on axioms: [propext, Classical.choice, Quot.sound] -/
#guard_msgs in
#print axioms InvB.mono

theorem InvB.nil {S ph st lv C lease lle} (hph : ph ≠ "sync") : InvB S ph st lv [] C lease lle :=
  { replies := by simp, sync := fun h => absurd h hph }

/-- info: 'props.InvB.nil' depends on axioms: [propext, Classical.choice, Quot.sound] -/
#guard_msgs in
#print axioms InvB.nil

theorem InvB.sub {S ph st lv w C lease lle w'} (h : InvB S ph st lv w C lease lle)
    (hw : ∀ r ∈ w', r ∈ w) : InvB S ph st lv w' C lease lle :=
  h.mono (fun r hr => Or.inl (hw r hr)) (fun hp => (h.sync hp).grow Grow.refl) Grow.refl

/-- info: 'props.InvB.sub' depends on axioms: [propext, Classical.choice, Quot.sound] -/
#guard_msgs in
#print axioms InvB.sub

structure InvA (S : Quint.Set Int) (w : WorkerDb) (cp : ControlDb) (E : Quint.Map Int (List Item))
    (lle ial : Quint.Map Int Bool) (idr : Quint.Map Int (Quint.Set Int)) : Prop where
  nodup : ∀ s ∈ S, ((Quint.Map.get E s).map (·.id)).Nodup
  resLast : ∀ s ∈ S, ResLast (Quint.Map.get E s)
  runNoRes : ∀ s ∈ S, (Quint.Map.get w.sess s).state = "running" → ∀ e ∈ Quint.Map.get E s, e.typ ≠ "result"
  pre : ∀ s ∈ S, Quint.Map.get cp.events s <+: Quint.Map.get E s
  outbox : ∀ s ∈ S, List.Sublist (Quint.Map.get w.outbox s) (Quint.Map.get E s)
  lost : ∀ s ∈ S, Quint.Map.get cp.lease s ≠ "live" → Quint.Map.get cp.lease s ≠ "settled" →
    Quint.Map.get lle s = true
  settled : ∀ s ∈ S, Quint.Map.get cp.lease s = "settled" →
    Quint.Map.get cp.events s = Quint.Map.get E s ∧ (Quint.Map.get w.sess s).state ≠ "running"
  status : ∀ s ∈ S, (Quint.Map.get cp.lease s = "live" ∨ Quint.Map.get cp.lease s = "expired") →
    Quint.Map.get cp.status s = "running"
  c13 : ∀ s ∈ S, ∀ e ∈ Quint.Map.get E s, e ∈ Quint.Map.get w.outbox s ∨ e ∈ Quint.Map.get cp.events s ∨
    ((Quint.Map.get w.sess s).state = "interrupted" ∧ Quint.Map.get ial s = true ∧ e.id ∈ Quint.Map.get idr s)

structure InvC (S : Quint.Set Int) (d : Daemon) (toCp : List Frame) (cp : ControlDb) (w : WorkerDb)
    (E : Quint.Map Int (List Item)) : Prop where
  upDown : d.up = false → d.conn.phase = "down"
  noEv : d.conn.phase ≠ "ready" → ∀ f ∈ toCp, f.tag ≠ "events"
  sentIn : ∀ s ∈ S, ∀ x ∈ (Quint.Map.get d.pumps s).sent, ∃ e ∈ Quint.Map.get E s, e.id = x
  chain : ∀ s ∈ S, ¬ Dead cp.lease s → Chain (Quint.Map.get E s) (Quint.Map.get cp.events s) (fr toCp s)
  w : ∀ s ∈ S, ¬ Dead cp.lease s → d.conn.phase = "ready" → (Quint.Map.get w.sess s).state ≠ "interrupted" →
    ∀ e ∈ Quint.Map.get E s, e ∉ reach (Quint.Map.get cp.events s) (fr toCp s) →
      e ∈ Quint.Map.get w.outbox s ∧ e.id ∉ (Quint.Map.get d.pumps s).sent

theorem mem_setBy_append {E : Quint.Map Int (List Item)} {x k : Int} {l : List Item} {e : Item}
    (h : e ∈ Quint.Map.get E k) : e ∈ Quint.Map.get (Quint.Map.setBy E x (fun ob => ob ++ l)) k := by
  rw [Quint.Map.get_setBy]
  split
  · rename_i hxk; subst hxk; exact List.mem_append_left _ h
  · exact h

/-- info: 'props.mem_setBy_append' depends on axioms: [propext, Classical.choice, Quot.sound] -/
#guard_msgs in
#print axioms mem_setBy_append

theorem InvA.enqueue {S w cp E lle ial idr} (h : InvA S w cp E lle ial idr) {x : Int} (hx : x ∈ S)
    (hrun : (Quint.Map.get w.sess x).state = "running") (it : Item)
    (hfresh : ∀ e ∈ Quint.Map.get E x, e.id ≠ it.id) (sess' : Quint.Map Int WSess)
    (hs1 : ∀ s, x ≠ s → Quint.Map.get sess' s = Quint.Map.get w.sess s)
    (hs3 : (Quint.Map.get sess' x).state = "running" → it.typ ≠ "result") :
    InvA S { outbox := Quint.Map.setBy w.outbox x (fun ob => ob ++ [it]), sess := sess' } cp
      (Quint.Map.setBy E x (fun ob => ob ++ [it])) lle ial idr := by
  have hnot : Quint.Map.get cp.lease x ≠ "settled" := fun hs => (h.settled x hx hs).2 hrun
  constructor
  · intro s hs
    by_cases hxs : x = s
    · subst hxs; simp only [Quint.Map.get_setBy_self, List.map_append, List.map_cons, List.map_nil]
      rw [List.nodup_append]
      refine ⟨h.nodup x hs, by simp, ?_⟩
      intro a ha b hb; simp at hb; subst hb
      obtain ⟨e, he, rfl⟩ := List.mem_map.mp ha
      exact hfresh e he
    · simp only [Quint.Map.get_setBy_of_ne _ hxs]; exact h.nodup s hs
  · intro s hs
    by_cases hxs : x = s
    · subst hxs; simp only [Quint.Map.get_setBy_self]; exact ResLast.append (h.runNoRes x hs hrun) it
    · simp only [Quint.Map.get_setBy_of_ne _ hxs]; exact h.resLast s hs
  · intro s hs hr e he
    by_cases hxs : x = s
    · subst hxs
      simp only [Quint.Map.get_setBy_self, List.mem_append, List.mem_singleton] at he
      rcases he with he | rfl
      · exact h.runNoRes x hs hrun e he
      · exact hs3 hr
    · simp only [Quint.Map.get_setBy_of_ne _ hxs] at he; rw [hs1 s hxs] at hr; exact h.runNoRes s hs hr e he
  · intro s hs
    by_cases hxs : x = s
    · subst hxs; simp only [Quint.Map.get_setBy_self]; exact (h.pre x hs).trans (List.prefix_append _ _)
    · simp only [Quint.Map.get_setBy_of_ne _ hxs]; exact h.pre s hs
  · intro s hs
    by_cases hxs : x = s
    · subst hxs; simp only [Quint.Map.get_setBy_self]; exact (h.outbox x hs).append (List.Sublist.refl _)
    · simp only [Quint.Map.get_setBy_of_ne _ hxs]; exact h.outbox s hs
  · exact h.lost
  · intro s hs hls
    by_cases hxs : x = s
    · subst hxs; exact absurd hls hnot
    · simp only [Quint.Map.get_setBy_of_ne _ hxs]; rw [hs1 s hxs]; exact h.settled s hs hls
  · exact h.status
  · intro s hs e he
    by_cases hxs : x = s
    · subst hxs
      simp only [Quint.Map.get_setBy_self, List.mem_append, List.mem_singleton] at he ⊢
      rcases he with he | rfl
      · rcases h.c13 x hs e he with h1 | h1 | h1
        · exact Or.inl (Or.inl h1)
        · exact Or.inr (Or.inl h1)
        · rw [hrun] at h1; simp at h1
      · exact Or.inl (Or.inr rfl)
    · simp only [Quint.Map.get_setBy_of_ne _ hxs] at he ⊢; rw [hs1 s hxs]; exact h.c13 s hs e he

/-- info: 'props.InvA.enqueue' depends on axioms: [propext, Classical.choice, Quot.sound] -/
#guard_msgs in
#print axioms InvA.enqueue

theorem InvA.delete {S w cp E lle ial idr} (h : InvA S w cp E lle ial idr) (x : Int) (ids : Quint.Set Int)
    (hids : x ∈ S → ∀ y ∈ ids, ∃ c ∈ Quint.Map.get cp.events x, c.id = y) :
    InvA S { outbox := Quint.Map.put w.outbox x («model::ackOutbox» (Quint.Map.get w.outbox x) ids),
             sess := Quint.Map.put w.sess x («model::ackSess» (Quint.Map.get w.sess x) (Quint.Map.get w.outbox x) ids) }
      cp E lle ial idr := by
  have hst := ackSess_state (Quint.Map.get w.sess x) (Quint.Map.get w.outbox x) ids
  constructor
  · exact h.nodup
  · exact h.resLast
  · intro s hs hr
    by_cases hxs : x = s
    · subst hxs; simp only [Quint.Map.get_put_self] at hr
      rcases hst with h1 | h1
      · rw [h1] at hr; exact h.runNoRes x hs hr
      · rw [h1.1] at hr; simp at hr
    · simp only [Quint.Map.get_put_of_ne _ hxs] at hr; exact h.runNoRes s hs hr
  · exact h.pre
  · intro s hs
    by_cases hxs : x = s
    · subst hxs; simp only [Quint.Map.get_put_self]; exact (ackOutbox_sub _ _).trans (h.outbox x hs)
    · simp only [Quint.Map.get_put_of_ne _ hxs]; exact h.outbox s hs
  · exact h.lost
  · intro s hs hls
    by_cases hxs : x = s
    · subst hxs; simp only [Quint.Map.get_put_self]
      refine ⟨(h.settled x hs hls).1, ?_⟩
      rcases hst with h1 | h1
      · rw [h1]; exact (h.settled x hs hls).2
      · rw [h1.1]; simp
    · simp only [Quint.Map.get_put_of_ne _ hxs]; exact h.settled s hs hls
  · exact h.status
  · intro s hs e he
    by_cases hxs : x = s
    · subst hxs
      simp only [Quint.Map.get_put_self, mem_ackOutbox]
      rcases h.c13 x hs e he with h1 | h1 | h1
      · by_cases hk : e.id ∈ ids
        · obtain ⟨c, hc, hce⟩ := hids hs e.id hk
          have := id_inj (h.nodup x hs) ((h.pre x hs).subset hc) he hce
          exact Or.inr (Or.inl (this ▸ hc))
        · exact Or.inl ⟨h1, hk⟩
      · exact Or.inr (Or.inl h1)
      · refine Or.inr (Or.inr ⟨?_, h1.2⟩)
        rcases hst with h2 | h2
        · rw [h2]; exact h1.1
        · exact absurd h1.1 h2.2.2
    · simp only [Quint.Map.get_put_of_ne _ hxs]; exact h.c13 s hs e he

/-- info: 'props.InvA.delete' depends on axioms: [propext, Classical.choice, Quot.sound] -/
#guard_msgs in
#print axioms InvA.delete

theorem InvA.interrupt {S w cp E lle ial idr} (h : InvA S w cp E lle ial idr) (x : Int)
    (hgone : x ∈ S → Gone cp.lease lle x)
    (hnot : (Quint.Map.get w.sess x).state ≠ "interrupted") (ob : List Item)
    (hob : x ∈ S → ∀ e ∈ Quint.Map.get w.outbox x, e ∈ ob ∨ e ∈ Quint.Map.get cp.events x) :
    InvA S { outbox := Quint.Map.put w.outbox x [], sess := Quint.Map.put w.sess x { state := "interrupted" } } cp E lle
      (Quint.Map.put ial x (Quint.Map.get lle x)) (Quint.Map.put idr x («model::idsOf» ob)) := by
  constructor
  · exact h.nodup
  · exact h.resLast
  · intro s hs hr
    by_cases hxs : x = s
    · subst hxs; simp at hr
    · simp only [Quint.Map.get_put_of_ne _ hxs] at hr; exact h.runNoRes s hs hr
  · exact h.pre
  · intro s hs
    by_cases hxs : x = s
    · subst hxs; simp
    · simp only [Quint.Map.get_put_of_ne _ hxs]; exact h.outbox s hs
  · exact h.lost
  · intro s hs hls
    by_cases hxs : x = s
    · subst hxs; simp only [Quint.Map.get_put_self]; exact ⟨(h.settled x hs hls).1, by simp⟩
    · simp only [Quint.Map.get_put_of_ne _ hxs]; exact h.settled s hs hls
  · exact h.status
  · intro s hs e he
    by_cases hxs : x = s
    · subst hxs
      simp only [Quint.Map.get_put_self]
      rcases h.c13 x hs e he with h1 | h1 | h1
      · rcases hob hs e h1 with h2 | h2
        · rcases hgone hs with h3 | h3
          · exact Or.inr (Or.inr ⟨by simp, h3, (mem_idsOf _ _).mpr ⟨e, h2, rfl⟩⟩)
          · have heq := (h.settled x hs h3).1
            exact Or.inr (Or.inl (heq ▸ he))
        · exact Or.inr (Or.inl h2)
      · exact Or.inr (Or.inl h1)
      · exact absurd h1.1 hnot
    · simp only [Quint.Map.get_put_of_ne _ hxs]; exact h.c13 s hs e he

/-- info: 'props.InvA.interrupt' depends on axioms: [propext, Classical.choice, Quot.sound] -/
#guard_msgs in
#print axioms InvA.interrupt

theorem InvA.ingest {S w cp E lle ial idr} (h : InvA S w cp E lle ial idr) (x : Int) (u : List Item)
    (hpre : x ∈ S → Quint.Map.get cp.events x ++ u <+: Quint.Map.get E x)
    (hlive : Quint.Map.get cp.lease x = "live") :
    InvA S w { events := Quint.Map.put cp.events x (Quint.Map.get cp.events x ++ u),
               lease := if «model::hasResult» u = true then Quint.Map.put cp.lease x "settled" else cp.lease,
               status := if «model::hasResult» u = true then Quint.Map.put cp.status x "completed"
                 else cp.status } E lle ial idr := by
  constructor
  · exact h.nodup
  · exact h.resLast
  · exact h.runNoRes
  · intro s hs
    by_cases hxs : x = s
    · subst hxs; simp only [Quint.Map.get_put_self]; exact hpre hs
    · simp only [Quint.Map.get_put_of_ne _ hxs]; exact h.pre s hs
  · exact h.outbox
  · intro s hs hl1 hl2
    by_cases hr : «model::hasResult» u = true
    · simp only [hr, ↓reduceIte] at hl1 hl2 ⊢
      by_cases hxs : x = s
      · subst hxs; simp at hl2
      · simp only [Quint.Map.get_put_of_ne _ hxs] at hl1 hl2; exact h.lost s hs hl1 hl2
    · simp only [hr, Bool.false_eq_true, ↓reduceIte] at hl1 hl2 ⊢; exact h.lost s hs hl1 hl2
  · intro s hs hls
    by_cases hr : «model::hasResult» u = true
    · simp only [hr, ↓reduceIte] at hls
      by_cases hxs : x = s
      · subst hxs
        obtain ⟨e, he, hty⟩ := (hasResult_iff u).mp hr
        have hp := hpre hs
        have hm : e ∈ Quint.Map.get cp.events x ++ u := List.mem_append_right _ he
        have heq := (h.resLast x hs).prefix_eq hp hm hty
        simp only [Quint.Map.get_put_self]
        exact ⟨heq, fun hrun => h.runNoRes x hs hrun e (hp.subset hm) hty⟩
      · simp only [Quint.Map.get_put_of_ne _ hxs] at hls ⊢; exact h.settled s hs hls
    · simp only [hr, Bool.false_eq_true, ↓reduceIte] at hls
      by_cases hxs : x = s
      · subst hxs; rw [hlive] at hls; simp at hls
      · simp only [Quint.Map.get_put_of_ne _ hxs]; exact h.settled s hs hls
  · intro s hs hl
    by_cases hr : «model::hasResult» u = true
    · simp only [hr, ↓reduceIte] at hl ⊢
      by_cases hxs : x = s
      · subst hxs; simp at hl
      · simp only [Quint.Map.get_put_of_ne _ hxs] at hl ⊢; exact h.status s hs hl
    · simp only [hr, Bool.false_eq_true, ↓reduceIte] at hl ⊢; exact h.status s hs hl
  · intro s hs e he
    by_cases hxs : x = s
    · subst hxs
      simp only [Quint.Map.get_put_self, List.mem_append]
      rcases h.c13 x hs e he with h1 | h1 | h1
      · exact Or.inl h1
      · exact Or.inr (Or.inl (Or.inl h1))
      · exact Or.inr (Or.inr h1)
    · simp only [Quint.Map.get_put_of_ne _ hxs]; exact h.c13 s hs e he

/-- info: 'props.InvA.ingest' depends on axioms: [propext, Classical.choice, Quot.sound] -/
#guard_msgs in
#print axioms InvA.ingest

theorem InvA.lease {S w cp E lle ial idr} (h : InvA S w cp E lle ial idr) (x : Int) (v : String)
    (stt : Quint.Map Int String) (lle' : Quint.Map Int Bool)
    (hv : v ≠ "settled")
    (hmono : ∀ s, Quint.Map.get lle s = true → Quint.Map.get lle' s = true)
    (hx : x ∈ S → v ≠ "live" → Quint.Map.get lle' x = true)
    (hst : ∀ s ∈ S, (Quint.Map.get (Quint.Map.put cp.lease x v) s = "live" ∨
        Quint.Map.get (Quint.Map.put cp.lease x v) s = "expired") → Quint.Map.get stt s = "running") :
    InvA S w { events := cp.events, lease := Quint.Map.put cp.lease x v, status := stt } E lle' ial idr := by
  constructor
  · exact h.nodup
  · exact h.resLast
  · exact h.runNoRes
  · exact h.pre
  · exact h.outbox
  · intro s hs hl1 hl2
    by_cases hxs : x = s
    · subst hxs; simp only [Quint.Map.get_put_self] at hl1; exact hx hs hl1
    · simp only [Quint.Map.get_put_of_ne _ hxs] at hl1 hl2; exact hmono s (h.lost s hs hl1 hl2)
  · intro s hs hls
    by_cases hxs : x = s
    · subst hxs; simp only [Quint.Map.get_put_self] at hls; exact absurd hls hv
    · simp only [Quint.Map.get_put_of_ne _ hxs] at hls; exact h.settled s hs hls
  · exact hst
  · exact h.c13

/-- info: 'props.InvA.lease' depends on axioms: [propext, Classical.choice, Quot.sound] -/
#guard_msgs in
#print axioms InvA.lease

theorem Grow.lease {S C lease lle lle'} (x : Int) (v : String)
    (hl : ∀ t ∈ S, Quint.Map.get lle t = true → Quint.Map.get lle' t = true)
    (hx : x ∈ S → Gone lease lle x → Gone (Quint.Map.put lease x v) lle' x) :
    Grow S C lease lle C (Quint.Map.put lease x v) lle' := by
  refine ⟨fun _ => List.prefix_refl _, hl, fun t ht hg => ?_⟩
  by_cases hxt : x = t
  · subst hxt; exact hx ht hg
  · rcases hg with h1 | h1
    · exact Or.inl (hl t ht h1)
    · exact Or.inr (by rw [Quint.Map.get_put_of_ne _ hxt]; exact h1)

/-- info: 'props.Grow.lease' depends on axioms: [propext, Classical.choice, Quot.sound] -/
#guard_msgs in
#print axioms Grow.lease

theorem Grow.ingest {S C lease lle} (x : Int) (u : List Item) (b : Bool) :
    Grow S C lease lle (Quint.Map.put C x (Quint.Map.get C x ++ u))
      (if b = true then Quint.Map.put lease x "settled" else lease) lle := by
  refine ⟨fun k => ?_, fun _ _ h => h, fun t ht hg => ?_⟩
  · rw [Quint.Map.get_put]
    split
    · rename_i h; subst h; exact List.prefix_append _ _
    · exact List.prefix_refl _
  · rcases hg with h1 | h1
    · exact Or.inl h1
    · right
      by_cases hb : b = true
      · simp only [hb, ↓reduceIte, Quint.Map.get_put]; split <;> simp_all
      · simp only [hb, Bool.false_eq_true, ↓reduceIte]; exact h1

/-- info: 'props.Grow.ingest' depends on axioms: [propext, Classical.choice, Quot.sound] -/
#guard_msgs in
#print axioms Grow.ingest

theorem get_put_true_mono {m : Quint.Map Int Bool} {x t : Int} (h : Quint.Map.get m t = true) :
    Quint.Map.get (Quint.Map.put m x true) t = true := by
  rw [Quint.Map.get_put]; split <;> simp_all

/-- info: 'props.get_put_true_mono' depends on axioms: [propext, Classical.choice, Quot.sound] -/
#guard_msgs in
#print axioms get_put_true_mono

/-- InvC after a step that changes only what each condition allows. -/
theorem InvC.of {S d toCp cp w E d' toCp' cp' w'} (h : InvC S d toCp cp w E)
    (hup : d'.up = false → d'.conn.phase = "down")
    (hno : d'.conn.phase ≠ "ready" → ∀ f ∈ toCp', f.tag ≠ "events")
    (hsent : ∀ s ∈ S, ∀ x ∈ (Quint.Map.get d'.pumps s).sent, x ∈ (Quint.Map.get d.pumps s).sent)
    (hev : cp'.events = cp.events) (hfr : ∀ s ∈ S, fr toCp' s = fr toCp s)
    (hdead : ∀ s ∈ S, ¬ Dead cp'.lease s → ¬ Dead cp.lease s)
    (hw : ∀ s ∈ S, ¬ Dead cp'.lease s → d'.conn.phase = "ready" → (Quint.Map.get w'.sess s).state ≠ "interrupted" →
      d.conn.phase = "ready" ∧ (Quint.Map.get w.sess s).state ≠ "interrupted" ∧
      ∀ e ∈ Quint.Map.get E s, e ∉ reach (Quint.Map.get cp.events s) (fr toCp s) →
        e ∈ Quint.Map.get w.outbox s ∧ e.id ∉ (Quint.Map.get d.pumps s).sent →
        e ∈ Quint.Map.get w'.outbox s ∧ e.id ∉ (Quint.Map.get d'.pumps s).sent) :
    InvC S d' toCp' cp' w' E := by
  constructor
  · exact hup
  · exact hno
  · intro s hs x hx; exact h.sentIn s hs x (hsent s hs x hx)
  · intro s hs hd; rw [hev, hfr s hs]; exact h.chain s hs (hdead s hs hd)
  · intro s hs hd hph hint e he hr
    rw [hev, hfr s hs] at hr
    obtain ⟨h1, h2, h3⟩ := hw s hs hd hph hint
    exact h3 e he hr (h.w s hs (hdead s hs hd) h1 h2 e he hr)

/-- info: 'props.InvC.of' depends on axioms: [propext, Classical.choice, Quot.sound] -/
#guard_msgs in
#print axioms InvC.of

/-- InvC once the connection is closed: nothing in flight, the connection down. -/
theorem InvC.closed {S d toCp cp w E d'} (h : InvC S d toCp cp w E) (hph : d'.conn.phase = "down")
    (hsent : d'.pumps = d.pumps) : InvC S d' [] cp w E := by
  constructor
  · intro _; exact hph
  · intro _ f hf; simp at hf
  · intro s hs x hx; rw [hsent] at hx; exact h.sentIn s hs x hx
  · intro s _ _; simp [fr, Chain]
  · intro s _ _ hr; rw [hph] at hr; simp at hr

/-- info: 'props.InvC.closed' depends on axioms: [propext, Classical.choice, Quot.sound] -/
#guard_msgs in
#print axioms InvC.closed

def Inv {SESSIONS EVENT_IDS PAYLOADS : Std.ExtTreeSet Int compare}
    {BATCH MAX_INFLIGHT CHAN_CAP DISCONNECTS CRASHES LOSSES LEASE_EVENTS : Int}
    (st : State (FieldAbstractType SESSIONS EVENT_IDS PAYLOADS BATCH MAX_INFLIGHT CHAN_CAP DISCONNECTS CRASHES
      LOSSES LEASE_EVENTS)) : Prop :=
  InvA SESSIONS st.w st.cp st.g.enqueued st.g.leaseLostEver st.g.interruptAfterLoss st.g.interruptDropped ∧
  InvB SESSIONS st.d.conn.phase st.d.conn.stored st.d.conn.live st.net.toW st.cp.events st.cp.lease
    st.g.leaseLostEver ∧
  InvC SESSIONS st.d st.net.toCp st.cp st.w st.g.enqueued

theorem inv_init {SESSIONS EVENT_IDS PAYLOADS : Std.ExtTreeSet Int compare}
    {BATCH MAX_INFLIGHT CHAN_CAP DISCONNECTS CRASHES LOSSES LEASE_EVENTS : Int}
    {th : Theory SESSIONS EVENT_IDS PAYLOADS BATCH MAX_INFLIGHT CHAN_CAP DISCONNECTS CRASHES LOSSES LEASE_EVENTS}
    {st} (h : Initial th st) : Inv st := by
  cases h
  refine ⟨?_, InvB.nil (by simp [«model::DOWN»]), ?_⟩
  · constructor <;> intro s hs <;> simp [hs, ResLast]
  · constructor
    · simp
    · simp [«model::NO_NET»]
    · intro s hs; simp [hs]
    · intro s hs _; simp [hs, «model::NO_NET», fr, Chain]
    · intro s hs _ h; simp [«model::DOWN»] at h

/-- info: 'props.inv_init' depends on axioms: [propext, Classical.choice, Quot.sound] -/
#guard_msgs in
#print axioms inv_init

theorem fr_noev {toCp : List Frame} (h : ∀ f ∈ toCp, f.tag ≠ "events") (s : Int) : fr toCp s = [] := by
  unfold fr
  rw [List.filter_eq_nil_iff.mpr]
  · rfl
  · intro f hf; simp [h f hf]

/-- info: 'props.fr_noev' depends on axioms: [propext, Classical.choice, Quot.sound] -/
#guard_msgs in
#print axioms fr_noev

theorem fr_head {toCp : List Frame} (h : Quint.List.length toCp > 0) (s : Int) :
    fr toCp s = if (Quint.List.head toCp).tag = "events" ∧ (Quint.List.head toCp).s = s then
      (Quint.List.head toCp).items :: fr (Quint.List.tail toCp) s else fr (Quint.List.tail toCp) s := by
  conv => lhs; rw [eq_head_tail h]
  exact fr_cons _ _ _

/-- info: 'props.fr_head' depends on axioms: [propext, Classical.choice, Quot.sound] -/
#guard_msgs in
#print axioms fr_head

theorem dead_put_ne {lease : Quint.Map Int String} {x s : Int} {v : String} (h : x ≠ s) :
    Dead (Quint.Map.put lease x v) s ↔ Dead lease s := by
  simp [Dead, Quint.Map.get_put_of_ne _ h]

/-- info: 'props.dead_put_ne' depends on axioms: [propext, Classical.choice, Quot.sound] -/
#guard_msgs in
#print axioms dead_put_ne

theorem InvC.enqueue {S d toCp cp w E} (h : InvC S d toCp cp w E) {x : Int} (hx : x ∈ S)
    (hrun : (Quint.Map.get w.sess x).state = "running") (it : Item)
    (hfresh : ∀ e ∈ Quint.Map.get E x, e.id ≠ it.id) (sess' : Quint.Map Int WSess)
    (hs1 : ∀ s, x ≠ s → Quint.Map.get sess' s = Quint.Map.get w.sess s) :
    InvC S d toCp cp { outbox := Quint.Map.setBy w.outbox x (fun ob => ob ++ [it]), sess := sess' }
      (Quint.Map.setBy E x (fun ob => ob ++ [it])) := by
  constructor
  · exact h.upDown
  · exact h.noEv
  · intro s hs y hy
    obtain ⟨e, he, hey⟩ := h.sentIn s hs y hy
    exact ⟨e, mem_setBy_append he, hey⟩
  · intro s hs hd
    by_cases hxs : x = s
    · subst hxs; simp only [Quint.Map.get_setBy_self]; exact chain_extend it (h.chain x hs hd)
    · simp only [Quint.Map.get_setBy_of_ne _ hxs]; exact h.chain s hs hd
  · intro s hs hd hph hint e he hr
    by_cases hxs : x = s
    · subst hxs
      simp only [Quint.Map.get_setBy_self, List.mem_append, List.mem_singleton] at he ⊢
      rcases he with he | rfl
      · have := h.w x hs hd hph (by rw [hrun]; decide) e he hr
        exact ⟨Or.inl this.1, this.2⟩
      · refine ⟨Or.inr rfl, fun hm => ?_⟩
        obtain ⟨e', he', hid⟩ := h.sentIn x hs _ hm
        exact hfresh e' he' hid
    · simp only [Quint.Map.get_setBy_of_ne _ hxs] at he hr ⊢
      rw [hs1 s hxs] at hint
      exact h.w s hs hd hph hint e he hr

/-- info: 'props.InvC.enqueue' depends on axioms: [propext, Classical.choice, Quot.sound] -/
#guard_msgs in
#print axioms InvC.enqueue

theorem InvC.sameD {S d toCp cp w E d'} (h : InvC S d toCp cp w E) (hu : d'.up = d.up) (hc : d'.conn = d.conn)
    (hp : d'.pumps = d.pumps) : InvC S d' toCp cp w E :=
  h.of (by rw [hu, hc]; exact h.upDown) (by rw [hc]; exact h.noEv) (fun _ _ _ hx => by rw [hp] at hx; exact hx) rfl
    (fun _ _ => rfl) (fun _ _ h => h) (fun _ _ _ h' hint => ⟨by rw [hc] at h'; exact h', hint, fun _ _ _ h2 => by rw [hp]; exact h2⟩)

/-- info: 'props.InvC.sameD' depends on axioms: [propext, Classical.choice, Quot.sound] -/
#guard_msgs in
#print axioms InvC.sameD

/-- InvC after the control plane consumed a batch whose session is now dead (or of another session). -/
theorem InvC.dropHead {S d toCp cp w E cp'} (h : InvC S d toCp cp w E) (hlen : Quint.List.length toCp > 0)
    (hev : ∀ s ∈ S, ¬ Dead cp'.lease s → Quint.Map.get cp'.events s = Quint.Map.get cp.events s)
    (hd : ∀ s ∈ S, ¬ Dead cp'.lease s →
      ¬ Dead cp.lease s ∧ ¬ ((Quint.List.head toCp).tag = "events" ∧ (Quint.List.head toCp).s = s)) :
    InvC S d (Quint.List.tail toCp) cp' w E := by
  constructor
  · exact h.upDown
  · intro hp f hf; exact h.noEv hp f (mem_of_mem_tail' hf)
  · exact h.sentIn
  · intro s hs hdd
    obtain ⟨h1, h2⟩ := hd s hs hdd
    have := h.chain s hs h1
    rw [fr_head hlen s, if_neg h2] at this
    rw [hev s hs hdd]; exact this
  · intro s hs hdd hph hint e he hr
    obtain ⟨h1, h2⟩ := hd s hs hdd
    rw [hev s hs hdd] at hr
    apply h.w s hs h1 hph hint e he
    rw [fr_head hlen s, if_neg h2]; exact hr

/-- info: 'props.InvC.dropHead' depends on axioms: [propext, Classical.choice, Quot.sound] -/
#guard_msgs in
#print axioms InvC.dropHead

/-- The ghost updates that no invariant reads, the connection that is down and the empty network. -/
macro "norm_ghost" : tactic => `(tactic| simp only [Inv, confirmIf_enqueued, confirmIf_leaseLostEver,
  confirmIf_interruptAfterLoss, confirmIf_interruptDropped, recordLostAcks_enqueued, recordLostAcks_leaseLostEver,
  recordLostAcks_interruptAfterLoss, recordLostAcks_interruptDropped, recordLossInterrupt_enqueued,
  recordLossInterrupt_leaseLostEver, recordLossInterrupt_interruptAfterLoss, recordLossInterrupt_interruptDropped,
  «model::DOWN», «model::NO_NET»])

theorem not_interrupted_of_ack {ws : WSess} {ob : List Item} {ids : Quint.Set Int}
    (h : («model::ackSess» ws ob ids).state ≠ "interrupted") : ws.state ≠ "interrupted" := by
  rcases ackSess_state ws ob ids with h1 | h1
  · rwa [h1] at h
  · exact h1.2.2

/-- info: 'props.not_interrupted_of_ack' depends on axioms: [propext, Classical.choice, Quot.sound] -/
#guard_msgs in
#print axioms not_interrupted_of_ack

theorem inv_step {SESSIONS EVENT_IDS PAYLOADS : Std.ExtTreeSet Int compare}
    {BATCH MAX_INFLIGHT CHAN_CAP DISCONNECTS CRASHES LOSSES LEASE_EVENTS : Int}
    {th : Theory SESSIONS EVENT_IDS PAYLOADS BATCH MAX_INFLIGHT CHAN_CAP DISCONNECTS CRASHES LOSSES LEASE_EVENTS}
    {s s'} (h : Inv s) (hs : Step th s s') : Inv s' := by
  obtain ⟨hA, hB, hC⟩ := h
  cases hs with
  | engine_enqueue x hx _ hrun _ i hi p _ =>
    have hfresh : ∀ e ∈ Quint.Map.get s.g.enqueued x, e.id ≠ i := by
      intro e he hei
      have h1 := ((Quint.Set.mem_filter _ _ _).mp hi).2
      rw [Bool.not_eq_true', ← Bool.not_eq_true, hasId_iff] at h1
      exact h1 ⟨e, he, hei⟩
    exact ⟨hA.enqueue hx hrun _ hfresh _ (fun _ _ => rfl) (fun _ => by simp), hB,
      hC.enqueue hx hrun _ hfresh _ (fun _ _ => rfl)⟩
  | engine_enqueueResult x hx _ hrun _ i hi p _ =>
    have hfresh : ∀ e ∈ Quint.Map.get s.g.enqueued x, e.id ≠ i := by
      intro e he hei
      have h1 := ((Quint.Set.mem_filter _ _ _).mp hi).2
      rw [Bool.not_eq_true', ← Bool.not_eq_true, hasId_iff] at h1
      exact h1 ⟨e, he, hei⟩
    exact ⟨hA.enqueue hx hrun _ hfresh _ (fun _ h => Quint.Map.get_put_of_ne _ h) (fun h => by simp at h), hB,
      hC.enqueue hx hrun _ hfresh _ (fun _ h => Quint.Map.get_put_of_ne _ h)⟩
  | engine_syncSession x hx _ hph _ =>
    have hsync := hB.sync hph
    have hCv : InvC SESSIONS s.d s.net.toCp s.cp s.w s.g.enqueued := hC
    by_cases hl : ((!«model::isFinal» («model::ackSess» (Quint.Map.get s.w.sess x) (Quint.Map.get s.w.outbox x)
        (Quint.Map.get s.d.conn.stored x))) = true ∧ (!Quint.Set.mem x s.d.conn.live) = true)
    · rw [if_pos hl, if_pos hl, if_pos hl]
      norm_ghost
      have hnf := hl.1
      have hlv : x ∉ s.d.conn.live := by have := hl.2; simpa using this
      have hni : (Quint.Map.get s.w.sess x).state ≠ "interrupted" := by
        intro hi
        have : «model::ackSess» (Quint.Map.get s.w.sess x) (Quint.Map.get s.w.outbox x)
            (Quint.Map.get s.d.conn.stored x) = Quint.Map.get s.w.sess x := by
          unfold «model::ackSess»; simp [hi]
        rw [this] at hnf; simp [hi] at hnf
      refine ⟨hA.interrupt x (fun hx => hsync.2 x hx hlv) hni _ (fun hx e he => ?_), hB, ?_⟩
      · rw [mem_ackOutbox]
        by_cases hk : e.id ∈ Quint.Map.get s.d.conn.stored x
        · obtain ⟨c, hc, hce⟩ := hsync.1 x hx e.id hk
          have := id_inj (hA.nodup x hx) ((hA.pre x hx).subset hc) ((hA.outbox x hx).subset he) hce
          exact Or.inr (this ▸ hc)
        · exact Or.inl ⟨he, hk⟩
      · exact hCv.of hCv.upDown hCv.noEv (fun _ _ _ h => h) rfl (fun _ _ => rfl) (fun _ _ h => h)
          (fun _ _ _ h' _ => by simp [hph] at h')
    · rw [if_neg hl, if_neg hl, if_neg hl]
      norm_ghost
      exact ⟨hA.delete x _ (fun hx => hsync.1 x hx), hB,
        hCv.of hCv.upDown hCv.noEv (fun _ _ _ h => h) rfl (fun _ _ => rfl) (fun _ _ h => h)
          (fun _ _ _ h' _ => by simp [hph] at h')⟩
  | engine_send x hx _ hph _ hnint _ _ _ k _ =>
    refine ⟨hA, hB, ?_⟩
    have hsl : ∀ (l : List Item), Quint.List.slice l 0 k = l.take k.toNat := fun l => Quint.List.slice_zero l k
    constructor
    · exact hC.upDown
    · intro h'; exact absurd hph h'
    · intro s1 hs1 y hy
      by_cases hxs : x = s1
      · subst hxs
        simp only [Quint.Map.get_put_self, Quint.Set.mem_union] at hy
        rcases hy with hy | hy
        · exact hC.sentIn x hs1 y hy
        · obtain ⟨i, hi, hiy⟩ := (mem_idsOf _ _).mp hy
          rw [hsl] at hi
          have hiO := ((Quint.List.mem_select _ _ _).mp (List.mem_of_mem_take hi)).1
          exact ⟨i, (hA.outbox x hs1).subset hiO, hiy⟩
      · simp only [Quint.Map.get_put_of_ne _ hxs] at hy; exact hC.sentIn s1 hs1 y hy
    · intro s1 hs1 hd
      rw [fr_append]
      by_cases hxs : x = s1
      · subst hxs
        simp only [true_and, ↓reduceIte]
        rw [hsl]
        refine (chain_append (hC.chain x hs1 hd) (fun e he => ?_) ?_).1
        · exact (hA.outbox x hs1).subset ((Quint.List.mem_select _ _ _).mp (List.mem_of_mem_take he)).1
        · exact send_nxt (hA.nodup x hs1) (chain_reach (hA.pre x hs1) (hC.chain x hs1 hd)) (hA.outbox x hs1)
            (hC.w x hs1 hd hph hnint) rfl _
      · simp only [hxs, and_false, ↓reduceIte, List.append_nil]; exact hC.chain s1 hs1 hd
    · intro s1 hs1 hd _ hint e he hr
      rw [fr_append] at hr
      by_cases hxs : x = s1
      · subst hxs
        simp only [true_and, ↓reduceIte] at hr
        rw [hsl] at hr
        have hch := hC.chain x hs1 hd
        rw [(chain_append hch (fun e he => (hA.outbox x hs1).subset
            ((Quint.List.mem_select _ _ _).mp (List.mem_of_mem_take he)).1)
          (send_nxt (hA.nodup x hs1) (chain_reach (hA.pre x hs1) hch) (hA.outbox x hs1)
            (hC.w x hs1 hd hph hnint) rfl _)).2] at hr
        simp only [Quint.Map.get_put_self]
        rw [hsl]
        exact send_w (hA.nodup x hs1) (hA.outbox x hs1) (hC.w x hs1 hd hph hnint) rfl _ e he hr
      · simp only [hxs, and_false, ↓reduceIte, List.append_nil] at hr
        simp only [Quint.Map.get_put_of_ne _ hxs]
        exact hC.w s1 hs1 hd hph hint e he hr
  | engine_stall x hx _ hph _ =>
    refine ⟨hA, hB, hC.of hC.upDown hC.noEv (fun s1 _ y hy => ?_) rfl (fun _ _ => rfl) (fun _ _ h => h)
      (fun s1 _ _ h' hint => ⟨h', hint, fun e _ _ h2 => ⟨h2.1, ?_⟩⟩)⟩
    · by_cases hxs : x = s1
      · subst hxs; simp at hy
      · simp only [Quint.Map.get_put_of_ne _ hxs] at hy; exact hy
    · by_cases hxs : x = s1
      · subst hxs; simp
      · simp only [Quint.Map.get_put_of_ne _ hxs]; exact h2.2
  | engine_leaseSignal_leaseLost_0 => norm_ghost; exact ⟨hA, hB, hC⟩
  | engine_leaseSignal_leaseLost_interruptWith x hx _ _ hfin _ hrun hlease _ _ =>
    norm_ghost
    simp only [Quint.Map.setBy]
    have hni : (Quint.Map.get s.w.sess x).state ≠ "interrupted" := by rw [hrun]; decide
    refine ⟨hA.interrupt x (fun _ => Or.inl ?_) hni _ (fun _ e he => Or.inl he), hB,
      hC.of hC.upDown hC.noEv (fun _ _ _ h => h) rfl (fun _ _ => rfl) (fun _ _ h => h) (fun s1 _ _ h' hint => ?_)⟩
    · by_cases hset : Quint.Map.get s.cp.lease x = "settled"
      · exact absurd hrun (hA.settled x hx hset).2
      · exact hA.lost x hx hlease hset
    · by_cases hxs : x = s1
      · subst hxs; simp at hint
      · simp only [Quint.Map.get_put_of_ne _ hxs] at hint ⊢
        exact ⟨h', hint, fun _ _ _ h2 => h2⟩
  | engine_leaseSignal_leaseLost_2 => norm_ghost; exact ⟨hA, hB, hC.sameD rfl rfl rfl⟩
  | engine_leaseSignal_leaseLost_closeConn =>
    norm_ghost; exact ⟨hA, InvB.nil (by decide), hC.closed rfl rfl⟩
  | engine_connect _ hph =>
    refine ⟨hA, InvB.nil (by simp [«model::DOWN»]), ?_⟩
    have hno := hC.noEv (by rw [hph]; decide)
    constructor
    · intro hu; exact absurd hu (by simp_all)
    · intro _ f hf; simp at hf; subst hf; simp
    · exact hC.sentIn
    · intro s1 _ _; simp [fr, Chain]
    · intro s1 _ _ h' _; simp at h'
  | engine_helloOk _ hph hlen htag =>
    have hr := hB.replies _ (head_mem' hlen)
    refine ⟨hA, hB.mono (fun r hr => Or.inl (mem_of_mem_tail' hr)) (fun _ => hr.2.1 htag) Grow.refl, ?_⟩
    exact hC.of (fun hu => by have := hC.upDown hu; rw [hph] at this; simp at this)
      (fun _ => hC.noEv (by rw [hph]; decide)) (fun _ _ _ h => h) rfl (fun _ _ => rfl) (fun _ _ h => h)
      (fun _ _ _ h' _ => by simp at h')
  | engine_syncDone _ hph _ =>
    refine ⟨hA, hB.mono (fun r hr => Or.inl hr) (fun h => by simp at h) Grow.refl, ?_⟩
    have hno := hC.noEv (by rw [hph]; decide)
    constructor
    · intro hu; have := hC.upDown hu; rw [hph] at this; simp at this
    · intro h'; simp at h'
    · intro s1 hs1 y hy; simp [hs1] at hy
    · intro s1 _ _; rw [fr_noev hno]; trivial
    · intro s1 hs1 _ _ hint e he hr
      rw [fr_noev hno] at hr
      simp only [hs1, Quint.Map.get_mapBy]
      refine ⟨?_, by simp⟩
      rcases hA.c13 s1 hs1 e he with h1 | h1 | h1
      · exact h1
      · exact absurd h1 hr
      · exact absurd h1.1 hint
  | engine_ack _ hph hlen htag =>
    have hr := hB.replies _ (head_mem' hlen)
    refine ⟨hA.delete _ _ (fun _ => hr.1 htag), hB.sub (fun r hr => mem_of_mem_tail' hr), ?_⟩
    refine hC.of hC.upDown hC.noEv (fun s1 _ y hy => ?_) rfl (fun _ _ => rfl) (fun _ _ h => h)
      (fun s1 hs1 _ h' hint => ⟨h', ?_, fun e he hre h2 => ?_⟩)
    · rw [Quint.Map.get_setBy] at hy
      split at hy
      · rename_i heq; subst heq; exact ((Quint.Set.mem_exclude _ _ _).mp hy).1
      · exact hy
    · by_cases hxs : (Quint.List.head s.net.toW).s = s1
      · subst hxs; simp only [Quint.Map.get_put_self] at hint; exact not_interrupted_of_ack hint
      · simp only [Quint.Map.get_put_of_ne _ hxs] at hint; exact hint
    · have hnid : e.id ∉ (Quint.List.head s.net.toW).ids ∨ (Quint.List.head s.net.toW).s ≠ s1 := by
        by_cases hxs : (Quint.List.head s.net.toW).s = s1
        · left; intro hk
          obtain ⟨c, hc, hce⟩ := hr.1 htag e.id hk
          rw [hxs] at hc
          have := id_inj (hA.nodup s1 hs1) ((hA.pre s1 hs1).subset hc) he hce
          exact hre ((reach_prefix _ _).subset (this ▸ hc))
        · exact Or.inr hxs
      rw [Quint.Map.get_setBy]
      by_cases hxs : (Quint.List.head s.net.toW).s = s1
      · subst hxs
        have hk := hnid.resolve_right (fun h => h rfl)
        simp only [↓reduceIte, Quint.Map.get_put_self, mem_ackOutbox, Quint.Set.mem_exclude]
        exact ⟨⟨h2.1, hk⟩, fun h => h2.2 h.1⟩
      · simp only [hxs, ↓reduceIte, Quint.Map.get_put_of_ne _ hxs]; exact h2
  | engine_nack_leaseLost_0 =>
    norm_ghost; exact ⟨hA, hB.sub (fun r hr => mem_of_mem_tail' hr), hC⟩
  | engine_nack_leaseLost_interruptWith _ _ hlen htag hfin _ =>
    norm_ghost
    simp only [Quint.Map.setBy]
    have hr := hB.replies _ (head_mem' hlen)
    have hni : (Quint.Map.get s.w.sess (Quint.List.head s.net.toW).s).state ≠ "interrupted" := by
      intro h; simp [h] at hfin
    refine ⟨hA.interrupt _ (hr.2.2.1 htag) hni _ (fun _ e he => Or.inl he),
      hB.sub (fun r hr => mem_of_mem_tail' hr),
      hC.of hC.upDown hC.noEv (fun _ _ _ h => h) rfl (fun _ _ => rfl) (fun _ _ h => h) (fun s1 _ _ h' hint => ?_)⟩
    by_cases hxs : (Quint.List.head s.net.toW).s = s1
    · subst hxs; simp at hint
    · simp only [Quint.Map.get_put_of_ne _ hxs] at hint ⊢
      exact ⟨h', hint, fun _ _ _ h2 => h2⟩
  | engine_nack_leaseLost_2 =>
    norm_ghost; exact ⟨hA, hB.sub (fun r hr => mem_of_mem_tail' hr), hC.sameD rfl rfl rfl⟩
  | engine_nack_leaseLost_closeConn =>
    norm_ghost; exact ⟨hA, InvB.nil (by decide), hC.closed rfl rfl⟩
  | engine_cancel_leaseLost_0 =>
    norm_ghost; exact ⟨hA, hB.sub (fun r hr => mem_of_mem_tail' hr), hC⟩
  | engine_cancel_leaseLost_interruptWith _ _ hlen htag hfin _ =>
    norm_ghost
    simp only [Quint.Map.setBy]
    have hr := hB.replies _ (head_mem' hlen)
    have hni : (Quint.Map.get s.w.sess (Quint.List.head s.net.toW).s).state ≠ "interrupted" := by
      intro h; simp [h] at hfin
    refine ⟨hA.interrupt _ (fun hx => Or.inl (hr.2.2.2 htag hx)) hni _ (fun _ e he => Or.inl he),
      hB.sub (fun r hr => mem_of_mem_tail' hr),
      hC.of hC.upDown hC.noEv (fun _ _ _ h => h) rfl (fun _ _ => rfl) (fun _ _ h => h) (fun s1 _ _ h' hint => ?_)⟩
    by_cases hxs : (Quint.List.head s.net.toW).s = s1
    · subst hxs; simp at hint
    · simp only [Quint.Map.get_put_of_ne _ hxs] at hint ⊢
      exact ⟨h', hint, fun _ _ _ h2 => h2⟩
  | engine_cancel_leaseLost_2 =>
    norm_ghost; exact ⟨hA, hB.sub (fun r hr => mem_of_mem_tail' hr), hC.sameD rfl rfl rfl⟩
  | engine_cancel_leaseLost_closeConn =>
    norm_ghost; exact ⟨hA, InvB.nil (by decide), hC.closed rfl rfl⟩
  | engine_dropUnready => exact ⟨hA, hB.sub (fun r hr => mem_of_mem_tail' hr), hC⟩
  | engine_restart hnu =>
    norm_ghost
    have hdown := hC.upDown (by simpa using hnu)
    refine ⟨hA, hB.mono (fun r hr => Or.inl hr) (fun h => by simp at h) Grow.refl, ?_⟩
    exact hC.of (fun h => by simp at h) (fun _ => hC.noEv (by rw [hdown]; decide)) (fun _ _ _ h => h) rfl
      (fun _ _ => rfl) (fun _ _ h => h) (fun _ _ _ h' _ => by simp at h')
  | engine_connectTimeout_closeConn =>
    norm_ghost; exact ⟨hA, InvB.nil (by decide), hC.closed rfl rfl⟩
  | engine_ignoreHelloOk => exact ⟨hA, hB.sub (fun r hr => mem_of_mem_tail' hr), hC⟩
  | cp_hello hlen htag =>
    refine ⟨hA, hB.mono (fun r hr => ?_) (fun hp => (hB.sync hp).grow Grow.refl) Grow.refl, ?_⟩
    · rcases List.mem_append.mp hr with hr | hr
      · exact Or.inl hr
      · simp only [List.mem_singleton] at hr; subst hr
        refine Or.inr ⟨fun h => by simp at h, fun _ => ⟨fun t ht x hx => ?_, fun t ht hlv => ?_⟩,
          fun h => by simp at h, fun h => by simp at h⟩
        · simp only [Quint.Map.get_mapBy _ ht, Quint.Set.mem_filter] at hx
          exact (hasId_iff _ _).mp hx.2
        · have hnl : Quint.Map.get s.cp.lease t ≠ "live" := fun hl => hlv (by simp [ht, hl])
          by_cases hset : Quint.Map.get s.cp.lease t = "settled"
          · exact Or.inr hset
          · exact Or.inl (hA.lost t ht hnl hset)
    · have hne : ¬ ((Quint.List.head s.net.toCp).tag = "events") := by rw [htag]; decide
      exact hC.of hC.upDown (fun hp f hf => hC.noEv hp f (mem_of_mem_tail' hf)) (fun _ _ _ h => h) rfl
        (fun s1 _ => by rw [fr_head hlen s1]; simp [hne]) (fun _ _ h => h) (fun _ _ _ h' hint => ⟨h', hint, fun _ _ _ h2 => h2⟩)
  | cp_ingest_0 hlen htag hnil =>
    refine ⟨hA, hB.mono (fun r hr => ?_) (fun hp => (hB.sync hp).grow Grow.refl) Grow.refl, ?_⟩
    · rcases List.mem_append.mp hr with hr | hr
      · exact Or.inl hr
      · simp only [List.mem_singleton] at hr; subst hr
        refine Or.inr (ReplyOK.ack fun y hy => ?_)
        obtain ⟨i, hi, hiy⟩ := (mem_idsOf _ _).mp hy
        obtain ⟨c, hc, hce⟩ := (hasId_iff _ _).mp ((Quint.List.mem_select _ _ _).mp hi).2
        exact ⟨c, hc, hce.trans hiy⟩
    · constructor
      · exact hC.upDown
      · intro hp f hf; exact hC.noEv hp f (mem_of_mem_tail' hf)
      · exact hC.sentIn
      · intro s1 hs1 hd
        have hch := hC.chain s1 hs1 hd
        rw [fr_head hlen s1] at hch
        split at hch
        · rename_i hc
          have hni := newItems_eq (hA.nodup s1 hs1) (hA.resLast s1 hs1) (hA.pre s1 hs1) hch.1 hch.2.1
          rw [hc.2, hni] at hnil
          have h0 : (Quint.List.head s.net.toCp).items.filter (fun e => decide (e ∉ Quint.Map.get s.cp.events s1)) = [] := by
            exact List.eq_nil_of_length_eq_zero (by simpa [Quint.List.length] using hnil)
          have := hch.2.2
          unfold nxt at this; rw [h0, List.append_nil] at this; exact this
        · exact hch
      · intro s1 hs1 hd hph hint e he hr
        apply hC.w s1 hs1 hd hph hint e he
        have hch := hC.chain s1 hs1 hd
        rw [fr_head hlen s1] at hch ⊢
        split at hch
        · rename_i hc
          simp only [hc, and_self, ↓reduceIte]
          have hni := newItems_eq (hA.nodup s1 hs1) (hA.resLast s1 hs1) (hA.pre s1 hs1) hch.1 hch.2.1
          rw [hc.2, hni] at hnil
          have h0 : (Quint.List.head s.net.toCp).items.filter (fun e => decide (e ∉ Quint.Map.get s.cp.events s1)) = [] := by
            exact List.eq_nil_of_length_eq_zero (by simpa [Quint.List.length] using hnil)
          show e ∉ reach (nxt _ _) _
          unfold nxt; rw [h0, List.append_nil]; exact hr
        · rename_i hc; simp only [hc, ↓reduceIte]; exact hr
  | cp_ingest_1 hlen htag hne hbad =>
    have hgone : (Quint.List.head s.net.toCp).s ∈ SESSIONS →
        Quint.Map.get s.cp.lease (Quint.List.head s.net.toCp).s ≠ "live" := by
      intro hx hl
      rcases hbad with hb | hb
      · exact hb hl
      · exact hb (hA.status _ hx (Or.inl hl))
    by_cases hexp : Quint.Map.get s.cp.lease (Quint.List.head s.net.toCp).s = "expired"
    · rw [if_pos hexp, if_pos hexp]
      have hlost : (Quint.List.head s.net.toCp).s ∈ SESSIONS →
          Quint.Map.get s.g.leaseLostEver (Quint.List.head s.net.toCp).s = true :=
        fun hx => hA.lost _ hx (by rw [hexp]; decide) (by rw [hexp]; decide)
      have G := Grow.lease (S := SESSIONS) (C := s.cp.events) (lease := s.cp.lease) (lle := s.g.leaseLostEver)
        (Quint.List.head s.net.toCp).s "swept" (fun _ _ h => h) (fun hx _ => Or.inl (hlost hx))
      refine ⟨hA.lease _ "swept" _ s.g.leaseLostEver (by decide) (fun _ h => h) (fun hx _ => hlost hx)
          (fun t ht hl' => ?_),
        hB.mono (fun r hr => ?_) (fun hp => (hB.sync hp).grow G) G,
        hC.dropHead hlen (fun _ _ _ => rfl) (fun t ht hdd => ?_)⟩
      · by_cases hxt : (Quint.List.head s.net.toCp).s = t
        · subst hxt; simp at hl'
        · rw [Quint.Map.get_put_of_ne _ hxt] at hl' ⊢; exact hA.status t ht hl'
      · rcases List.mem_append.mp hr with hr | hr
        · exact Or.inl hr
        · simp only [List.mem_singleton] at hr; subst hr
          exact Or.inr (ReplyOK.nack fun hx => Or.inl (hlost hx))
      · by_cases hxt : (Quint.List.head s.net.toCp).s = t
        · subst hxt; exact absurd (by simp [Dead]) hdd
        · exact ⟨fun h' => hdd ((dead_put_ne hxt).mpr h'), fun h' => hxt h'.2⟩
    · rw [if_neg hexp, if_neg hexp]
      have hdead : (Quint.List.head s.net.toCp).s ∈ SESSIONS → Dead s.cp.lease (Quint.List.head s.net.toCp).s := by
        intro hx
        refine ⟨hgone hx, fun hset => ?_, hexp⟩
        have hch := hC.chain _ hx (fun hd => hd.2.1 hset)
        rw [fr_head hlen, if_pos ⟨htag, rfl⟩] at hch
        have hni := newItems_eq (hA.nodup _ hx) (hA.resLast _ hx) (hA.pre _ hx) hch.1 hch.2.1
        have hCE := (hA.settled _ hx hset).1
        apply hne
        rw [hni, List.filter_eq_nil_iff.mpr]
        · rfl
        · intro e he; rw [hCE]; simpa using hch.1 e he
      refine ⟨hA, hB.mono (fun r hr => ?_) (fun hp => (hB.sync hp).grow Grow.refl) Grow.refl,
        hC.dropHead hlen (fun _ _ _ => rfl) (fun t ht hdd => ⟨hdd, fun h' => ?_⟩)⟩
      · rcases List.mem_append.mp hr with hr | hr
        · exact Or.inl hr
        · simp only [List.mem_singleton] at hr; subst hr
          refine Or.inr (ReplyOK.nack fun hx => ?_)
          by_cases hset : Quint.Map.get s.cp.lease (Quint.List.head s.net.toCp).s = "settled"
          · exact Or.inr hset
          · exact Or.inl (hA.lost _ hx (hgone hx) hset)
      · exact hdd (h'.2 ▸ hdead (h'.2 ▸ ht))
  | cp_ingest_2 hlen htag hne hlive hrun =>
    have hnd : ¬ Dead s.cp.lease (Quint.List.head s.net.toCp).s := fun hd => hd.1 hlive
    have hni : (Quint.List.head s.net.toCp).s ∈ SESSIONS →
        «model::newItems» (Quint.List.head s.net.toCp).items (Quint.Map.get s.cp.events (Quint.List.head s.net.toCp).s) =
          (Quint.List.head s.net.toCp).items.filter
            (fun e => decide (e ∉ Quint.Map.get s.cp.events (Quint.List.head s.net.toCp).s)) := by
      intro hx
      have hch := hC.chain _ hx hnd
      rw [fr_head hlen, if_pos ⟨htag, rfl⟩] at hch
      exact newItems_eq (hA.nodup _ hx) (hA.resLast _ hx) (hA.pre _ hx) hch.1 hch.2.1
    have hls : ∀ (b : Bool) t, (Quint.List.head s.net.toCp).s ≠ t →
        Quint.Map.get (if b = true then Quint.Map.put s.cp.lease (Quint.List.head s.net.toCp).s "settled"
          else s.cp.lease) t = Quint.Map.get s.cp.lease t := by
      intro b t hxt; split <;> simp [Quint.Map.get_put_of_ne _ hxt]
    refine ⟨hA.ingest _ _ (fun hx => ?_) hlive,
      hB.mono (fun r hr => ?_) (fun hp => (hB.sync hp).grow (Grow.ingest _ _ _)) (Grow.ingest _ _ _), ?_⟩
    · have hch := hC.chain _ hx hnd
      rw [fr_head hlen, if_pos ⟨htag, rfl⟩] at hch
      rw [hni hx]; exact hch.2.1
    · rcases List.mem_append.mp hr with hr | hr
      · exact Or.inl hr
      · simp only [List.mem_singleton] at hr; subst hr
        refine Or.inr (ReplyOK.ack fun y hy => ?_)
        obtain ⟨i, hi, hiy⟩ := (mem_idsOf _ _).mp hy
        obtain ⟨c, hc, hce⟩ := (hasId_iff _ _).mp ((Quint.List.mem_select _ _ _).mp hi).2
        exact ⟨c, by simpa [«model::ackReply»] using hc, hce.trans hiy⟩
    · constructor
      · exact hC.upDown
      · intro hp f hf; exact hC.noEv hp f (mem_of_mem_tail' hf)
      · exact hC.sentIn
      · intro t ht hdd
        by_cases hxt : (Quint.List.head s.net.toCp).s = t
        · subst hxt
          have hch := hC.chain _ ht hnd
          rw [fr_head hlen, if_pos ⟨htag, rfl⟩] at hch
          simp only [Quint.Map.get_put_self]
          rw [hni ht]; exact hch.2.2
        · have hdd' : ¬ Dead s.cp.lease t := fun h' => hdd (by unfold Dead at h' ⊢; rw [hls _ _ hxt]; exact h')
          have hch := hC.chain t ht hdd'
          rw [fr_head hlen, if_neg (fun h' => hxt h'.2)] at hch
          simp only [Quint.Map.get_put_of_ne _ hxt]; exact hch
      · intro t ht hdd hph hint e he hr
        by_cases hxt : (Quint.List.head s.net.toCp).s = t
        · subst hxt
          apply hC.w _ ht hnd hph hint e he
          rw [fr_head hlen, if_pos ⟨htag, rfl⟩]
          simp only [Quint.Map.get_put_self] at hr
          rw [hni ht] at hr
          exact hr
        · have hdd' : ¬ Dead s.cp.lease t := fun h' => hdd (by unfold Dead at h' ⊢; rw [hls _ _ hxt]; exact h')
          simp only [Quint.Map.get_put_of_ne _ hxt] at hr
          apply hC.w t ht hdd' hph hint e he
          rw [fr_head hlen, if_neg (fun h' => hxt h'.2)]; exact hr
  | env_disconnect_closeConn => norm_ghost; exact ⟨hA, InvB.nil (by decide), hC.closed rfl rfl⟩
  | env_crash_closeConn => norm_ghost; exact ⟨hA, InvB.nil (by decide), hC.closed rfl rfl⟩
  | env_lose => norm_ghost; exact ⟨hA, hB.sub (fun r hr => mem_of_mem_tail' hr), hC⟩
  | env_repeat_0 _ hlen =>
    refine ⟨hA, hB, ?_⟩
    have hfr : ∀ s1, fr ([Quint.List.head s.net.toCp] ++ s.net.toCp) s1 =
        if (Quint.List.head s.net.toCp).tag = "events" ∧ (Quint.List.head s.net.toCp).s = s1 then
          (Quint.List.head s.net.toCp).items :: fr s.net.toCp s1 else fr s.net.toCp s1 := fun s1 => fr_cons _ _ _
    constructor
    · exact hC.upDown
    · intro hp f hf
      rcases List.mem_append.mp hf with h | h
      · simp at h; subst h; exact hC.noEv hp _ (head_mem' hlen)
      · exact hC.noEv hp f h
    · exact hC.sentIn
    · intro s1 hs1 hd
      have hch := hC.chain s1 hs1 hd
      rw [hfr]
      rw [fr_head hlen s1] at hch ⊢
      split
      · rename_i hc; simp only [hc, and_self, ↓reduceIte] at hch ⊢; exact (chain_repeat hch).1
      · rename_i hc; simp only [hc, ↓reduceIte] at hch ⊢; exact hch
    · intro s1 hs1 hd hph hint e he hr
      apply hC.w s1 hs1 hd hph hint e he
      have hch := hC.chain s1 hs1 hd
      rw [hfr] at hr
      rw [fr_head hlen s1] at hch hr ⊢
      split at hr
      · rename_i hc; simp only [hc, and_self, ↓reduceIte] at hch hr ⊢; rwa [(chain_repeat hch).2] at hr
      · rename_i hc; simp only [hc, ↓reduceIte] at hr ⊢; exact hr
  | env_repeat_1 _ hlen =>
    refine ⟨hA, hB.sub (fun r hr => ?_), hC⟩
    rcases List.mem_append.mp hr with h | h
    · exact (List.mem_singleton.mp h) ▸ head_mem' hlen
    · exact h
  | env_expire x hx _ hlive =>
    have G := Grow.lease (S := SESSIONS) (C := s.cp.events) (lease := s.cp.lease) (lle := s.g.leaseLostEver)
      (lle' := Quint.Map.put s.g.leaseLostEver x true)
      x "expired" (fun _ _ h => get_put_true_mono h) (fun _ _ => Or.inl (by simp))
    refine ⟨hA.lease x "expired" _ _ (by decide) (fun _ h => get_put_true_mono h)
      (fun _ _ => by simp) (fun t ht hl' => ?_),
      hB.mono (fun r hr => Or.inl hr) (fun hp => (hB.sync hp).grow G) G,
      hC.of hC.upDown hC.noEv (fun _ _ _ h => h) rfl (fun _ _ => rfl) (fun t _ hd => ?_)
        (fun _ _ _ h' hint => ⟨h', hint, fun _ _ _ h2 => h2⟩)⟩
    · by_cases hxt : x = t
      · subst hxt; exact hA.status x hx (Or.inl hlive)
      · rw [Quint.Map.get_put_of_ne _ hxt] at hl'; exact hA.status t ht hl'
    · by_cases hxt : x = t
      · subst hxt; simp [Dead, hlive]
      · exact fun h' => hd ((dead_put_ne hxt).mpr h')
  | env_revive x hx _ hexp =>
    have hl : Quint.Map.get s.g.leaseLostEver x = true :=
      hA.lost x hx (by rw [hexp]; decide) (by rw [hexp]; decide)
    have G := Grow.lease (S := SESSIONS) (C := s.cp.events) (lease := s.cp.lease) (lle := s.g.leaseLostEver)
      x "live" (fun _ _ h => h) (fun _ _ => Or.inl hl)
    refine ⟨hA.lease x "live" _ _ (by decide) (fun _ h => h) (fun _ h => absurd rfl h)
      (fun t ht hl' => ?_),
      hB.mono (fun r hr => Or.inl hr) (fun hp => (hB.sync hp).grow G) G,
      hC.of hC.upDown hC.noEv (fun _ _ _ h => h) rfl (fun _ _ => rfl) (fun t _ hd => ?_)
        (fun _ _ _ h' hint => ⟨h', hint, fun _ _ _ h2 => h2⟩)⟩
    · by_cases hxt : x = t
      · subst hxt; exact hA.status x hx (Or.inr hexp)
      · rw [Quint.Map.get_put_of_ne _ hxt] at hl'; exact hA.status t ht hl'
    · by_cases hxt : x = t
      · subst hxt; simp [Dead, hexp]
      · exact fun h' => hd ((dead_put_ne hxt).mpr h')
  | env_sweep x hx _ hexp =>
    have hl : Quint.Map.get s.g.leaseLostEver x = true :=
      hA.lost x hx (by rw [hexp]; decide) (by rw [hexp]; decide)
    have G := Grow.lease (S := SESSIONS) (C := s.cp.events) (lease := s.cp.lease) (lle := s.g.leaseLostEver)
      x "swept" (fun _ _ h => h) (fun _ _ => Or.inl hl)
    refine ⟨hA.lease x "swept" _ _ (by decide) (fun _ h => h) (fun _ _ => hl)
      (fun t ht hl' => ?_),
      hB.mono (fun r hr => Or.inl hr) (fun hp => (hB.sync hp).grow G) G,
      hC.of hC.upDown hC.noEv (fun _ _ _ h => h) rfl (fun _ _ => rfl) (fun t _ hd => ?_)
        (fun _ _ _ h' hint => ⟨h', hint, fun _ _ _ h2 => h2⟩)⟩
    · by_cases hxt : x = t
      · subst hxt; simp at hl'
      · rw [Quint.Map.get_put_of_ne _ hxt] at hl' ⊢; exact hA.status t ht hl'
    · by_cases hxt : x = t
      · subst hxt; exact absurd (by simp [Dead]) hd
      · exact fun h' => hd ((dead_put_ne hxt).mpr h')
  | env_cancel x hx _ _ =>
    have G := Grow.lease (S := SESSIONS) (C := s.cp.events) (lease := s.cp.lease) (lle := s.g.leaseLostEver)
      (lle' := Quint.Map.put s.g.leaseLostEver x true)
      x "cancelled" (fun _ _ h => get_put_true_mono h) (fun _ _ => Or.inl (by simp))
    have hA' := hA.lease x "cancelled" (Quint.Map.put s.cp.status x "aborted") (Quint.Map.put s.g.leaseLostEver x true)
      (by decide) (fun _ h => get_put_true_mono h) (fun _ _ => by simp) (fun t ht hl' => by
        by_cases hxt : x = t
        · subst hxt; simp at hl'
        · rw [Quint.Map.get_put_of_ne _ hxt] at hl' ⊢; exact hA.status t ht hl')
    have hdd : ∀ t ∈ SESSIONS, ¬ Dead (Quint.Map.put s.cp.lease x "cancelled") t → ¬ Dead s.cp.lease t := by
      intro t _ hd
      by_cases hxt : x = t
      · subst hxt; exact absurd (by simp [Dead]) hd
      · exact fun h' => hd ((dead_put_ne hxt).mpr h')
    split
    · refine ⟨hA', hB.mono (fun r hr => ?_) (fun hp => (hB.sync hp).grow G) G,
        hC.of hC.upDown hC.noEv (fun _ _ _ h => h) rfl (fun _ _ => rfl) hdd
          (fun _ _ _ h' hint => ⟨h', hint, fun _ _ _ h2 => h2⟩)⟩
      rcases List.mem_append.mp hr with hr | hr
      · exact Or.inl hr
      · simp only [List.mem_singleton] at hr; subst hr; exact Or.inr (ReplyOK.cancel (fun _ => by simp))
    · exact ⟨hA', hB.mono (fun r hr => Or.inl hr) (fun hp => (hB.sync hp).grow G) G,
        hC.of hC.upDown hC.noEv (fun _ _ _ h => h) rfl (fun _ _ => rfl) hdd
          (fun _ _ _ h' hint => ⟨h', hint, fun _ _ _ h2 => h2⟩)⟩
  | idle => exact ⟨hA, hB, hC⟩

/-- info: 'props.inv_step' depends on axioms: [propext, Classical.choice, Quot.sound] -/
#guard_msgs in
#print axioms inv_step

theorem C12_StoredPrefix_holds : holds% C12_StoredPrefix := by
  intro SESSIONS EVENT_IDS PAYLOADS BATCH MAX_INFLIGHT CHAN_CAP DISCONNECTS CRASHES LOSSES LEASE_EVENTS th st hr
  have hI := reachable_induction (P := fun _ s => Inv s) (fun _ _ _ hi => inv_init hi)
    (fun _ _ _ _ hP hst => inv_step hP hst) th st hr
  have key : ∀ s ∈ SESSIONS, isPrefix (Quint.Map.get st.cp.events s) (Quint.Map.get st.g.enqueued s) = true :=
    fun s hs => isPrefix_of (hI.1.pre s hs)
  exact key

theorem C13_DeleteOnlyStored_holds : holds% C13_DeleteOnlyStored := by
  intro SESSIONS EVENT_IDS PAYLOADS BATCH MAX_INFLIGHT CHAN_CAP DISCONNECTS CRASHES LOSSES LEASE_EVENTS th st hr
  have hI := reachable_induction (P := fun _ s => Inv s) (fun _ _ _ hi => inv_init hi)
    (fun _ _ _ _ hP hst => inv_step hP hst) th st hr
  have key : ∀ s ∈ SESSIONS, ∀ k ∈ Quint.List.indices (Quint.Map.get st.g.enqueued s),
      (containsItem (Quint.Map.get st.w.outbox s) (Quint.List.nth (Quint.Map.get st.g.enqueued s) k) = true ∨
       containsItem (Quint.Map.get st.cp.events s) (Quint.List.nth (Quint.Map.get st.g.enqueued s) k) = true) ∨
      ((Quint.Map.get st.w.sess s).state = "interrupted" ∧ Quint.Map.get st.g.interruptAfterLoss s = true) ∧
       (Quint.List.nth (Quint.Map.get st.g.enqueued s) k).id ∈ Quint.Map.get st.g.interruptDropped s := by
    intro s hs k hk
    have hk' := (Quint.List.mem_indices _ _).mp hk
    have hm := Quint.List.nth_mem hk'.1 hk'.2
    rcases hI.1.c13 s hs _ hm with h1 | h1 | h1
    · exact Or.inl (Or.inl (containsItem_of_mem h1))
    · exact Or.inl (Or.inr (containsItem_of_mem h1))
    · exact Or.inr ⟨⟨h1.1, h1.2.1⟩, h1.2.2⟩
  exact key

end props
