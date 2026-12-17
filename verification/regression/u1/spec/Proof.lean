import Quint

/-! S2-U17: Veil step-route proof of the U1 lease properties C1-C6 and C7c on the re-frozen design model
(spec/u1 model.qnt and props.qnt), updated from S7-U01's Proof.lean.

Obligations: `inv_C1_holds`, `inv_C2_holds`, `inv_C3_holds`, `inv_C4_holds`, `inv_C5_holds`, `inv_C6_holds`,
`inv_C7c_holds`, for every value of the constants that the approved assumes accept (`assume maxSeqNonNeg = MAX_SEQ >=
0`, `assume leaseIdsBelowBig = LEASE_IDS.forall(i => i != NO_ID and i < BIG)`, `assume maxAttemptsPos = MAX_ATTEMPTS
>= 1`; owner rulings s2/RULINGS-2026-12-19T0504Z-u1-assumes.md and the coordinator's constant-sanity amendments),
which Veil passes to every step as `assumptions th`. Supporting invariants are Lean structures here (`Inv1`, `InvB`,
`InvA`, `Inv3`, `Inv5`, `Inv4`); nothing is added to the .qnt files. Every theorem other than the obligations carries
a `#guard_msgs` axiom audit. C7 and C8 are not proved here (S2-U17 PROOF.md). -/

quint_module "props.qnt" (main := props) (invariants := [inv_C1, inv_C2, inv_C3, inv_C4, inv_C5, inv_C7c, inv_C6])

#gen_steps

/-! ## The model's pure functions -/

theorem foldl_min_spec (l : List Int) (acc : Int) :
    l.foldl (fun a b => if decide (b < a) = true then b else a) acc ≤ acc ∧
    ∀ x ∈ l, l.foldl (fun a b => if decide (b < a) = true then b else a) acc ≤ x := by
  induction l generalizing acc with
  | nil => simp
  | cons y l ih =>
    obtain ⟨h1, h2⟩ := ih (if decide (y < acc) = true then y else acc)
    have hf1 : (if decide (y < acc) = true then y else acc) ≤ acc := by split <;> grind
    have hf2 : (if decide (y < acc) = true then y else acc) ≤ y := by split <;> grind
    refine ⟨Int.le_trans h1 hf1, ?_⟩
    intro x hx
    rcases List.mem_cons.mp hx with rfl | hx
    · exact Int.le_trans h1 hf2
    · exact h2 x hx

/-- info: 'props.foldl_min_spec' depends on axioms: [propext, Classical.choice, Quot.sound] -/
#guard_msgs in
#print axioms foldl_min_spec

theorem minOf_le_dflt (s : Quint.Set Int) (d : Int) : «model::minOf» s d ≤ d := by
  unfold «model::minOf» Quint.Set.fold
  exact (foldl_min_spec _ d).1

/-- info: 'props.minOf_le_dflt' depends on axioms: [propext, Classical.choice, Quot.sound] -/
#guard_msgs in
#print axioms minOf_le_dflt

theorem minOf_le_mem (s : Quint.Set Int) (d : Int) : ∀ x ∈ s, «model::minOf» s d ≤ x := by
  intro x hx
  unfold «model::minOf» Quint.Set.fold
  exact (foldl_min_spec _ d).2 x ((Quint.Set.mem_toList x s).mpr hx)

/-- info: 'props.minOf_le_mem' depends on axioms: [propext, Classical.choice, Quot.sound] -/
#guard_msgs in
#print axioms minOf_le_mem

theorem minOf_mem_or (s : Quint.Set Int) (d : Int) : «model::minOf» s d ∈ s ∨ «model::minOf» s d = d := by
  unfold «model::minOf»
  refine Quint.Set.fold_induction (P := fun a => a ∈ s ∨ a = d) (Or.inr rfl) ?_
  intro acc x hx h
  split
  · exact Or.inl hx
  · exact h

/-- info: 'props.minOf_mem_or' depends on axioms: [propext, Classical.choice, Quot.sound] -/
#guard_msgs in
#print axioms minOf_mem_or

theorem activeLease_eq {L : Quint.Set Int} {ls : Quint.Map Int Lease} {t j : Int}
    (hj : j ∈ L) (hc : (Quint.Map.get ls j).created = true) (hr : (Quint.Map.get ls j).released = false)
    (ht : (Quint.Map.get ls j).taskId = t) (hbig : j ≤ «model::BIG»)
    (huniq : ∀ k ∈ L, (Quint.Map.get ls k).created = true → (Quint.Map.get ls k).released = false →
      (Quint.Map.get ls k).taskId = t → k = j) :
    «model::activeLease» L ls t = j := by
  have hmem : j ∈ «model::activeLeases» L ls t := by
    simp [«model::activeLeases», hj, hc, hr, ht]
  have hne : ¬ («model::activeLeases» L ls t = Quint.Set.ofList []) := by
    intro h; rw [h] at hmem; simp at hmem
  unfold «model::activeLease»
  simp only [hne, decide_false, Bool.false_eq_true, ↓reduceIte]
  have h1 := minOf_le_mem («model::activeLeases» L ls t) «model::BIG» j hmem
  rcases minOf_mem_or («model::activeLeases» L ls t) «model::BIG» with h2 | h2
  · simp only [«model::activeLeases», Quint.Set.mem_filter, Bool.and_eq_true, Bool.not_eq_true',
      decide_eq_true_eq] at h2
    exact huniq _ h2.1 h2.2.1.1 h2.2.1.2 h2.2.2
  · omega

/-- info: 'props.activeLease_eq' depends on axioms: [propext, Classical.choice, Quot.sound] -/
#guard_msgs in
#print axioms activeLease_eq

/-! ## The approved assumes -/

/-- Veil's `assumptions` are the three approved assumes (lease ids are not `NO_ID` and are below `BIG`, `MAX_SEQ >= 0`,
`MAX_ATTEMPTS >= 1`). -/
theorem assm_all {TASKS WORKERS SESSION_IDS LEASE_IDS : Std.ExtTreeSet Int compare}
    {MAX_SEQ TTL MAX_TIME MAX_ATTEMPTS : Int}
    {th : Theory TASKS WORKERS SESSION_IDS LEASE_IDS MAX_SEQ TTL MAX_TIME MAX_ATTEMPTS}
    (has : (relationalTransitionSystem TASKS WORKERS SESSION_IDS LEASE_IDS MAX_SEQ TTL MAX_TIME MAX_ATTEMPTS).assumptions
      th) :
    (∀ i ∈ LEASE_IDS, i ≠ «model::NO_ID» ∧ i < «model::BIG») ∧ 0 ≤ MAX_SEQ ∧ 1 ≤ MAX_ATTEMPTS := by
  cases th
  simp only [relationalTransitionSystem, Assumptions] at has
  simp only [leaseIdsBelowBig, maxSeqNonNeg, maxAttemptsPos] at has
  refine ⟨?_, ?_, ?_⟩ <;> simp_all

/-- info: 'props.assm_all' depends on axioms: [propext, Classical.choice, Quot.sound] -/
#guard_msgs in
#print axioms assm_all

theorem assm_ok {TASKS WORKERS SESSION_IDS LEASE_IDS : Std.ExtTreeSet Int compare}
    {MAX_SEQ TTL MAX_TIME MAX_ATTEMPTS : Int}
    {th : Theory TASKS WORKERS SESSION_IDS LEASE_IDS MAX_SEQ TTL MAX_TIME MAX_ATTEMPTS}
    (has : (relationalTransitionSystem TASKS WORKERS SESSION_IDS LEASE_IDS MAX_SEQ TTL MAX_TIME MAX_ATTEMPTS).assumptions
      th) :
    (∀ i ∈ LEASE_IDS, i < «model::BIG») ∧ 0 ≤ MAX_SEQ :=
  ⟨fun i hi => ((assm_all has).1 i hi).2, (assm_all has).2.1⟩

/-- info: 'props.assm_ok' depends on axioms: [propext, Classical.choice, Quot.sound] -/
#guard_msgs in
#print axioms assm_ok

/-! ## Recording an expiry (`expireTasks`, `expireLeases`, `expireSessions`) -/

/-- The leases a step records as expired are created, unreleased leases of the instance. -/
def DeadOk (L : Quint.Set Int) (ls : Quint.Map Int Lease) (dead : Quint.Set Int) : Prop :=
  ∀ k ∈ dead, k ∈ L ∧ (Quint.Map.get ls k).created = true ∧ (Quint.Map.get ls k).released = false

theorem deadOk_deadAt {L : Quint.Set Int} {ls : Quint.Map Int Lease} {c : Int} :
    DeadOk L ls («model::deadAt» L ls c) := by
  intro k hk
  simp only [«model::deadAt», Quint.Set.mem_filter, Bool.and_eq_true, Bool.not_eq_true', decide_eq_true_eq] at hk
  exact ⟨hk.1, hk.2.1.1, hk.2.1.2⟩

/-- info: 'props.deadOk_deadAt' depends on axioms: [propext, Classical.choice, Quot.sound] -/
#guard_msgs in
#print axioms deadOk_deadAt

theorem deadOk_deadOf {L : Quint.Set Int} {ls : Quint.Map Int Lease} {c t : Int} :
    DeadOk L ls («model::deadOf» L ls c t) := by
  intro k hk
  simp only [«model::deadOf», Quint.Set.mem_filter] at hk
  exact deadOk_deadAt k hk.1

/-- info: 'props.deadOk_deadOf' depends on axioms: [propext, Classical.choice, Quot.sound] -/
#guard_msgs in
#print axioms deadOk_deadOf

/-- The holder guard's lease_expired refusal names a created, unreleased lease of its task, past its expiresAt. -/
theorem expiredHolder_spec {T L : Quint.Set Int} {ts : Quint.Map Int Task} {ls : Quint.Map Int Lease} {c t w l : Int}
    (he : «model::expiredHolder» T L ts ls c t w l = true) :
    t ∈ T ∧ l ∈ L ∧ (Quint.Map.get ls l).created = true ∧ (Quint.Map.get ls l).taskId = t ∧
      (Quint.Map.get ls l).workerId = w ∧ (Quint.Map.get ls l).released = false ∧ (Quint.Map.get ls l).expiresAt ≤ c := by
  simp only [«model::expiredHolder», Bool.and_eq_true, decide_eq_true_eq, Bool.not_eq_true'] at he
  obtain ⟨⟨⟨⟨⟨⟨hA, hB⟩, hC⟩, hD⟩, hE⟩, hF⟩, hG⟩ := he
  exact ⟨by simpa using hA, by simpa using hB, hC, hD, hE, hF, hG⟩

/-- info: 'props.expiredHolder_spec' depends on axioms: [propext, Classical.choice, Quot.sound] -/
#guard_msgs in
#print axioms expiredHolder_spec

theorem deadOk_single {T L : Quint.Set Int} {ts : Quint.Map Int Task} {ls : Quint.Map Int Lease} {c t w l : Int}
    (he : «model::expiredHolder» T L ts ls c t w l = true) : DeadOk L ls (Quint.Set.ofList [l]) := by
  intro k hk
  rw [Quint.Set.mem_ofList, List.mem_singleton] at hk
  subst hk
  obtain ⟨_, hB, hC, _, _, hF, _⟩ := expiredHolder_spec he
  exact ⟨hB, hC, hF⟩

/-- info: 'props.deadOk_single' depends on axioms: [propext, Classical.choice, Quot.sound] -/
#guard_msgs in
#print axioms deadOk_single

theorem deadOk_tick {L : Quint.Set Int} {ls : Quint.Map Int Lease} {b : Prop} [Decidable b] {p : Int → Bool}
    (hp : ∀ i, p i = true → (Quint.Map.get ls i).created = true ∧ (Quint.Map.get ls i).released = false) :
    DeadOk L ls (if b then Quint.Set.ofList [] else Quint.Set.filter L p) := by
  intro k hk
  split at hk
  · simp at hk
  · rw [Quint.Set.mem_filter] at hk
    exact ⟨hk.1, hp k hk.2⟩

/-- info: 'props.deadOk_tick' depends on axioms: [propext, Classical.choice, Quot.sound] -/
#guard_msgs in
#print axioms deadOk_tick

theorem expL_out {L dead : Quint.Set Int} {ls : Quint.Map Int Lease} {i : Int} (hi : i ∈ L) (hn : i ∉ dead) :
    Quint.Map.get («model::expireLeases» L ls dead) i = Quint.Map.get ls i := by
  unfold «model::expireLeases»
  rw [Quint.Map.get_mapBy _ hi]
  have : ¬ Quint.Set.mem i dead = true := fun h => hn (by simpa using h)
  dsimp only
  rw [if_neg this]

/-- info: 'props.expL_out' depends on axioms: [propext, Classical.choice, Quot.sound] -/
#guard_msgs in
#print axioms expL_out

theorem expL_in {L dead : Quint.Set Int} {ls : Quint.Map Int Lease} {i : Int} (hi : i ∈ L) (hm : i ∈ dead) :
    Quint.Map.get («model::expireLeases» L ls dead) i =
      { Quint.Map.get ls i with released := true, releaseReason := .RExpired } := by
  unfold «model::expireLeases»
  rw [Quint.Map.get_mapBy _ hi]
  have : Quint.Set.mem i dead = true := by simpa using hm
  dsimp only
  rw [if_pos this]

/-- info: 'props.expL_in' depends on axioms: [propext, Classical.choice, Quot.sound] -/
#guard_msgs in
#print axioms expL_in

theorem expT_out {T dead : Quint.Set Int} {MAXA : Int} {ts : Quint.Map Int Task} {ls : Quint.Map Int Lease} {u : Int}
    (hu : u ∈ T) (hn : ∀ k ∈ dead, (Quint.Map.get ls k).taskId ≠ u) :
    Quint.Map.get («model::expireTasks» T MAXA ts ls dead) u = Quint.Map.get ts u := by
  unfold «model::expireTasks»
  rw [Quint.Map.get_mapBy _ hu]
  have : ¬ (Quint.Set.exists dead fun i => decide ((Quint.Map.get ls i).taskId = u)) = true := by
    intro h
    obtain ⟨k, hk, hku⟩ := (Quint.Set.exists_eq_true _ _).mp h
    exact hn k hk (by simpa using hku)
  dsimp only
  rw [if_neg this]

/-- info: 'props.expT_out' depends on axioms: [propext, Classical.choice, Quot.sound] -/
#guard_msgs in
#print axioms expT_out

theorem expT_in {T dead : Quint.Set Int} {MAXA : Int} {ts : Quint.Map Int Task} {ls : Quint.Map Int Lease} {u k : Int}
    (hu : u ∈ T) (hk : k ∈ dead) (hku : (Quint.Map.get ls k).taskId = u) :
    Quint.Map.get («model::expireTasks» T MAXA ts ls dead) u =
      { Quint.Map.get ts u with
        status := if (Quint.Map.get ts u).attempts ≥ MAXA then .TFailed else .TQueued } := by
  unfold «model::expireTasks»
  rw [Quint.Map.get_mapBy _ hu]
  have : (Quint.Set.exists dead fun i => decide ((Quint.Map.get ls i).taskId = u)) = true :=
    (Quint.Set.exists_eq_true _ _).mpr ⟨k, hk, by simpa using hku⟩
  dsimp only
  rw [if_pos this]
  simp

/-- info: 'props.expT_in' depends on axioms: [propext, Classical.choice, Quot.sound] -/
#guard_msgs in
#print axioms expT_in

theorem expS_get {S dead : Quint.Set Int} {ss : Quint.Map Int Session} {y : Int} (hy : y ∈ S) :
    Quint.Map.get («model::expireSessions» S ss dead) y =
      if (Quint.Map.get ss y).opened = true ∧ (Quint.Map.get ss y).leaseId ∈ dead ∧
          (Quint.Map.get ss y).status = .SRunning then
        { Quint.Map.get ss y with status := .SInterrupted }
      else Quint.Map.get ss y := by
  unfold «model::expireSessions»
  rw [Quint.Map.get_mapBy _ hy]
  by_cases h : (Quint.Map.get ss y).opened = true ∧ (Quint.Map.get ss y).leaseId ∈ dead ∧
      (Quint.Map.get ss y).status = .SRunning
  · have hb : ((Quint.Map.get ss y).opened && Quint.Set.mem (Quint.Map.get ss y).leaseId dead &&
        decide ((Quint.Map.get ss y).status = SessionStatus.SRunning)) = true := by
      simp only [Bool.and_eq_true, decide_eq_true_eq]
      exact ⟨⟨h.1, by simpa using h.2.1⟩, h.2.2⟩
    rw [if_pos h]
    simp only [hb, ↓reduceIte]
  · have hb : ¬ ((Quint.Map.get ss y).opened && Quint.Set.mem (Quint.Map.get ss y).leaseId dead &&
        decide ((Quint.Map.get ss y).status = SessionStatus.SRunning)) = true := by
      simp only [Bool.and_eq_true, decide_eq_true_eq]
      exact fun ⟨⟨a, b⟩, c⟩ => h ⟨a, by simpa using b, c⟩
    rw [if_neg h]
    simp only [hb, Bool.false_eq_true, ↓reduceIte]

/-- info: 'props.expS_get' depends on axioms: [propext, Classical.choice, Quot.sound] -/
#guard_msgs in
#print axioms expS_get

/-- A recording step keeps every session's opened flag, lease, task and cursor, and only interrupts running ones. -/
theorem expS_frame {S dead : Quint.Set Int} {ss : Quint.Map Int Session} :
    ∀ y ∈ S, (Quint.Map.get («model::expireSessions» S ss dead) y).opened = (Quint.Map.get ss y).opened ∧
      (Quint.Map.get («model::expireSessions» S ss dead) y).leaseId = (Quint.Map.get ss y).leaseId ∧
      (Quint.Map.get («model::expireSessions» S ss dead) y).taskId = (Quint.Map.get ss y).taskId ∧
      (Quint.Map.get («model::expireSessions» S ss dead) y).lastEventSeq = (Quint.Map.get ss y).lastEventSeq ∧
      ((Quint.Map.get ss y).status ≠ .SRunning →
        (Quint.Map.get («model::expireSessions» S ss dead) y).status = (Quint.Map.get ss y).status) ∧
      ((Quint.Map.get ss y).status = .SRunning →
        (Quint.Map.get («model::expireSessions» S ss dead) y).status = .SRunning ∨
        (Quint.Map.get («model::expireSessions» S ss dead) y).status = .SInterrupted) := by
  intro y hy
  rw [expS_get hy]
  split
  · next h => exact ⟨rfl, rfl, rfl, rfl, fun hn => absurd h.2.2 hn, fun _ => Or.inr rfl⟩
  · exact ⟨rfl, rfl, rfl, rfl, fun _ => rfl, fun h => Or.inl h⟩

/-- info: 'props.expS_frame' depends on axioms: [propext, Classical.choice, Quot.sound] -/
#guard_msgs in
#print axioms expS_frame

/-! ## C1: one unreleased lease per task -/

/-- The lease invariants: two unreleased leases have different tasks; a task with an unreleased lease is not
queued; every created lease id is at most BIG (claim takes `minOf(free, BIG)`). -/
structure Inv1 (L T : Quint.Set Int) (ts : Quint.Map Int Task) (ls : Quint.Map Int Lease) : Prop where
  uniq : ∀ i ∈ L, ∀ j ∈ L, (Quint.Map.get ls i).created = true → (Quint.Map.get ls i).released = false →
    (Quint.Map.get ls j).created = true → (Quint.Map.get ls j).released = false →
    (Quint.Map.get ls i).taskId = (Quint.Map.get ls j).taskId → i = j
  queued : ∀ i ∈ L, (Quint.Map.get ls i).created = true → (Quint.Map.get ls i).released = false →
    (Quint.Map.get ls i).taskId ∈ T → (Quint.Map.get ts (Quint.Map.get ls i).taskId).status ≠ .TQueued
  big : ∀ i ∈ L, (Quint.Map.get ls i).created = true → i ≤ «model::BIG»

/-- A step that only releases leases: every lease keeps its created flag and task, and an unreleased one was
unreleased before. -/
def Shrinks (L : Quint.Set Int) (ls ls' : Quint.Map Int Lease) : Prop :=
  ∀ i ∈ L, (Quint.Map.get ls' i).created = (Quint.Map.get ls i).created ∧
    (Quint.Map.get ls' i).taskId = (Quint.Map.get ls i).taskId ∧
    ((Quint.Map.get ls' i).released = false → (Quint.Map.get ls i).released = false)

/-- The frame of `Inv1`: leases only released, and no task with an unreleased lease turns queued. -/
theorem inv1_frame_w {L T : Quint.Set Int} {ts ts' : Quint.Map Int Task} {ls ls' : Quint.Map Int Lease}
    (h : Inv1 L T ts ls) (hl : Shrinks L ls ls')
    (ht : ∀ i ∈ L, (Quint.Map.get ls' i).created = true → (Quint.Map.get ls' i).released = false →
      (Quint.Map.get ls' i).taskId ∈ T → (Quint.Map.get ts' (Quint.Map.get ls' i).taskId).status = .TQueued →
      (Quint.Map.get ts (Quint.Map.get ls' i).taskId).status = .TQueued) :
    Inv1 L T ts' ls' := by
  constructor
  · intro i hi j hj h1 h2 h3 h4 h5
    obtain ⟨a1, b1, c1⟩ := hl i hi
    obtain ⟨a2, b2, c2⟩ := hl j hj
    exact h.uniq i hi j hj (a1 ▸ h1) (c1 h2) (a2 ▸ h3) (c2 h4) (b1 ▸ b2 ▸ h5)
  · intro i hi h1 h2 h3 hq
    obtain ⟨a1, b1, c1⟩ := hl i hi
    have hq' := ht i hi h1 h2 h3 hq
    rw [b1] at h3 hq'
    exact h.queued i hi (a1 ▸ h1) (c1 h2) h3 hq'
  · intro i hi h1
    obtain ⟨a1, _, _⟩ := hl i hi
    exact h.big i hi (a1 ▸ h1)

/-- info: 'props.inv1_frame_w' depends on axioms: [propext, Classical.choice, Quot.sound] -/
#guard_msgs in
#print axioms inv1_frame_w

theorem inv1_frame {L T : Quint.Set Int} {ts ts' : Quint.Map Int Task} {ls ls' : Quint.Map Int Lease}
    (h : Inv1 L T ts ls) (hl : Shrinks L ls ls')
    (ht : ∀ u ∈ T, (Quint.Map.get ts' u).status = .TQueued → (Quint.Map.get ts u).status = .TQueued) :
    Inv1 L T ts' ls' :=
  inv1_frame_w h hl fun _ _ _ _ h3 hq => ht _ h3 hq

/-- info: 'props.inv1_frame' depends on axioms: [propext, Classical.choice, Quot.sound] -/
#guard_msgs in
#print axioms inv1_frame

theorem shrinks_refl (L : Quint.Set Int) (ls : Quint.Map Int Lease) : Shrinks L ls ls :=
  fun _ _ => ⟨rfl, rfl, id⟩

/-- info: 'props.shrinks_refl' depends on axioms: [propext, Classical.choice, Quot.sound] -/
#guard_msgs in
#print axioms shrinks_refl

theorem shrinks_mapBy {L : Quint.Set Int} {ls : Quint.Map Int Lease} {f : Int → Lease}
    (hf : ∀ i ∈ L, f i = Quint.Map.get ls i ∨ ((f i).created = (Quint.Map.get ls i).created ∧
      (f i).taskId = (Quint.Map.get ls i).taskId ∧ (f i).released = true)) :
    Shrinks L ls (Quint.Map.mapBy L f) := by
  intro i hi
  rw [Quint.Map.get_mapBy _ hi]
  rcases hf i hi with he | ⟨a, b, c⟩
  · rw [he]; exact ⟨rfl, rfl, id⟩
  · exact ⟨a, b, fun hr => by rw [c] at hr; exact absurd hr (by decide)⟩

/-- info: 'props.shrinks_mapBy' depends on axioms: [propext, Classical.choice, Quot.sound] -/
#guard_msgs in
#print axioms shrinks_mapBy

theorem shrinks_setBy {L : Quint.Set Int} {ls : Quint.Map Int Lease} {l : Int} {f : Lease → Lease}
    (hf : ∀ x, (f x).created = x.created ∧ (f x).taskId = x.taskId ∧ ((f x).released = false → x.released = false)) :
    Shrinks L ls (Quint.Map.setBy ls l f) := by
  intro i _
  rw [Quint.Map.get_setBy]
  split
  · next he => subst he; exact hf _
  · exact ⟨rfl, rfl, id⟩

/-- info: 'props.shrinks_setBy' depends on axioms: [propext, Classical.choice, Quot.sound] -/
#guard_msgs in
#print axioms shrinks_setBy

theorem shrinks_expire {L dead : Quint.Set Int} {ls : Quint.Map Int Lease} :
    Shrinks L ls («model::expireLeases» L ls dead) := by
  intro i hi
  by_cases hm : i ∈ dead
  · rw [expL_in hi hm]; exact ⟨rfl, rfl, fun hr => by simp at hr⟩
  · rw [expL_out hi hm]; exact ⟨rfl, rfl, id⟩

/-- info: 'props.shrinks_expire' depends on axioms: [propext, Classical.choice, Quot.sound] -/
#guard_msgs in
#print axioms shrinks_expire

theorem tasks_setBy {ts : Quint.Map Int Task} {t : Int} {f : Task → Task}
    (hf : ∀ k, (f k).status = .TQueued → k.status = .TQueued) :
    ∀ u, (Quint.Map.get (Quint.Map.setBy ts t f) u).status = .TQueued → (Quint.Map.get ts u).status = .TQueued := by
  intro u hq
  rw [Quint.Map.get_setBy] at hq
  split at hq
  · next he => subst he; exact hf _ hq
  · exact hq

/-- info: 'props.tasks_setBy' depends on axioms: [propext, Classical.choice, Quot.sound] -/
#guard_msgs in
#print axioms tasks_setBy

theorem inv1_claim {L T : Quint.Set Int} {ts ts' : Quint.Map Int Task} {ls ls' : Quint.Map Int Lease}
    {t id : Int}
    (h : Inv1 L T ts ls) (ht : t ∈ T)
    (hts_t : (Quint.Map.get ts' t).status = .TLeased)
    (hts : ∀ u, u ≠ t → Quint.Map.get ts' u = Quint.Map.get ts u)
    (hid_big : id ≤ «model::BIG»)
    (hnew : id ∈ L → (Quint.Map.get ls' id).taskId = t)
    (hother : ∀ i ∈ L, i ≠ id → Quint.Map.get ls' i = Quint.Map.get ls i ∨
      (i = «model::activeLease» L ls t ∧ (Quint.Map.get ls' i).released = true ∧
        (Quint.Map.get ls' i).created = (Quint.Map.get ls i).created ∧
        (Quint.Map.get ls' i).taskId = (Quint.Map.get ls i).taskId))
    (hact : (Quint.Map.get ts t).status ≠ .TQueued → «model::activeLease» L ls t ∈ L →
      «model::activeLease» L ls t ≠ id → (Quint.Map.get ls' («model::activeLease» L ls t)).released = true) :
    Inv1 L T ts' ls' := by
  -- an unreleased lease of `t` other than the new one is the active lease, which the step released
  have key : ∀ j ∈ L, j ≠ id → (Quint.Map.get ls' j).created = true → (Quint.Map.get ls' j).released = false →
      (Quint.Map.get ls' j).taskId = t → False := by
    intro j hj hne h1 h2 h3
    rcases hother j hj hne with he | ⟨_, hrel, _, _⟩
    · rw [he] at h1 h2 h3
      by_cases hq : (Quint.Map.get ts t).status = .TQueued
      · exact h.queued j hj h1 h2 (h3 ▸ ht) (h3 ▸ hq)
      · have hu : «model::activeLease» L ls t = j :=
          activeLease_eq hj h1 h2 h3 (h.big j hj h1) (fun k hk k1 k2 k3 => h.uniq k hk j hj k1 k2 h1 h2 (k3.trans h3.symm))
        have := hact hq (hu ▸ hj) (hu ▸ hne)
        rw [hu, he] at this
        rw [this] at h2
        exact Bool.noConfusion h2
    · rw [hrel] at h2; exact Bool.noConfusion h2
  constructor
  · intro i hi j hj h1 h2 h3 h4 h5
    by_cases hii : i = id
    · by_cases hjj : j = id
      · exact hii.trans hjj.symm
      · exact (key j hj hjj h3 h4 (h5 ▸ hii ▸ hnew (hii ▸ hi))).elim
    · by_cases hjj : j = id
      · exact (key i hi hii h1 h2 (h5.trans (hjj ▸ hnew (hjj ▸ hj)))).elim
      · rcases hother i hi hii with ei | ⟨_, ri, _, _⟩
        · rcases hother j hj hjj with ej | ⟨_, rj, _, _⟩
          · rw [ei] at h1 h2 h5; rw [ej] at h3 h4 h5
            exact h.uniq i hi j hj h1 h2 h3 h4 h5
          · rw [rj] at h4; exact Bool.noConfusion h4
        · rw [ri] at h2; exact Bool.noConfusion h2
  · intro i hi h1 h2 h3 hq
    by_cases hii : i = id
    · subst hii
      rw [hnew hi, hts_t] at hq
      exact TaskStatus.noConfusion hq
    · by_cases htk : (Quint.Map.get ls' i).taskId = t
      · exact key i hi hii h1 h2 htk
      · rw [hts _ htk] at hq
        rcases hother i hi hii with ei | ⟨_, ri, _, _⟩
        · rw [ei] at h1 h2 h3 hq
          exact h.queued i hi h1 h2 h3 hq
        · rw [ri] at h2; exact Bool.noConfusion h2
  · intro i hi h1
    by_cases hii : i = id
    · exact hii ▸ hid_big
    · rcases hother i hi hii with ei | ⟨_, _, ci, _⟩
      · rw [ei] at h1; exact h.big i hi h1
      · rw [ci] at h1; exact h.big i hi h1

/-- info: 'props.inv1_claim' depends on axioms: [propext, Classical.choice, Quot.sound] -/
#guard_msgs in
#print axioms inv1_claim

/-- Recording the expiry of created, unreleased leases keeps `Inv1`. -/
theorem inv1_expire {L T dead : Quint.Set Int} {ts : Quint.Map Int Task} {ls : Quint.Map Int Lease} {MAXA : Int}
    (h : Inv1 L T ts ls) (hd : DeadOk L ls dead) :
    Inv1 L T («model::expireTasks» T MAXA ts ls dead) («model::expireLeases» L ls dead) := by
  refine inv1_frame_w h shrinks_expire ?_
  intro i hi h1 h2 h3 hq
  by_cases hm : i ∈ dead
  · rw [expL_in hi hm] at h2; simp at h2
  · rw [expL_out hi hm] at h1 h2 h3 hq ⊢
    by_cases hk : ∃ k ∈ dead, (Quint.Map.get ls k).taskId = (Quint.Map.get ls i).taskId
    · obtain ⟨k, hk, hku⟩ := hk
      obtain ⟨hkL, hkc, hkr⟩ := hd k hk
      exact absurd (h.uniq k hkL i hi hkc hkr h1 h2 hku ▸ hk) hm
    · rw [expT_out h3 (fun k hk' he => hk ⟨k, hk', he⟩)] at hq
      exact hq

/-- info: 'props.inv1_expire' depends on axioms: [propext, Classical.choice, Quot.sound] -/
#guard_msgs in
#print axioms inv1_expire

theorem inv1_init {TASKS WORKERS SESSION_IDS LEASE_IDS : Std.ExtTreeSet Int compare}
    {MAX_SEQ TTL MAX_TIME MAX_ATTEMPTS : Int}
    {th : Theory TASKS WORKERS SESSION_IDS LEASE_IDS MAX_SEQ TTL MAX_TIME MAX_ATTEMPTS} {s}
    (h : Initial th s) : Inv1 LEASE_IDS TASKS s.tasks s.leases := by
  cases h
  constructor <;> intro i hi <;> simp [Quint.Map.get_mapBy _ hi, «model::NO_LEASE»]

/-- info: 'props.inv1_init' depends on axioms: [propext, Classical.choice, Quot.sound] -/
#guard_msgs in
#print axioms inv1_init

theorem inv1_step {TASKS WORKERS SESSION_IDS LEASE_IDS : Std.ExtTreeSet Int compare}
    {MAX_SEQ TTL MAX_TIME MAX_ATTEMPTS : Int}
    {th : Theory TASKS WORKERS SESSION_IDS LEASE_IDS MAX_SEQ TTL MAX_TIME MAX_ATTEMPTS} {s s'}
    (h : Inv1 LEASE_IDS TASKS s.tasks s.leases) (hs : Step th s s') : Inv1 LEASE_IDS TASKS s'.tasks s'.leases := by
  cases hs with
  | claim_refuse_commitR => exact h
  | claim_recordR_commitR => exact inv1_expire h deadOk_deadOf
  | claim_commitR seqs results t ht w hw l hl x hx hseqs hres pay hpay c hc h1 h2 h3 =>
    refine inv1_claim
      (id := «model::minOf» (Quint.Set.filter LEASE_IDS fun i => !(Quint.Map.get s.leases i).created) «model::BIG»)
      h ht (by simp) (fun u hu => Quint.Map.get_put_of_ne _ (Ne.symm hu)) (minOf_le_dflt _ _) ?_ ?_ ?_
    · intro hid
      simp [Quint.Map.get_mapBy _ hid]
    · intro i hi hne
      simp only [Quint.Map.get_mapBy _ hi]
      rw [if_neg hne]
      split
      · next hcnd => exact Or.inr ⟨hcnd.2, rfl, rfl, rfl⟩
      · exact Or.inl rfl
    · intro hq ha hne
      have hC := h2 hq
      simp only [Quint.Map.get_mapBy _ ha]
      rw [if_neg hne]
      split
      · rfl
      · next hn => exact (hn ⟨hC, trivial⟩).elim
  | renew_commitR =>
    exact inv1_frame h (shrinks_setBy fun _ => ⟨rfl, rfl, id⟩) fun _ _ hq => hq
  | renew_recordR_commitR => exact inv1_expire h (deadOk_single ‹_›)
  | renew_refuse_commitR => exact h
  | openSession_refuse_commitR_6 => exact h
  | openSession_refuse_commitR_7 => exact h
  | openSession_refuse_commitR_8 => exact h
  | openSession_commitR =>
    refine inv1_frame h (shrinks_refl _ _) fun u _ hq => ?_
    rw [Quint.Map.get_setBy] at hq
    split at hq
    · next he =>
      subst he
      split at hq
      · simp at hq
      · exact hq
    · exact hq
  | openSession_recordR_commitR => exact inv1_expire h (deadOk_single ‹_›)
  | openSession_refuse_commitR_11 => exact h
  | ingest_refuse_commitR_12 => exact h
  | ingest_refuse_commitR_13 => exact h
  | ingest_refuse_commitR_14 => exact h
  | ingest_refuse_commitR_15 => exact h
  | ingest_refuse_commitR_16 => exact h
  | ingest_commitR_17 =>
    refine inv1_frame h (shrinks_setBy fun _ => ⟨rfl, rfl, fun hr => by simp at hr⟩) fun u _ hq =>
      tasks_setBy (fun _ hk => ?_) u hq
    revert hk
    split <;> simp
  | ingest_commitR_18 => exact h
  | ingest_recordR_commitR => exact inv1_expire h (deadOk_single ‹_›)
  | ingest_refuse_commitR_20 => exact h
  | cancel_refuse_commitR => exact h
  | cancel_recordR_commitR => exact inv1_expire h deadOk_deadOf
  | cancel_commitR =>
    refine inv1_frame h (shrinks_mapBy fun i _ => by split <;> simp) fun u _ hq => ?_
    rw [Quint.Map.get_put] at hq
    split at hq
    · simp at hq
    · exact hq
  | read_recordR_commitR => exact inv1_expire h deadOk_deadOf
  | sweep_recordR_commitR => exact inv1_expire h deadOk_deadAt
  | tick =>
    refine inv1_expire h (deadOk_tick fun i hi => ?_)
    simp only [Bool.and_eq_true, Bool.not_eq_true'] at hi
    exact ⟨hi.1.1.1.1, hi.1.1.1.2⟩
  | idle_refuse_commitR => exact h

/-- info: 'props.inv1_step' depends on axioms: [propext, Classical.choice, Quot.sound] -/
#guard_msgs in
#print axioms inv1_step

theorem size_le_one {α : Type} [Ord α] [Std.TransCmp (compare : α → α → Ordering)]
    [Std.LawfulEqCmp (compare : α → α → Ordering)] {A : Quint.Set α} (h : ∀ i ∈ A, ∀ j ∈ A, i = j) :
    Quint.Set.size A ≤ 1 := by
  by_cases hne : ∃ j, j ∈ A
  · obtain ⟨j, hj⟩ := hne
    have hs := Quint.Set.size_le_of_subseteq (s := A) (t := Quint.Set.ofList [j])
      (fun i hi => by rw [Quint.Set.mem_ofList]; exact List.mem_singleton.mpr (h i hi j hj))
    rw [Quint.Set.size_ofList (by simp)] at hs
    simpa using hs
  · have hs := Quint.Set.size_le_of_subseteq (s := A) (t := Quint.Set.ofList ([] : List α))
      (fun i hi => (hne ⟨i, hi⟩).elim)
    rw [Quint.Set.size_ofList (by simp)] at hs
    simp at hs
    omega

/-- info: 'props.size_le_one' depends on axioms: [propext, Classical.choice, Quot.sound] -/
#guard_msgs in
#print axioms size_le_one

theorem inv_C1_holds : holds% inv_C1 := by
  intro TASKS WORKERS SESSION_IDS LEASE_IDS MAX_SEQ TTL MAX_TIME MAX_ATTEMPTS th st hr
  have h := reachable_induction (P := fun _ s => Inv1 LEASE_IDS TASKS s.tasks s.leases)
    (fun _ _ _ hi => inv1_init hi) (fun _ _ _ _ hP hst => inv1_step hP hst) th st hr
  show ∀ t ∈ TASKS, Quint.Set.size (Quint.Set.filter LEASE_IDS fun i =>
    isUnreleased (Quint.Map.get st.leases i) && decide ((Quint.Map.get st.leases i).taskId = t)) ≤ 1
  intro t _
  apply size_le_one
  intro i hi j hj
  simp only [Quint.Set.mem_filter, isUnreleased, Bool.and_eq_true, Bool.not_eq_true', decide_eq_true_eq] at hi hj
  exact h.uniq i hi.1 j hj.1 hi.2.1.1 hi.2.1.2 hj.2.1.1 hj.2.1.2 (hi.2.2.trans hj.2.2.symm)


/-! ## ingestEvents' prefix -/

theorem lastTaken_ge (M cur : Int) (seqs results : Quint.Set Int) :
    cur ≤ «model::lastTaken» M cur seqs results := by
  unfold «model::lastTaken»
  refine Quint.Set.fold_induction (P := fun a => cur ≤ a) (Int.le_refl cur) ?_
  intro acc x _ h
  unfold «model::maxInt»
  split <;> rename_i hh <;> simp only [decide_eq_true_eq] at hh <;> omega

/-- info: 'props.lastTaken_ge' depends on axioms: [propext, Classical.choice, Quot.sound] -/
#guard_msgs in
#print axioms lastTaken_ge

theorem lastTaken_le (M cur : Int) (seqs results : Quint.Set Int) :
    «model::lastTaken» M cur seqs results ≤ max cur M := by
  unfold «model::lastTaken»
  refine Quint.Set.fold_induction (P := fun a => a ≤ max cur M) (by omega) ?_
  intro acc x hx h
  simp only [Quint.Set.mem_filter, Quint.Set.mem_to] at hx
  unfold «model::maxInt»
  split <;> omega

/-- info: 'props.lastTaken_le' depends on axioms: [propext, Classical.choice, Quot.sound] -/
#guard_msgs in
#print axioms lastTaken_le

theorem lastTaken_taken {M cur : Int} {seqs results : Quint.Set Int}
    (hgt : «model::lastTaken» M cur seqs results > cur) :
    «model::takenUpTo» M cur seqs results («model::lastTaken» M cur seqs results) = true := by
  have key : «model::lastTaken» M cur seqs results = cur ∨
      «model::takenUpTo» M cur seqs results («model::lastTaken» M cur seqs results) = true := by
    unfold «model::lastTaken»
    refine Quint.Set.fold_induction (P := fun a => a = cur ∨ «model::takenUpTo» M cur seqs results a = true)
      (Or.inl rfl) ?_
    intro acc x hx h
    simp only [Quint.Set.mem_filter] at hx
    unfold «model::maxInt»
    split
    · exact h
    · exact Or.inr hx.2
  rcases key with h | h
  · omega
  · exact h

/-- info: 'props.lastTaken_taken' depends on axioms: [propext, Classical.choice, Quot.sound] -/
#guard_msgs in
#print axioms lastTaken_taken

theorem lastTaken_noResult {M cur : Int} {seqs results : Quint.Set Int}
    (hgt : «model::lastTaken» M cur seqs results > cur) :
    ∀ j, 1 ≤ j → j ≤ M → cur < j → j < «model::lastTaken» M cur seqs results → j ∉ results := by
  have ht := lastTaken_taken hgt
  simp only [«model::takenUpTo», Bool.and_eq_true, decide_eq_true_eq, Quint.Set.forall_eq_true,
    Quint.Set.mem_to, Bool.or_eq_true, Bool.not_eq_true', Bool.and_eq_false_iff, decide_eq_false_iff_not,
    Quint.Set.mem_eq_true] at ht
  intro j h1 h2 h3 h4 hj
  have := ht.2 j ⟨h1, h2⟩
  grind

/-- info: 'props.lastTaken_noResult' depends on axioms: [propext, Classical.choice, Quot.sound] -/
#guard_msgs in
#print axioms lastTaken_noResult

theorem lastTaken_contig {M cur : Int} {seqs results : Quint.Set Int}
    (hgt : «model::lastTaken» M cur seqs results > cur) :
    ∀ j, 1 ≤ j → j ≤ M → cur < j → j ≤ «model::lastTaken» M cur seqs results → j ∈ seqs := by
  have ht := lastTaken_taken hgt
  simp only [«model::takenUpTo», Bool.and_eq_true, decide_eq_true_eq, Quint.Set.forall_eq_true,
    Quint.Set.mem_to, Bool.or_eq_true, Bool.not_eq_true', Bool.and_eq_false_iff, decide_eq_false_iff_not,
    Quint.Set.mem_eq_true] at ht
  intro j h1 h2 h3 h4
  have := ht.1.2 j ⟨h1, h2⟩
  grind

/-- info: 'props.lastTaken_contig' depends on axioms: [propext, Classical.choice, Quot.sound] -/
#guard_msgs in
#print axioms lastTaken_contig

theorem sessionStatusOf_ne (p : Payload) : «model::sessionStatusOf» p ≠ .SRunning := by
  unfold «model::sessionStatusOf»
  split
  · simp
  · split <;> simp

/-- info: 'props.sessionStatusOf_ne' depends on axioms: [propext] -/
#guard_msgs in
#print axioms sessionStatusOf_ne

/-! ## C3: one result item per session, last, and nothing after it -/

/-- The event invariants: a stored item belongs to an opened session of the instance and is at or below its
cursor; a result item is at the cursor and its session is no longer running; a session stores one item per seq. -/
structure Inv3 (S : Quint.Set Int) (ss : Quint.Map Int Session) (evs : Quint.Set Event) : Prop where
  ses : ∀ e ∈ evs, e.sessionId ∈ S
  opened : ∀ e ∈ evs, (Quint.Map.get ss e.sessionId).opened = true
  le : ∀ e ∈ evs, e.seq ≤ (Quint.Map.get ss e.sessionId).lastEventSeq
  res : ∀ e ∈ evs, e.isResult = true →
    e.seq = (Quint.Map.get ss e.sessionId).lastEventSeq ∧ (Quint.Map.get ss e.sessionId).status ≠ .SRunning
  uniq : ∀ e₁ ∈ evs, ∀ e₂ ∈ evs, e₁.sessionId = e₂.sessionId → e₁.seq = e₂.seq → e₁ = e₂

theorem inv3_frame {S : Quint.Set Int} {ss ss' : Quint.Map Int Session} {evs : Quint.Set Event}
    (h : Inv3 S ss evs)
    (hf : ∀ y ∈ S, (Quint.Map.get ss' y).opened = (Quint.Map.get ss y).opened ∧
      (Quint.Map.get ss' y).lastEventSeq = (Quint.Map.get ss y).lastEventSeq ∧
      ((Quint.Map.get ss' y).status = .SRunning → (Quint.Map.get ss y).status = .SRunning)) :
    Inv3 S ss' evs := by
  constructor
  · exact h.ses
  · intro e he; rw [(hf _ (h.ses e he)).1]; exact h.opened e he
  · intro e he; rw [(hf _ (h.ses e he)).2.1]; exact h.le e he
  · intro e he hr
    obtain ⟨_, b, c⟩ := hf _ (h.ses e he)
    obtain ⟨r1, r2⟩ := h.res e he hr
    exact ⟨r1.trans b.symm, fun hs => r2 (c hs)⟩
  · exact h.uniq

/-- info: 'props.inv3_frame' depends on axioms: [propext, Classical.choice, Quot.sound] -/
#guard_msgs in
#print axioms inv3_frame

theorem ses_ite {P : Prop} {_ : Decidable P} {s r : Session}
    (hr : r.opened = s.opened ∧ r.lastEventSeq = s.lastEventSeq ∧ r.status ≠ .SRunning) :
    (if P then r else s).opened = s.opened ∧ (if P then r else s).lastEventSeq = s.lastEventSeq ∧
      ((if P then r else s).status = .SRunning → s.status = .SRunning) := by
  by_cases hp : P
  · simp only [hp, ↓reduceIte]; exact ⟨hr.1, hr.2.1, fun h => absurd h hr.2.2⟩
  · simp [hp]

/-- info: 'props.ses_ite' depends on axioms: [propext] -/
#guard_msgs in
#print axioms ses_ite

theorem ses_mapBy {S : Quint.Set Int} {ss : Quint.Map Int Session} {f : Int → Session}
    (hf : ∀ y ∈ S, (f y).opened = (Quint.Map.get ss y).opened ∧
      (f y).lastEventSeq = (Quint.Map.get ss y).lastEventSeq ∧
      ((f y).status = .SRunning → (Quint.Map.get ss y).status = .SRunning)) :
    ∀ y ∈ S, (Quint.Map.get (Quint.Map.mapBy S f) y).opened = (Quint.Map.get ss y).opened ∧
      (Quint.Map.get (Quint.Map.mapBy S f) y).lastEventSeq = (Quint.Map.get ss y).lastEventSeq ∧
      ((Quint.Map.get (Quint.Map.mapBy S f) y).status = .SRunning → (Quint.Map.get ss y).status = .SRunning) := by
  intro y hy
  rw [Quint.Map.get_mapBy _ hy]
  exact hf y hy

/-- info: 'props.ses_mapBy' depends on axioms: [propext, Classical.choice, Quot.sound] -/
#guard_msgs in
#print axioms ses_mapBy

theorem inv3_put_fresh {S : Quint.Set Int} {ss : Quint.Map Int Session} {evs : Quint.Set Event} {x : Int}
    {v : Session} (h : Inv3 S ss evs) (hx : ¬(Quint.Map.get ss x).opened = true) :
    Inv3 S (Quint.Map.put ss x v) evs := by
  have hne : ∀ e ∈ evs, x ≠ e.sessionId := fun e he hxe => hx (by rw [hxe]; exact h.opened e he)
  constructor
  · exact h.ses
  · intro e he; rw [Quint.Map.get_put_of_ne _ (hne e he)]; exact h.opened e he
  · intro e he; rw [Quint.Map.get_put_of_ne _ (hne e he)]; exact h.le e he
  · intro e he hr; rw [Quint.Map.get_put_of_ne _ (hne e he)]; exact h.res e he hr
  · exact h.uniq

/-- info: 'props.inv3_put_fresh' depends on axioms: [propext, Classical.choice, Quot.sound] -/
#guard_msgs in
#print axioms inv3_put_fresh

theorem inv3_ingest {S : Quint.Set Int} {ss : Quint.Map Int Session} {evs : Quint.Set Event}
    {x : Int} {seqs results : Quint.Set Int} {last : Int} {pay : Payload} {v : Session}
    (h : Inv3 S ss evs) (hx : x ∈ S) (hop : (Quint.Map.get ss x).opened = true)
    (hrun : (Quint.Map.get ss x).status = .SRunning)
    (hcur : (Quint.Map.get ss x).lastEventSeq ≤ last)
    (hvop : v.opened = true) (hvlast : v.lastEventSeq = last)
    (hres : ∀ k ∈ seqs, (Quint.Map.get ss x).lastEventSeq < k → k ≤ last → k ∈ results →
      k = last ∧ v.status ≠ .SRunning) :
    Inv3 S (Quint.Map.put ss x v)
      (Quint.Set.union evs
        ((seqs.filter fun k => decide (k > (Quint.Map.get ss x).lastEventSeq) && decide (k ≤ last)).map
          fun k => Event.mk (Quint.Set.mem k results)
            (if Quint.Set.mem k results = true then pay else Payload.PNone) k x)) := by
  have hnew : ∀ e, e ∈ ((seqs.filter fun k => decide (k > (Quint.Map.get ss x).lastEventSeq) &&
          decide (k ≤ last)).map
          fun k => Event.mk (Quint.Set.mem k results)
            (if Quint.Set.mem k results = true then pay else Payload.PNone) k x) →
      e.sessionId = x ∧ (Quint.Map.get ss x).lastEventSeq < e.seq ∧ e.seq ≤ last ∧ e.seq ∈ seqs ∧
        (e.isResult = true ↔ e.seq ∈ results) := by
    intro e he
    simp only [Quint.Set.mem_map, Quint.Set.mem_filter, Bool.and_eq_true, decide_eq_true_eq] at he
    obtain ⟨k, ⟨hk, hk1, hk2⟩, rfl⟩ := he
    exact ⟨rfl, hk1, hk2, hk, by simp⟩
  have hold : ∀ e ∈ evs, e.sessionId = x → e.seq ≤ (Quint.Map.get ss x).lastEventSeq ∧ e.isResult = false := by
    intro e he hex
    refine ⟨hex ▸ h.le e he, ?_⟩
    cases hr : e.isResult
    · rfl
    · exact ((h.res e he hr).2 (by rw [hex]; exact hrun)).elim
  have hget : ∀ y, Quint.Map.get (Quint.Map.put ss x v) y = if x = y then v else Quint.Map.get ss y :=
    fun y => Quint.Map.get_put ss x y v
  constructor
  · intro e he
    rcases (Quint.Set.mem_union e _ _).mp he with he | he
    · exact h.ses e he
    · exact (hnew e he).1 ▸ hx
  · intro e he
    rw [hget]
    rcases (Quint.Set.mem_union e _ _).mp he with he | he
    · split
      · exact hvop
      · exact h.opened e he
    · rw [if_pos (hnew e he).1.symm]; exact hvop
  · intro e he
    rw [hget]
    rcases (Quint.Set.mem_union e _ _).mp he with he | he
    · split
      · next hxe => rw [hvlast]; exact Int.le_trans (hold e he hxe.symm).1 hcur
      · exact h.le e he
    · obtain ⟨hs, _, hle, _⟩ := hnew e he
      rw [if_pos hs.symm, hvlast]; exact hle
  · intro e he hr
    rw [hget]
    rcases (Quint.Set.mem_union e _ _).mp he with he | he
    · split
      · next hxe => rw [(hold e he hxe.symm).2] at hr; exact Bool.noConfusion hr
      · exact h.res e he hr
    · obtain ⟨hs, hlt, hle, hk, hiff⟩ := hnew e he
      rw [if_pos hs.symm, hvlast]
      exact hres e.seq hk hlt hle (hiff.mp hr)
  · intro e₁ he₁ e₂ he₂ hsid hseq
    rcases (Quint.Set.mem_union e₁ _ _).mp he₁ with h1 | h1 <;>
      rcases (Quint.Set.mem_union e₂ _ _).mp he₂ with h2 | h2
    · exact h.uniq e₁ h1 e₂ h2 hsid hseq
    · obtain ⟨hs, hlt, _⟩ := hnew e₂ h2
      have := (hold e₁ h1 (hsid.trans hs)).1
      omega
    · obtain ⟨hs, hlt, _⟩ := hnew e₁ h1
      have := (hold e₂ h2 (hsid.symm.trans hs)).1
      omega
    · simp only [Quint.Set.mem_map, Quint.Set.mem_filter] at h1 h2
      obtain ⟨k₁, _, rfl⟩ := h1
      obtain ⟨k₂, _, rfl⟩ := h2
      simp only at hseq
      subst hseq
      rfl

/-- info: 'props.inv3_ingest' depends on axioms: [propext, Classical.choice, Quot.sound] -/
#guard_msgs in
#print axioms inv3_ingest

/-- After a step of `ingest` on a running session `x`, which stores items of `x` only, every session that had a
result item before has the same items. -/
theorem step3_ingest {S : Quint.Set Int} {ss : Quint.Map Int Session} {evs R : Quint.Set Event} {x : Int}
    (h : Inv3 S ss evs) (hrun : (Quint.Map.get ss x).status = .SRunning) (hR : ∀ e ∈ R, e.sessionId = x) :
    ∀ y ∈ S, resultRowsOf evs y ≠ Quint.Set.ofList [] → rowsOf (Quint.Set.union evs R) y = rowsOf evs y := by
  intro y _ hy
  have hyx : y ≠ x := by
    intro hyx
    subst hyx
    apply hy
    apply Std.ExtTreeSet.ext_mem
    intro e
    simp only [resultRowsOf, Quint.Set.mem_filter, Quint.Set.mem_ofList, List.not_mem_nil, iff_false,
      Bool.and_eq_true, decide_eq_true_eq]
    rintro ⟨he, hsid, hr⟩
    exact (h.res e he hr).2 (by rw [hsid]; exact hrun)
  apply Std.ExtTreeSet.ext_mem
  intro e
  simp only [rowsOf, Quint.Set.mem_filter, Quint.Set.mem_union, decide_eq_true_eq]
  constructor
  · rintro ⟨he | he, hsid⟩
    · exact ⟨he, hsid⟩
    · exact (hyx (hsid.symm.trans (hR e he))).elim
  · rintro ⟨he, hsid⟩
    exact ⟨Or.inl he, hsid⟩

/-- info: 'props.step3_ingest' depends on axioms: [propext, Classical.choice, Quot.sound] -/
#guard_msgs in
#print axioms step3_ingest

theorem seqs_bound {M : Int} {seqs : Quint.Set Int}
    (h : seqs ∈ (Quint.Set.to 1 M).powerset.exclude (Quint.Set.ofList [Quint.Set.ofList []])) :
    ∀ k ∈ seqs, 1 ≤ k ∧ k ≤ M := by
  intro k hk
  simp only [Quint.Set.mem_exclude, Quint.Set.mem_powerset, Quint.Set.mem_to] at h
  exact h.1 k hk

/-- info: 'props.seqs_bound' depends on axioms: [propext, Classical.choice, Quot.sound] -/
#guard_msgs in
#print axioms seqs_bound

/-- C3's pair: the event invariants, and C3's step part. -/
def P3 (S : Quint.Set Int) (ss : Quint.Map Int Session) (evs prevEvs : Quint.Set Event) : Prop :=
  Inv3 S ss evs ∧ ∀ y ∈ S, resultRowsOf prevEvs y ≠ Quint.Set.ofList [] → rowsOf evs y = rowsOf prevEvs y

theorem inv3_init {TASKS WORKERS SESSION_IDS LEASE_IDS : Std.ExtTreeSet Int compare}
    {MAX_SEQ TTL MAX_TIME MAX_ATTEMPTS : Int}
    {th : Theory TASKS WORKERS SESSION_IDS LEASE_IDS MAX_SEQ TTL MAX_TIME MAX_ATTEMPTS} {s}
    (h : Initial th s) : P3 SESSION_IDS s.sessions s.events s.prevEvents := by
  cases h
  refine ⟨?_, fun _ _ _ => rfl⟩
  constructor <;> intro e he <;> simp at he

/-- info: 'props.inv3_init' depends on axioms: [propext, Classical.choice, Quot.sound] -/
#guard_msgs in
#print axioms inv3_init


/-- A recording step keeps the `Inv3`/`Inv5` frame of every session. -/
theorem expS_frame3 {S dead : Quint.Set Int} {ss : Quint.Map Int Session} :
    ∀ y ∈ S, (Quint.Map.get («model::expireSessions» S ss dead) y).opened = (Quint.Map.get ss y).opened ∧
      (Quint.Map.get («model::expireSessions» S ss dead) y).lastEventSeq = (Quint.Map.get ss y).lastEventSeq ∧
      ((Quint.Map.get («model::expireSessions» S ss dead) y).status = .SRunning →
        (Quint.Map.get ss y).status = .SRunning) := by
  intro y hy
  obtain ⟨a, _, _, b, c, _⟩ := expS_frame (dead := dead) (ss := ss) y hy
  refine ⟨a, b, fun hr => Classical.byContradiction fun hn => ?_⟩
  rw [c hn] at hr
  exact hn hr

/-- info: 'props.expS_frame3' depends on axioms: [propext, Classical.choice, Quot.sound] -/
#guard_msgs in
#print axioms expS_frame3

theorem inv3_step {TASKS WORKERS SESSION_IDS LEASE_IDS : Std.ExtTreeSet Int compare}
    {MAX_SEQ TTL MAX_TIME MAX_ATTEMPTS : Int}
    {th : Theory TASKS WORKERS SESSION_IDS LEASE_IDS MAX_SEQ TTL MAX_TIME MAX_ATTEMPTS} {s s'}
    (h : P3 SESSION_IDS s.sessions s.events s.prevEvents) (hs : Step th s s') :
    P3 SESSION_IDS s'.sessions s'.events s'.prevEvents := by
  cases hs with
  | claim_refuse_commitR => exact ⟨h.1, fun _ _ _ => rfl⟩
  | claim_recordR_commitR => exact ⟨inv3_frame h.1 expS_frame3, fun _ _ _ => rfl⟩
  | claim_commitR =>
    exact ⟨inv3_frame h.1 (ses_mapBy fun _ _ => ses_ite ⟨rfl, rfl, by simp⟩), fun _ _ _ => rfl⟩
  | renew_commitR => exact ⟨h.1, fun _ _ _ => rfl⟩
  | renew_recordR_commitR => exact ⟨inv3_frame h.1 expS_frame3, fun _ _ _ => rfl⟩
  | renew_refuse_commitR => exact ⟨h.1, fun _ _ _ => rfl⟩
  | openSession_refuse_commitR_6 => exact ⟨h.1, fun _ _ _ => rfl⟩
  | openSession_refuse_commitR_7 => exact ⟨h.1, fun _ _ _ => rfl⟩
  | openSession_refuse_commitR_8 => exact ⟨h.1, fun _ _ _ => rfl⟩
  | openSession_commitR seqs results t ht w hw l hl x hx hseqs hres pay hpay c hc h1 h2 h3 h4 =>
    exact ⟨inv3_put_fresh h.1 h3, fun _ _ _ => rfl⟩
  | openSession_recordR_commitR => exact ⟨inv3_frame h.1 expS_frame3, fun _ _ _ => rfl⟩
  | openSession_refuse_commitR_11 => exact ⟨h.1, fun _ _ _ => rfl⟩
  | ingest_refuse_commitR_12 => exact ⟨h.1, fun _ _ _ => rfl⟩
  | ingest_refuse_commitR_13 => exact ⟨h.1, fun _ _ _ => rfl⟩
  | ingest_refuse_commitR_14 => exact ⟨h.1, fun _ _ _ => rfl⟩
  | ingest_refuse_commitR_15 => exact ⟨h.1, fun _ _ _ => rfl⟩
  | ingest_refuse_commitR_16 => exact ⟨h.1, fun _ _ _ => rfl⟩
  | ingest_commitR_17 seqs results t ht w hw l hl x hx hseqs hres pay hpay c hc hop hwk hlk k hk hkgt hhold hrun
      hbad hgt hmem =>
    refine ⟨inv3_ingest h.1 hx hop hrun (lastTaken_ge _ _ _ _) hop rfl ?_,
      step3_ingest h.1 hrun ?_⟩
    · intro j hj hlt hle hjr
      refine ⟨?_, sessionStatusOf_ne _⟩
      have hb := seqs_bound hseqs j hj
      by_contra hne
      exact lastTaken_noResult hgt j hb.1 hb.2 hlt (by omega) hjr
    · intro e he
      simp only [Quint.Set.mem_map] at he
      obtain ⟨_, _, rfl⟩ := he
      rfl
  | ingest_commitR_18 seqs results t ht w hw l hl x hx hseqs hres pay hpay c hc hop hwk hlk k hk hkgt hhold hrun
      hbad hnt =>
    refine ⟨inv3_ingest h.1 hx hop hrun (lastTaken_ge _ _ _ _) hop rfl ?_,
      step3_ingest h.1 hrun ?_⟩
    · intro j hj hlt hle hjr
      exfalso
      have hb := seqs_bound hseqs j hj
      have hgt : «model::lastTaken» MAX_SEQ (Quint.Map.get s.sessions x).lastEventSeq seqs results >
          (Quint.Map.get s.sessions x).lastEventSeq := by omega
      by_cases hjl : j = «model::lastTaken» MAX_SEQ (Quint.Map.get s.sessions x).lastEventSeq seqs results
      · subst hjl
        exact hnt hgt (by simpa using hjr)
      · exact lastTaken_noResult hgt j hb.1 hb.2 hlt (by omega) hjr
    · intro e he
      simp only [Quint.Set.mem_map] at he
      obtain ⟨_, _, rfl⟩ := he
      rfl
  | ingest_recordR_commitR => exact ⟨inv3_frame h.1 expS_frame3, fun _ _ _ => rfl⟩
  | ingest_refuse_commitR_20 => exact ⟨h.1, fun _ _ _ => rfl⟩
  | cancel_refuse_commitR => exact ⟨h.1, fun _ _ _ => rfl⟩
  | cancel_recordR_commitR => exact ⟨inv3_frame h.1 expS_frame3, fun _ _ _ => rfl⟩
  | cancel_commitR =>
    exact ⟨inv3_frame h.1 (ses_mapBy fun _ _ => ses_ite ⟨rfl, rfl, by simp⟩), fun _ _ _ => rfl⟩
  | read_recordR_commitR => exact ⟨inv3_frame h.1 expS_frame3, fun _ _ _ => rfl⟩
  | sweep_recordR_commitR => exact ⟨inv3_frame h.1 expS_frame3, fun _ _ _ => rfl⟩
  | tick => exact ⟨inv3_frame h.1 expS_frame3, fun _ _ _ => rfl⟩
  | idle_refuse_commitR => exact ⟨h.1, fun _ _ _ => rfl⟩

/-- info: 'props.inv3_step' depends on axioms: [propext, Classical.choice, Quot.sound] -/
#guard_msgs in
#print axioms inv3_step

theorem inv_C3_holds : holds% inv_C3 := by
  intro TASKS WORKERS SESSION_IDS LEASE_IDS MAX_SEQ TTL MAX_TIME MAX_ATTEMPTS th st hr
  have hP := reachable_induction (P := fun _ s => P3 SESSION_IDS s.sessions s.events s.prevEvents)
    (fun _ _ _ hi => inv3_init hi) (fun _ _ _ _ hP hst => inv3_step hP hst) th st hr
  show ∀ x ∈ SESSION_IDS, (Quint.Set.size (resultRowsOf st.events x) ≤ 1 ∧
      ∀ r ∈ resultRowsOf st.events x, ∀ e ∈ rowsOf st.events x, e.seq ≤ r.seq) ∧
    (resultRowsOf st.prevEvents x ≠ Quint.Set.ofList [] → rowsOf st.events x = rowsOf st.prevEvents x)
  intro x hx
  have h := hP.1
  refine ⟨⟨size_le_one ?_, ?_⟩, hP.2 x hx⟩
  · intro r₁ h₁ r₂ h₂
    simp only [resultRowsOf, Quint.Set.mem_filter, Bool.and_eq_true, decide_eq_true_eq] at h₁ h₂
    have e₁ := (h.res r₁ h₁.1 h₁.2.2).1
    have e₂ := (h.res r₂ h₂.1 h₂.2.2).1
    rw [h₁.2.1] at e₁
    rw [h₂.2.1] at e₂
    exact h.uniq r₁ h₁.1 r₂ h₂.1 (h₁.2.1.trans h₂.2.1.symm) (e₁.trans e₂.symm)
  · intro r hr e he
    simp only [resultRowsOf, rowsOf, Quint.Set.mem_filter, Bool.and_eq_true, decide_eq_true_eq] at hr he
    have h1 := (h.res r hr.1 hr.2.2).1
    have h2 := h.le e he.1
    rw [hr.2.1] at h1
    rw [he.2] at h2
    omega
/-! ## C5: the stored seqs of a session are 1 to its cursor, each once

`inv_C5` needs the approved `assume maxSeqNonNeg = MAX_SEQ >= 0` (the initial state has `lastEventSeq = 0`, which is
above a negative `MAX_SEQ`); Veil passes it to every step as `assumptions th` (`assm_ok`). -/

/-- C5's supporting invariants: every stored seq is at least 1, a session stores every seq from 1 to its cursor,
and the cursor is at most MAX_SEQ. -/
structure Inv5 (M : Int) (S : Quint.Set Int) (ss : Quint.Map Int Session) (evs : Quint.Set Event) : Prop where
  pos : ∀ e ∈ evs, 1 ≤ e.seq
  full : ∀ x ∈ S, ∀ k, 1 ≤ k → k ≤ (Quint.Map.get ss x).lastEventSeq →
    ∃ e ∈ evs, e.sessionId = x ∧ e.seq = k
  max : ∀ x ∈ S, (Quint.Map.get ss x).lastEventSeq ≤ M

theorem inv5_frame {M : Int} {S : Quint.Set Int} {ss ss' : Quint.Map Int Session} {evs : Quint.Set Event}
    (h : Inv5 M S ss evs)
    (hf : ∀ y ∈ S, (Quint.Map.get ss' y).opened = (Quint.Map.get ss y).opened ∧
      (Quint.Map.get ss' y).lastEventSeq = (Quint.Map.get ss y).lastEventSeq ∧
      ((Quint.Map.get ss' y).status = .SRunning → (Quint.Map.get ss y).status = .SRunning)) :
    Inv5 M S ss' evs :=
  ⟨h.pos, fun x hx k h1 h2 => h.full x hx k h1 (by rw [← (hf x hx).2.1]; exact h2),
    fun x hx => by rw [(hf x hx).2.1]; exact h.max x hx⟩

/-- info: 'props.inv5_frame' depends on axioms: [propext, Classical.choice, Quot.sound] -/
#guard_msgs in
#print axioms inv5_frame

theorem inv5_put_fresh {M : Int} {S : Quint.Set Int} {ss : Quint.Map Int Session} {evs : Quint.Set Event}
    {x : Int} {v : Session} (hM : 0 ≤ M) (h : Inv5 M S ss evs) (hv : v.lastEventSeq = 0) :
    Inv5 M S (Quint.Map.put ss x v) evs := by
  refine ⟨h.pos, fun y hy k h1 h2 => ?_, fun y hy => ?_⟩
  · rw [Quint.Map.get_put] at h2
    split at h2
    · rw [hv] at h2; omega
    · exact h.full y hy k h1 h2
  · rw [Quint.Map.get_put]
    split
    · rw [hv]; exact hM
    · exact h.max y hy

/-- info: 'props.inv5_put_fresh' depends on axioms: [propext, Classical.choice, Quot.sound] -/
#guard_msgs in
#print axioms inv5_put_fresh

theorem rows_spec {seqs results : Quint.Set Int} {cur last : Int} {pay : Payload} {x : Int} {R : Quint.Set Event}
    (hR : R = ((seqs.filter fun k => decide (k > cur) && decide (k ≤ last)).map
          fun k => Event.mk (Quint.Set.mem k results)
            (if Quint.Set.mem k results = true then pay else Payload.PNone) k x)) :
    (∀ e ∈ R, e.sessionId = x ∧ e.seq ∈ seqs) ∧
      (∀ k ∈ seqs, cur < k → k ≤ last → ∃ e ∈ R, e.sessionId = x ∧ e.seq = k) := by
  subst hR
  refine ⟨fun e he => ?_, fun k hk h1 h2 => ?_⟩
  · simp only [Quint.Set.mem_map, Quint.Set.mem_filter] at he
    obtain ⟨k, ⟨hk, _⟩, rfl⟩ := he
    exact ⟨rfl, hk⟩
  · refine ⟨_, (Quint.Set.mem_map _ _ _).mpr ⟨k, (Quint.Set.mem_filter _ _ _).mpr ⟨hk, ?_⟩, rfl⟩, rfl, rfl⟩
    simp only [Bool.and_eq_true, decide_eq_true_eq]
    exact ⟨h1, h2⟩

/-- info: 'props.rows_spec' depends on axioms: [propext, Classical.choice, Quot.sound] -/
#guard_msgs in
#print axioms rows_spec

theorem inv5_ingest {M : Int} {S : Quint.Set Int} {ss : Quint.Map Int Session} {evs R : Quint.Set Event}
    {x last : Int} {seqs : Quint.Set Int} {v : Session}
    (h : Inv5 M S ss evs) (hlast : last ≤ M) (hvlast : v.lastEventSeq = last)
    (hseqs : ∀ k ∈ seqs, 1 ≤ k ∧ k ≤ M)
    (hcontig : ∀ k, 1 ≤ k → (Quint.Map.get ss x).lastEventSeq < k → k ≤ last → k ∈ seqs)
    (hR : (∀ e ∈ R, e.sessionId = x ∧ e.seq ∈ seqs) ∧
      (∀ k ∈ seqs, (Quint.Map.get ss x).lastEventSeq < k → k ≤ last → ∃ e ∈ R, e.sessionId = x ∧ e.seq = k)) :
    Inv5 M S (Quint.Map.put ss x v) (Quint.Set.union evs R) := by
  refine ⟨fun e he => ?_, fun y hy k h1 h2 => ?_, fun y hy => ?_⟩
  · rcases (Quint.Set.mem_union e _ _).mp he with he | he
    · exact h.pos e he
    · exact (hseqs _ (hR.1 e he).2).1
  · rw [Quint.Map.get_put] at h2
    split at h2
    · next hxy =>
      subst hxy
      rw [hvlast] at h2
      by_cases hk : k ≤ (Quint.Map.get ss x).lastEventSeq
      · obtain ⟨e, he, hs, hq⟩ := h.full x hy k h1 hk
        exact ⟨e, (Quint.Set.mem_union e _ _).mpr (Or.inl he), hs, hq⟩
      · have hks := hcontig k h1 (by omega) h2
        obtain ⟨e, he, hs, hq⟩ := hR.2 k hks (by omega) h2
        exact ⟨e, (Quint.Set.mem_union e _ _).mpr (Or.inr he), hs, hq⟩
    · obtain ⟨e, he, hs, hq⟩ := h.full y hy k h1 h2
      exact ⟨e, (Quint.Set.mem_union e _ _).mpr (Or.inl he), hs, hq⟩
  · rw [Quint.Map.get_put]
    split
    · rw [hvlast]; exact hlast
    · exact h.max y hy

/-- info: 'props.inv5_ingest' depends on axioms: [propext, Classical.choice, Quot.sound] -/
#guard_msgs in
#print axioms inv5_ingest

theorem lastTaken_le_max {M cur : Int} {seqs results : Quint.Set Int} (hc : cur ≤ M) :
    «model::lastTaken» M cur seqs results ≤ M :=
  Int.le_trans (lastTaken_le M cur seqs results) (Int.max_le.mpr ⟨hc, Int.le_refl M⟩)

/-- info: 'props.lastTaken_le_max' depends on axioms: [propext, Classical.choice, Quot.sound] -/
#guard_msgs in
#print axioms lastTaken_le_max

theorem inv5_step {TASKS WORKERS SESSION_IDS LEASE_IDS : Std.ExtTreeSet Int compare}
    {MAX_SEQ TTL MAX_TIME MAX_ATTEMPTS : Int} (hM : 0 ≤ MAX_SEQ)
    {th : Theory TASKS WORKERS SESSION_IDS LEASE_IDS MAX_SEQ TTL MAX_TIME MAX_ATTEMPTS} {s s'}
    (h : Inv5 MAX_SEQ SESSION_IDS s.sessions s.events) (hs : Step th s s') :
    Inv5 MAX_SEQ SESSION_IDS s'.sessions s'.events := by
  cases hs with
  | claim_refuse_commitR => exact h
  | claim_recordR_commitR => exact inv5_frame h expS_frame3
  | claim_commitR =>
    exact inv5_frame h (ses_mapBy fun _ _ => ses_ite ⟨rfl, rfl, by simp⟩)
  | renew_commitR => exact h
  | renew_recordR_commitR => exact inv5_frame h expS_frame3
  | renew_refuse_commitR => exact h
  | openSession_refuse_commitR_6 => exact h
  | openSession_refuse_commitR_7 => exact h
  | openSession_refuse_commitR_8 => exact h
  | openSession_commitR => exact inv5_put_fresh hM h rfl
  | openSession_recordR_commitR => exact inv5_frame h expS_frame3
  | openSession_refuse_commitR_11 => exact h
  | ingest_refuse_commitR_12 => exact h
  | ingest_refuse_commitR_13 => exact h
  | ingest_refuse_commitR_14 => exact h
  | ingest_refuse_commitR_15 => exact h
  | ingest_refuse_commitR_16 => exact h
  | ingest_commitR_17 seqs results t ht w hw l hl x hx hseqs hres pay hpay c hc hop hwk hlk k hk hkgt hhold hrun
      hbad hgt hmem =>
    refine inv5_ingest h (lastTaken_le_max (h.max x hx)) rfl (seqs_bound hseqs) ?_ (rows_spec rfl)
    intro j h1 h2 h3
    exact lastTaken_contig (by omega) j h1 (Int.le_trans h3 (lastTaken_le_max (h.max x hx))) h2 h3
  | ingest_commitR_18 seqs results t ht w hw l hl x hx hseqs hres pay hpay c hc hop hwk hlk k hk hkgt hhold hrun
      hbad hnt =>
    refine inv5_ingest h (lastTaken_le_max (h.max x hx)) rfl (seqs_bound hseqs) ?_ (rows_spec rfl)
    intro j h1 h2 h3
    exact lastTaken_contig (by omega) j h1 (Int.le_trans h3 (lastTaken_le_max (h.max x hx))) h2 h3
  | ingest_recordR_commitR => exact inv5_frame h expS_frame3
  | ingest_refuse_commitR_20 => exact h
  | cancel_refuse_commitR => exact h
  | cancel_recordR_commitR => exact inv5_frame h expS_frame3
  | cancel_commitR =>
    exact inv5_frame h (ses_mapBy fun _ _ => ses_ite ⟨rfl, rfl, by simp⟩)
  | read_recordR_commitR => exact inv5_frame h expS_frame3
  | sweep_recordR_commitR => exact inv5_frame h expS_frame3
  | tick => exact inv5_frame h expS_frame3
  | idle_refuse_commitR => exact h

/-- info: 'props.inv5_step' depends on axioms: [propext, Classical.choice, Quot.sound] -/
#guard_msgs in
#print axioms inv5_step

theorem one_le_size {α : Type} [Ord α] [Std.TransCmp (compare : α → α → Ordering)]
    [Std.LawfulEqCmp (compare : α → α → Ordering)] {A : Quint.Set α} {e : α} (he : e ∈ A) :
    1 ≤ Quint.Set.size A := by
  have hs := Quint.Set.size_le_of_subseteq (s := Quint.Set.ofList [e]) (t := A)
    (fun i hi => by rw [Quint.Set.mem_ofList, List.mem_singleton] at hi; exact hi ▸ he)
  rw [Quint.Set.size_ofList (by simp)] at hs
  simpa using hs

/-- info: 'props.one_le_size' depends on axioms: [propext, Classical.choice, Quot.sound] -/
#guard_msgs in
#print axioms one_le_size

/-- `inv_C5` of the state `s`. -/
def C5At {TASKS WORKERS SESSION_IDS LEASE_IDS : Std.ExtTreeSet Int compare} {MAX_SEQ TTL MAX_TIME MAX_ATTEMPTS : Int}
    (_th : Theory TASKS WORKERS SESSION_IDS LEASE_IDS MAX_SEQ TTL MAX_TIME MAX_ATTEMPTS)
    (st : State (FieldAbstractType TASKS WORKERS SESSION_IDS LEASE_IDS MAX_SEQ TTL MAX_TIME MAX_ATTEMPTS)) : Prop :=
  ∀ x ∈ SESSION_IDS,
    ((∀ e ∈ rowsOf st.events x, 1 ≤ e.seq ∧ e.seq ≤ (Quint.Map.get st.sessions x).lastEventSeq) ∧
      ∀ k ∈ Quint.Set.to 1 MAX_SEQ, k ≤ (Quint.Map.get st.sessions x).lastEventSeq →
        (Quint.Set.filter (rowsOf st.events x) fun e => decide (e.seq = k)).size = 1) ∧
    (Quint.Map.get st.sessions x).lastEventSeq ≤ MAX_SEQ

/-- `C5At` is `inv_C5`: a proof of `C5At` in every reachable state of every instance is `holds% inv_C5`. -/
theorem inv_C5_holds_of
    (h : ∀ {TASKS WORKERS SESSION_IDS LEASE_IDS : Std.ExtTreeSet Int compare} {MAX_SEQ TTL MAX_TIME MAX_ATTEMPTS : Int}
      (th : Theory TASKS WORKERS SESSION_IDS LEASE_IDS MAX_SEQ TTL MAX_TIME MAX_ATTEMPTS) st,
      (relationalTransitionSystem TASKS WORKERS SESSION_IDS LEASE_IDS MAX_SEQ TTL MAX_TIME MAX_ATTEMPTS).reachable
        th st → C5At th st) :
    holds% inv_C5 := by
  intro TASKS WORKERS SESSION_IDS LEASE_IDS MAX_SEQ TTL MAX_TIME MAX_ATTEMPTS th st hr
  exact h th st hr

/-- info: 'props.inv_C5_holds_of' depends on axioms: [propext, Classical.choice, Quot.sound] -/
#guard_msgs in
#print axioms inv_C5_holds_of

/-- `inv_C5` in every reachable state, for every value of the constants the approved assumes accept. -/
theorem inv_C5_of {TASKS WORKERS SESSION_IDS LEASE_IDS : Std.ExtTreeSet Int compare}
    {MAX_SEQ TTL MAX_TIME MAX_ATTEMPTS : Int}
    (th : Theory TASKS WORKERS SESSION_IDS LEASE_IDS MAX_SEQ TTL MAX_TIME MAX_ATTEMPTS)
    (st : State (FieldAbstractType TASKS WORKERS SESSION_IDS LEASE_IDS MAX_SEQ TTL MAX_TIME MAX_ATTEMPTS))
    (hr : (relationalTransitionSystem TASKS WORKERS SESSION_IDS LEASE_IDS MAX_SEQ TTL MAX_TIME MAX_ATTEMPTS).reachable
      th st) :
    C5At th st := by
  have hP := reachable_induction
    (P := fun _ s => P3 SESSION_IDS s.sessions s.events s.prevEvents ∧ Inv5 MAX_SEQ SESSION_IDS s.sessions s.events)
    (fun _ _ has hi => ⟨inv3_init hi, by
      have hM := (assm_ok has).2
      cases hi
      refine ⟨fun e he => by simp at he, fun x hx k h1 h2 => ?_, fun x hx => ?_⟩
      · simp [Quint.Map.get_mapBy _ hx, «model::NO_SESSION»] at h2; omega
      · simp [Quint.Map.get_mapBy _ hx, «model::NO_SESSION»]; exact hM⟩)
    (fun _ _ _ has hP hst => ⟨inv3_step hP.1 hst, inv5_step (assm_ok has).2 hP.2 hst⟩) th st hr
  have h3 := hP.1.1
  have h5 := hP.2
  intro x hx
  refine ⟨⟨fun e he => ?_, fun k hk hkl => ?_⟩, h5.max x hx⟩
  · simp only [rowsOf, Quint.Set.mem_filter, decide_eq_true_eq] at he
    exact ⟨h5.pos e he.1, by rw [← he.2]; exact h3.le e he.1⟩
  · simp only [Quint.Set.mem_to] at hk
    obtain ⟨e, he, hsid, hseq⟩ := h5.full x hx k hk.1 hkl
    refine Int.le_antisymm (size_le_one fun a ha b hb => ?_) (one_le_size (e := e) (by simp [rowsOf, he, hsid, hseq]))
    simp only [rowsOf, Quint.Set.mem_filter, decide_eq_true_eq] at ha hb
    exact h3.uniq a ha.1.1 b hb.1.1 (ha.1.2.trans hb.1.2.symm) (ha.2.trans hb.2.symm)

/-- info: 'props.inv_C5_of' depends on axioms: [propext, Classical.choice, Quot.sound] -/
#guard_msgs in
#print axioms inv_C5_of

theorem inv_C5_holds : holds% inv_C5 := inv_C5_holds_of fun th st hr => inv_C5_of th st hr
/-! ## C2

`C2At` states `inv_C2` with the properties module's helpers applied to the theory; `inv_C2_holds_of` checks that it
is `inv_C2`. Its last conjunct is C2 judged on observable state (owner ruling 2026-12-19T07:53Z): a pure replay
changes no task, lease or session as every reply and read shows it (`taskView`, `leaseView`, `sessionView`) and
stores no event. -/

def uOf {TASKS WORKERS SESSION_IDS LEASE_IDS : Std.ExtTreeSet Int compare} {MAX_SEQ TTL MAX_TIME MAX_ATTEMPTS : Int}
    (th : Theory TASKS WORKERS SESSION_IDS LEASE_IDS MAX_SEQ TTL MAX_TIME MAX_ATTEMPTS)
    (ls : Quint.Map Int Lease) (t : Int) : Quint.Set Int :=
  unreleasedOf (TASKS := TASKS) (WORKERS := WORKERS) (SESSION_IDS := SESSION_IDS) (LEASE_IDS := LEASE_IDS)
    (MAX_SEQ := MAX_SEQ) (TTL := TTL) (MAX_TIME := MAX_TIME) (MAX_ATTEMPTS := MAX_ATTEMPTS) ls t th

def leaseAtT {TASKS WORKERS SESSION_IDS LEASE_IDS : Std.ExtTreeSet Int compare}
    {MAX_SEQ TTL MAX_TIME MAX_ATTEMPTS : Int}
    (th : Theory TASKS WORKERS SESSION_IDS LEASE_IDS MAX_SEQ TTL MAX_TIME MAX_ATTEMPTS)
    (ls : Quint.Map Int Lease) (i : Int) : Lease :=
  leaseAt (TASKS := TASKS) (WORKERS := WORKERS) (SESSION_IDS := SESSION_IDS) (LEASE_IDS := LEASE_IDS)
    (MAX_SEQ := MAX_SEQ) (TTL := TTL) (MAX_TIME := MAX_TIME) (MAX_ATTEMPTS := MAX_ATTEMPTS) ls i th

def taskAtT {TASKS WORKERS SESSION_IDS LEASE_IDS : Std.ExtTreeSet Int compare}
    {MAX_SEQ TTL MAX_TIME MAX_ATTEMPTS : Int}
    (th : Theory TASKS WORKERS SESSION_IDS LEASE_IDS MAX_SEQ TTL MAX_TIME MAX_ATTEMPTS)
    (ts : Quint.Map Int Task) (t : Int) : Task :=
  taskAt (TASKS := TASKS) (WORKERS := WORKERS) (SESSION_IDS := SESSION_IDS) (LEASE_IDS := LEASE_IDS)
    (MAX_SEQ := MAX_SEQ) (TTL := TTL) (MAX_TIME := MAX_TIME) (MAX_ATTEMPTS := MAX_ATTEMPTS) ts t th

def sessionAtT {TASKS WORKERS SESSION_IDS LEASE_IDS : Std.ExtTreeSet Int compare}
    {MAX_SEQ TTL MAX_TIME MAX_ATTEMPTS : Int}
    (th : Theory TASKS WORKERS SESSION_IDS LEASE_IDS MAX_SEQ TTL MAX_TIME MAX_ATTEMPTS)
    (ss : Quint.Map Int Session) (x : Int) : Session :=
  sessionAt (TASKS := TASKS) (WORKERS := WORKERS) (SESSION_IDS := SESSION_IDS) (LEASE_IDS := LEASE_IDS)
    (MAX_SEQ := MAX_SEQ) (TTL := TTL) (MAX_TIME := MAX_TIME) (MAX_ATTEMPTS := MAX_ATTEMPTS) ss x th

def heldAtT {TASKS WORKERS SESSION_IDS LEASE_IDS : Std.ExtTreeSet Int compare}
    {MAX_SEQ TTL MAX_TIME MAX_ATTEMPTS : Int}
    (th : Theory TASKS WORKERS SESSION_IDS LEASE_IDS MAX_SEQ TTL MAX_TIME MAX_ATTEMPTS)
    (ls : Quint.Map Int Lease) (c t w l : Int) : Bool :=
  heldAt (TASKS := TASKS) (WORKERS := WORKERS) (SESSION_IDS := SESSION_IDS) (LEASE_IDS := LEASE_IDS)
    (MAX_SEQ := MAX_SEQ) (TTL := TTL) (MAX_TIME := MAX_TIME) (MAX_ATTEMPTS := MAX_ATTEMPTS) ls c t w l th

def taskViewT {TASKS WORKERS SESSION_IDS LEASE_IDS : Std.ExtTreeSet Int compare}
    {MAX_SEQ TTL MAX_TIME MAX_ATTEMPTS : Int}
    (th : Theory TASKS WORKERS SESSION_IDS LEASE_IDS MAX_SEQ TTL MAX_TIME MAX_ATTEMPTS)
    (ts : Quint.Map Int Task) (ls : Quint.Map Int Lease) (c t : Int) : Task :=
  taskView (TASKS := TASKS) (WORKERS := WORKERS) (SESSION_IDS := SESSION_IDS) (LEASE_IDS := LEASE_IDS)
    (MAX_SEQ := MAX_SEQ) (TTL := TTL) (MAX_TIME := MAX_TIME) (MAX_ATTEMPTS := MAX_ATTEMPTS) ts ls c t th

def sessionViewT {TASKS WORKERS SESSION_IDS LEASE_IDS : Std.ExtTreeSet Int compare}
    {MAX_SEQ TTL MAX_TIME MAX_ATTEMPTS : Int}
    (th : Theory TASKS WORKERS SESSION_IDS LEASE_IDS MAX_SEQ TTL MAX_TIME MAX_ATTEMPTS)
    (ls : Quint.Map Int Lease) (ss : Quint.Map Int Session) (c x : Int) : Session :=
  sessionView (TASKS := TASKS) (WORKERS := WORKERS) (SESSION_IDS := SESSION_IDS) (LEASE_IDS := LEASE_IDS)
    (MAX_SEQ := MAX_SEQ) (TTL := TTL) (MAX_TIME := MAX_TIME) (MAX_ATTEMPTS := MAX_ATTEMPTS) ls ss c x th

/-- C2's observable-unchanged conjunct of the state `s`. -/
def ObsSame {TASKS WORKERS SESSION_IDS LEASE_IDS : Std.ExtTreeSet Int compare}
    {MAX_SEQ TTL MAX_TIME MAX_ATTEMPTS : Int}
    (th : Theory TASKS WORKERS SESSION_IDS LEASE_IDS MAX_SEQ TTL MAX_TIME MAX_ATTEMPTS)
    (s : State (FieldAbstractType TASKS WORKERS SESSION_IDS LEASE_IDS MAX_SEQ TTL MAX_TIME MAX_ATTEMPTS)) : Prop :=
  (((∀ t ∈ TASKS, taskViewT th s.tasks s.leases s.now t = taskViewT th s.prevTasks s.prevLeases s.prevNow t) ∧
      ∀ i ∈ LEASE_IDS, leaseView (Quint.Map.get s.leases i) s.now = leaseView (Quint.Map.get s.prevLeases i) s.prevNow) ∧
    ∀ x ∈ SESSION_IDS, sessionViewT th s.leases s.sessions s.now x = sessionViewT th s.prevLeases s.prevSessions s.prevNow x) ∧
  s.events = s.prevEvents

/-- `inv_C2` of the state `s`, with the helpers applied to the theory. -/
def C2At {TASKS WORKERS SESSION_IDS LEASE_IDS : Std.ExtTreeSet Int compare} {MAX_SEQ TTL MAX_TIME MAX_ATTEMPTS : Int}
    (th : Theory TASKS WORKERS SESSION_IDS LEASE_IDS MAX_SEQ TTL MAX_TIME MAX_ATTEMPTS)
    (s : State (FieldAbstractType TASKS WORKERS SESSION_IDS LEASE_IDS MAX_SEQ TTL MAX_TIME MAX_ATTEMPTS)) : Prop :=
  (((∀ i ∈ LEASE_IDS, (Quint.Map.get s.prevLeases i).created = true ∧
        (Quint.Map.get s.leases i).expiresAt ≠ (Quint.Map.get s.prevLeases i).expiresAt →
        s.lastReq.lease = i ∧
          heldAtT th s.prevLeases s.prevNow (Quint.Map.get s.prevLeases i).taskId s.lastReq.worker i = true) ∧
      ∀ x ∈ SESSION_IDS, (Quint.Map.get s.sessions x).opened = true ∧ ¬(Quint.Map.get s.prevSessions x).opened = true →
        heldAtT th s.prevLeases s.prevNow (Quint.Map.get s.sessions x).taskId s.lastReq.worker s.lastReq.lease = true ∧
          (Quint.Map.get s.sessions x).leaseId = s.lastReq.lease) ∧
    ∀ x ∈ SESSION_IDS, rowsOf s.events x ≠ rowsOf s.prevEvents x →
      heldAtT th s.prevLeases s.prevNow (Quint.Map.get s.prevSessions x).taskId s.lastReq.worker s.lastReq.lease = true ∧
        (Quint.Map.get s.prevSessions x).leaseId = s.lastReq.lease) ∧
  ((((s.lastReq.kind = ReqKind.KClaim ∧
          ∃ i, i ∈ uOf th s.prevLeases s.lastReq.task ∧
            (leaseAtT th s.prevLeases i).workerId = s.lastReq.worker ∧
              s.prevNow < (leaseAtT th s.prevLeases i).expiresAt) ∧
        (taskAtT th s.prevTasks s.lastReq.task).status ∈ Quint.Set.ofList [TaskStatus.TLeased, TaskStatus.TRunning] ∨
      ((((s.lastReq.kind = ReqKind.KOpen ∧ (sessionAtT th s.prevSessions s.lastReq.session).opened = true) ∧
            (sessionAtT th s.prevSessions s.lastReq.session).taskId = s.lastReq.task) ∧
          (sessionAtT th s.prevSessions s.lastReq.session).workerId = s.lastReq.worker) ∧
        (sessionAtT th s.prevSessions s.lastReq.session).leaseId = s.lastReq.lease)) ∨
    (s.lastReq.kind = ReqKind.KIngest ∧ (sessionAtT th s.prevSessions s.lastReq.session).opened = true) ∧
      ∀ k, k ∈ s.lastSeqs → k ≤ (sessionAtT th s.prevSessions s.lastReq.session).lastEventSeq) →
    ObsSame th s)

/-- `C2At` is `inv_C2`: a proof of `C2At` in every reachable state of every instance is `holds% inv_C2`. -/
theorem inv_C2_holds_of
    (h : ∀ {TASKS WORKERS SESSION_IDS LEASE_IDS : Std.ExtTreeSet Int compare} {MAX_SEQ TTL MAX_TIME MAX_ATTEMPTS : Int}
      (th : Theory TASKS WORKERS SESSION_IDS LEASE_IDS MAX_SEQ TTL MAX_TIME MAX_ATTEMPTS) st,
      (relationalTransitionSystem TASKS WORKERS SESSION_IDS LEASE_IDS MAX_SEQ TTL MAX_TIME MAX_ATTEMPTS).reachable
        th st → C2At th st) :
    holds% inv_C2 := by
  intro TASKS WORKERS SESSION_IDS LEASE_IDS MAX_SEQ TTL MAX_TIME MAX_ATTEMPTS th st hr
  exact h th st hr

/-- info: 'props.inv_C2_holds_of' depends on axioms: [propext, Classical.choice, Quot.sound] -/
#guard_msgs in
#print axioms inv_C2_holds_of

theorem uOf_mem {TASKS WORKERS SESSION_IDS LEASE_IDS : Std.ExtTreeSet Int compare}
    {MAX_SEQ TTL MAX_TIME MAX_ATTEMPTS : Int}
    {th : Theory TASKS WORKERS SESSION_IDS LEASE_IDS MAX_SEQ TTL MAX_TIME MAX_ATTEMPTS}
    {ls : Quint.Map Int Lease} {t i : Int} :
    i ∈ uOf th ls t ↔ i ∈ LEASE_IDS ∧ ((Quint.Map.get ls i).created = true ∧
      (Quint.Map.get ls i).released = false) ∧ (Quint.Map.get ls i).taskId = t := by
  cases th
  simp [uOf, unreleasedOf, isUnreleased]

/-- info: 'props.uOf_mem' depends on axioms: [propext, Classical.choice, Quot.sound] -/
#guard_msgs in
#print axioms uOf_mem

theorem leaseAtT_of {TASKS WORKERS SESSION_IDS LEASE_IDS : Std.ExtTreeSet Int compare}
    {MAX_SEQ TTL MAX_TIME MAX_ATTEMPTS : Int}
    {th : Theory TASKS WORKERS SESSION_IDS LEASE_IDS MAX_SEQ TTL MAX_TIME MAX_ATTEMPTS}
    {ls : Quint.Map Int Lease} {i : Int} (hi : i ∈ LEASE_IDS) : leaseAtT th ls i = Quint.Map.get ls i := by
  cases th
  simp [leaseAtT, leaseAt, hi]

/-- info: 'props.leaseAtT_of' depends on axioms: [propext, Classical.choice, Quot.sound] -/
#guard_msgs in
#print axioms leaseAtT_of

theorem taskAtT_of {TASKS WORKERS SESSION_IDS LEASE_IDS : Std.ExtTreeSet Int compare}
    {MAX_SEQ TTL MAX_TIME MAX_ATTEMPTS : Int}
    {th : Theory TASKS WORKERS SESSION_IDS LEASE_IDS MAX_SEQ TTL MAX_TIME MAX_ATTEMPTS}
    {ts : Quint.Map Int Task} {t : Int} (ht : t ∈ TASKS) : taskAtT th ts t = Quint.Map.get ts t := by
  cases th
  simp [taskAtT, taskAt, ht]

/-- info: 'props.taskAtT_of' depends on axioms: [propext, Classical.choice, Quot.sound] -/
#guard_msgs in
#print axioms taskAtT_of

theorem sessionAtT_of {TASKS WORKERS SESSION_IDS LEASE_IDS : Std.ExtTreeSet Int compare}
    {MAX_SEQ TTL MAX_TIME MAX_ATTEMPTS : Int}
    {th : Theory TASKS WORKERS SESSION_IDS LEASE_IDS MAX_SEQ TTL MAX_TIME MAX_ATTEMPTS}
    {ss : Quint.Map Int Session} {x : Int} (hx : x ∈ SESSION_IDS) : sessionAtT th ss x = Quint.Map.get ss x := by
  cases th
  simp [sessionAtT, sessionAt, hx]

/-- info: 'props.sessionAtT_of' depends on axioms: [propext, Classical.choice, Quot.sound] -/
#guard_msgs in
#print axioms sessionAtT_of

theorem heldAtT_of_holder {TASKS WORKERS SESSION_IDS LEASE_IDS : Std.ExtTreeSet Int compare}
    {MAX_SEQ TTL MAX_TIME MAX_ATTEMPTS : Int}
    {th : Theory TASKS WORKERS SESSION_IDS LEASE_IDS MAX_SEQ TTL MAX_TIME MAX_ATTEMPTS}
    {ts : Quint.Map Int Task} {ls : Quint.Map Int Lease} {c t w l : Int}
    (h : «model::holder» TASKS LEASE_IDS ts ls c t w l = true) :
    heldAtT th ls c t w l = true ∧ (Quint.Map.get ls l).taskId = t := by
  cases th
  simp only [«model::holder», Bool.and_eq_true, decide_eq_true_eq, Bool.not_eq_true'] at h
  obtain ⟨⟨⟨⟨⟨⟨_, hB⟩, hC⟩, hD⟩, hE⟩, hF⟩, hG⟩ := h
  have hB' : l ∈ LEASE_IDS := by simpa using hB
  refine ⟨?_, hD⟩
  simp [heldAtT, heldAt, unreleasedOf, leaseAt, isUnreleased, hB', hC, hD, hE, hF, hG]

/-- info: 'props.heldAtT_of_holder' depends on axioms: [propext, Classical.choice, Quot.sound] -/
#guard_msgs in
#print axioms heldAtT_of_holder

theorem exp_ite {P : Prop} {_ : Decidable P} {l r : Lease} (hr : r.expiresAt = l.expiresAt) :
    (if P then r else l).expiresAt = l.expiresAt := by
  by_cases hp : P
  · simp only [hp, ↓reduceIte]; exact hr
  · simp [hp]

/-- info: 'props.exp_ite' depends on axioms: [propext] -/
#guard_msgs in
#print axioms exp_ite

theorem rows_union_other {evs R : Quint.Set Event} {x y : Int} (hR : ∀ e ∈ R, e.sessionId = x) (hyx : y ≠ x) :
    rowsOf (Quint.Set.union evs R) y = rowsOf evs y := by
  apply Std.ExtTreeSet.ext_mem
  intro e
  simp only [rowsOf, Quint.Set.mem_filter, Quint.Set.mem_union, decide_eq_true_eq]
  constructor
  · rintro ⟨he | he, hsid⟩
    · exact ⟨he, hsid⟩
    · exact (hyx (hsid.symm.trans (hR e he))).elim
  · rintro ⟨he, hsid⟩
    exact ⟨Or.inl he, hsid⟩

/-- info: 'props.rows_union_other' depends on axioms: [propext, Classical.choice, Quot.sound] -/
#guard_msgs in
#print axioms rows_union_other

/-- The id a claim takes is free, when every lease id is below BIG. -/
theorem claim_id_free {L : Quint.Set Int} {ls : Quint.Map Int Lease} (hL : ∀ i ∈ L, i < «model::BIG»)
    (h3 : ¬(Quint.Set.filter L fun i => !(Quint.Map.get ls i).created) = Quint.Set.ofList []) :
    «model::minOf» (Quint.Set.filter L fun i => !(Quint.Map.get ls i).created) «model::BIG» ∈ L ∧
      (Quint.Map.get ls («model::minOf» (Quint.Set.filter L fun i => !(Quint.Map.get ls i).created)
        «model::BIG»)).created = false := by
  have hj : ∃ j, j ∈ Quint.Set.filter L fun i => !(Quint.Map.get ls i).created := by
    refine Classical.byContradiction fun hn => h3 (Std.ExtTreeSet.ext_mem fun k => ?_)
    simp only [Quint.Set.mem_ofList, List.not_mem_nil, iff_false]
    exact fun hk => hn ⟨k, hk⟩
  obtain ⟨j, hjm⟩ := hj
  rcases minOf_mem_or (Quint.Set.filter L fun i => !(Quint.Map.get ls i).created) «model::BIG» with hm | hm
  · simp only [Quint.Set.mem_filter, Bool.not_eq_true'] at hm
    exact hm
  · have hle := minOf_le_mem _ «model::BIG» j hjm
    simp only [Quint.Set.mem_filter] at hjm
    have := hL j hjm.1
    omega

/-- info: 'props.claim_id_free' depends on axioms: [propext, Classical.choice, Quot.sound] -/
#guard_msgs in
#print axioms claim_id_free

/-! ### The views C2 compares -/

theorem ite_bool_iff {α : Type} {B : Bool} {P : Prop} [Decidable P] {X X' Y : α} (h : B = true ↔ P) (hx : X = X') :
    (if B = true then X else Y) = (if P then X' else Y) := by
  by_cases hP : P
  · rw [if_pos (h.mpr hP), if_pos hP, hx]
  · rw [if_neg (fun hb => hP (h.mp hb)), if_neg hP]

/-- info: 'props.ite_bool_iff' does not depend on any axioms -/
#guard_msgs in
#print axioms ite_bool_iff

theorem taskViewT_eq {TASKS WORKERS SESSION_IDS LEASE_IDS : Std.ExtTreeSet Int compare}
    {MAX_SEQ TTL MAX_TIME MAX_ATTEMPTS : Int}
    {th : Theory TASKS WORKERS SESSION_IDS LEASE_IDS MAX_SEQ TTL MAX_TIME MAX_ATTEMPTS}
    {ts : Quint.Map Int Task} {ls : Quint.Map Int Lease} {c u : Int} :
    taskViewT th ts ls c u =
      if ((Quint.Map.get ts u).status = .TLeased ∨ (Quint.Map.get ts u).status = .TRunning) ∧
          ∃ i ∈ LEASE_IDS, (Quint.Map.get ls i).created = true ∧ (Quint.Map.get ls i).released = false ∧
            (Quint.Map.get ls i).taskId = u ∧ (Quint.Map.get ls i).expiresAt ≤ c then
        { Quint.Map.get ts u with
          status := if (Quint.Map.get ts u).attempts ≥ MAX_ATTEMPTS then .TFailed else .TQueued }
      else Quint.Map.get ts u := by
  cases th
  refine ite_bool_iff ?_ (by simp)
  simp only [unreleasedOf, isUnreleased, Bool.and_eq_true, Quint.Set.exists_eq_true, Quint.Set.mem_filter,
    decide_eq_true_eq, Bool.not_eq_true', Quint.Set.mem_ofList, List.mem_cons, List.not_mem_nil, or_false,
    Quint.Set.mem_eq_true]
  constructor
  · rintro ⟨hb, i, hi, h4⟩
    exact ⟨hb, i, by grind⟩
  · rintro ⟨hb, i, hi, h1, h2, h3, h4⟩
    exact ⟨hb, i, by grind⟩

/-- info: 'props.taskViewT_eq' depends on axioms: [propext, Classical.choice, Quot.sound] -/
#guard_msgs in
#print axioms taskViewT_eq

theorem sessionViewT_eq {TASKS WORKERS SESSION_IDS LEASE_IDS : Std.ExtTreeSet Int compare}
    {MAX_SEQ TTL MAX_TIME MAX_ATTEMPTS : Int}
    {th : Theory TASKS WORKERS SESSION_IDS LEASE_IDS MAX_SEQ TTL MAX_TIME MAX_ATTEMPTS}
    {ls : Quint.Map Int Lease} {ss : Quint.Map Int Session} {c x : Int} :
    sessionViewT th ls ss c x =
      if (Quint.Map.get ss x).opened = true ∧ (Quint.Map.get ss x).status = .SRunning ∧
          (Quint.Map.get ss x).leaseId ∈ LEASE_IDS ∧
          (Quint.Map.get ls (Quint.Map.get ss x).leaseId).created = true ∧
          (Quint.Map.get ls (Quint.Map.get ss x).leaseId).released = false ∧
          (Quint.Map.get ls (Quint.Map.get ss x).leaseId).expiresAt ≤ c then
        { Quint.Map.get ss x with status := .SInterrupted }
      else Quint.Map.get ss x := by
  cases th
  refine ite_bool_iff ?_ rfl
  simp only [leaseAt]
  by_cases hL : (Quint.Map.get ss x).leaseId ∈ LEASE_IDS
  · have hm : Quint.Set.mem (Quint.Map.get ss x).leaseId LEASE_IDS = true := by simpa using hL
    simp only [hm, ↓reduceIte, Bool.and_eq_true, decide_eq_true_eq, Bool.not_eq_true']
    constructor
    · intro hh; exact ⟨hh.1.1.1.1, hh.1.1.1.2, hL, hh.1.1.2, hh.1.2, hh.2⟩
    · intro hh; exact ⟨⟨⟨⟨hh.1, hh.2.1⟩, hh.2.2.2.1⟩, hh.2.2.2.2.1⟩, hh.2.2.2.2.2⟩
  · have hm : ¬ Quint.Set.mem (Quint.Map.get ss x).leaseId LEASE_IDS = true := fun h => hL (by simpa using h)
    simp only [hm, Bool.false_eq_true, ↓reduceIte, Bool.and_eq_true, decide_eq_true_eq, Bool.not_eq_true']
    constructor
    · intro hh; simp at hh
    · intro hh; exact (hL hh.2.2.1).elim

/-- info: 'props.sessionViewT_eq' depends on axioms: [propext, Classical.choice, Quot.sound] -/
#guard_msgs in
#print axioms sessionViewT_eq

/-! ### A task with an unreleased lease is leased or running -/

abbrev Busy (k : Task) : Prop := k.status = .TLeased ∨ k.status = .TRunning

structure InvB (L T : Quint.Set Int) (ts : Quint.Map Int Task) (ls : Quint.Map Int Lease) : Prop where
  busy : ∀ i ∈ L, (Quint.Map.get ls i).created = true → (Quint.Map.get ls i).released = false →
    (Quint.Map.get ls i).taskId ∈ T → Busy (Quint.Map.get ts (Quint.Map.get ls i).taskId)

theorem invB_gen {L T : Quint.Set Int} {ts ts' : Quint.Map Int Task} {ls ls' : Quint.Map Int Lease}
    (h : InvB L T ts ls)
    (hl : ∀ i ∈ L, (Quint.Map.get ls' i).created = true → (Quint.Map.get ls' i).released = false →
      (Quint.Map.get ls' i).taskId ∈ T →
      Busy (Quint.Map.get ts' (Quint.Map.get ls' i).taskId) ∨
      ((Quint.Map.get ls i).created = true ∧ (Quint.Map.get ls i).released = false ∧
        (Quint.Map.get ls' i).taskId = (Quint.Map.get ls i).taskId ∧
        (Busy (Quint.Map.get ts (Quint.Map.get ls i).taskId) → Busy (Quint.Map.get ts' (Quint.Map.get ls i).taskId)))) :
    InvB L T ts' ls' := by
  constructor
  intro i hi h1 h2 h3
  rcases hl i hi h1 h2 h3 with hb | ⟨c0, r0, t0, f⟩
  · exact hb
  · rw [t0] at h3 ⊢
    exact f (h.busy i hi c0 r0 h3)

/-- info: 'props.invB_gen' depends on axioms: [propext, Classical.choice, Quot.sound] -/
#guard_msgs in
#print axioms invB_gen

theorem invB_frame {L T : Quint.Set Int} {ts ts' : Quint.Map Int Task} {ls ls' : Quint.Map Int Lease}
    (h : InvB L T ts ls) (hl : Shrinks L ls ls')
    (ht : ∀ u ∈ T, Busy (Quint.Map.get ts u) → Busy (Quint.Map.get ts' u)) : InvB L T ts' ls' :=
  invB_gen h fun i hi h1 h2 h3 => by
    obtain ⟨a, b, c⟩ := hl i hi
    exact Or.inr ⟨a ▸ h1, c h2, b, ht _ (b ▸ h3)⟩

/-- info: 'props.invB_frame' depends on axioms: [propext, Classical.choice, Quot.sound] -/
#guard_msgs in
#print axioms invB_frame

theorem invB_expire {L T dead : Quint.Set Int} {ts : Quint.Map Int Task} {ls : Quint.Map Int Lease} {MAXA : Int}
    (h1 : Inv1 L T ts ls) (h : InvB L T ts ls) (hd : DeadOk L ls dead) :
    InvB L T («model::expireTasks» T MAXA ts ls dead) («model::expireLeases» L ls dead) := by
  refine invB_gen h fun i hi c1 r1 t1 => ?_
  by_cases hm : i ∈ dead
  · rw [expL_in hi hm] at r1; simp at r1
  · rw [expL_out hi hm] at c1 r1 t1 ⊢
    refine Or.inr ⟨c1, r1, rfl, fun hb => ?_⟩
    by_cases hk : ∃ k ∈ dead, (Quint.Map.get ls k).taskId = (Quint.Map.get ls i).taskId
    · obtain ⟨k, hk, hku⟩ := hk
      obtain ⟨hkL, hkc, hkr⟩ := hd k hk
      exact absurd (h1.uniq k hkL i hi hkc hkr c1 r1 hku ▸ hk) hm
    · rw [expT_out t1 (fun k hk' he => hk ⟨k, hk', he⟩)]
      exact hb

/-- info: 'props.invB_expire' depends on axioms: [propext, Classical.choice, Quot.sound] -/
#guard_msgs in
#print axioms invB_expire

theorem invB_claim {L T : Quint.Set Int} {ts ts' : Quint.Map Int Task} {ls ls' : Quint.Map Int Lease} {t id a : Int}
    (h : InvB L T ts ls)
    (hts_t : (Quint.Map.get ts' t).status = .TLeased)
    (hts : ∀ u, u ≠ t → Quint.Map.get ts' u = Quint.Map.get ts u)
    (hnew : id ∈ L → (Quint.Map.get ls' id).taskId = t)
    (hother : ∀ i ∈ L, i ≠ id → Quint.Map.get ls' i = Quint.Map.get ls i ∨
      (i = a ∧ (Quint.Map.get ls' i).released = true ∧
        (Quint.Map.get ls' i).created = (Quint.Map.get ls i).created ∧
        (Quint.Map.get ls' i).taskId = (Quint.Map.get ls i).taskId)) :
    InvB L T ts' ls' := by
  refine invB_gen h fun i hi h1 h2 h3 => ?_
  by_cases hti : (Quint.Map.get ls' i).taskId = t
  · rw [hti]; exact Or.inl (Or.inl hts_t)
  · have hii : i ≠ id := fun he => hti (he ▸ hnew (he ▸ hi))
    rcases hother i hi hii with he | ⟨_, hr, _, _⟩
    · rw [he] at h1 h2 hti ⊢
      exact Or.inr ⟨h1, h2, rfl, fun hb => by rw [hts _ hti]; exact hb⟩
    · rw [hr] at h2; exact Bool.noConfusion h2

/-- info: 'props.invB_claim' depends on axioms: [propext, Classical.choice, Quot.sound] -/
#guard_msgs in
#print axioms invB_claim

theorem invB_init {TASKS WORKERS SESSION_IDS LEASE_IDS : Std.ExtTreeSet Int compare}
    {MAX_SEQ TTL MAX_TIME MAX_ATTEMPTS : Int}
    {th : Theory TASKS WORKERS SESSION_IDS LEASE_IDS MAX_SEQ TTL MAX_TIME MAX_ATTEMPTS} {s}
    (h : Initial th s) : InvB LEASE_IDS TASKS s.tasks s.leases := by
  cases h
  constructor
  intro i hi h1
  simp [Quint.Map.get_mapBy _ hi, «model::NO_LEASE»] at h1

/-- info: 'props.invB_init' depends on axioms: [propext, Classical.choice, Quot.sound] -/
#guard_msgs in
#print axioms invB_init

theorem invB_step {TASKS WORKERS SESSION_IDS LEASE_IDS : Std.ExtTreeSet Int compare}
    {MAX_SEQ TTL MAX_TIME MAX_ATTEMPTS : Int}
    {th : Theory TASKS WORKERS SESSION_IDS LEASE_IDS MAX_SEQ TTL MAX_TIME MAX_ATTEMPTS} {s s'}
    (h1 : Inv1 LEASE_IDS TASKS s.tasks s.leases) (h : InvB LEASE_IDS TASKS s.tasks s.leases) (hs : Step th s s') :
    InvB LEASE_IDS TASKS s'.tasks s'.leases := by
  cases hs with
  | claim_refuse_commitR => exact h
  | claim_recordR_commitR => exact invB_expire h1 h deadOk_deadOf
  | claim_commitR seqs results t ht w hw l hl x hx hseqs hres pay hpay c hc g1 g2 g3 =>
    refine invB_claim (a := «model::activeLease» LEASE_IDS s.leases t)
      (id := «model::minOf» (Quint.Set.filter LEASE_IDS fun i => !(Quint.Map.get s.leases i).created) «model::BIG»)
      h (by simp) (fun u hu => Quint.Map.get_put_of_ne _ (Ne.symm hu)) ?_ ?_
    · intro hid
      simp [Quint.Map.get_mapBy _ hid]
    · intro i hi hne
      simp only [Quint.Map.get_mapBy _ hi]
      rw [if_neg hne]
      split
      · next hcnd => exact Or.inr ⟨hcnd.2, rfl, rfl, rfl⟩
      · exact Or.inl rfl
  | renew_commitR => exact invB_frame h (shrinks_setBy fun _ => ⟨rfl, rfl, id⟩) fun _ _ hb => hb
  | renew_recordR_commitR => exact invB_expire h1 h (deadOk_single ‹_›)
  | renew_refuse_commitR => exact h
  | openSession_refuse_commitR_6 => exact h
  | openSession_refuse_commitR_7 => exact h
  | openSession_refuse_commitR_8 => exact h
  | openSession_commitR =>
    refine invB_frame h (shrinks_refl _ _) fun u _ hb => ?_
    rw [Quint.Map.get_setBy]
    split
    · next he =>
      subst he
      split
      · exact Or.inr rfl
      · exact hb
    · exact hb
  | openSession_recordR_commitR => exact invB_expire h1 h (deadOk_single ‹_›)
  | openSession_refuse_commitR_11 => exact h
  | ingest_refuse_commitR_12 => exact h
  | ingest_refuse_commitR_13 => exact h
  | ingest_refuse_commitR_14 => exact h
  | ingest_refuse_commitR_15 => exact h
  | ingest_refuse_commitR_16 => exact h
  | ingest_commitR_17 seqs results t ht w hw l hl x hx hseqs hres pay hpay c hc hop hwk hlk k hk hkgt hhold hrun
      hbad hgt hmem =>
    simp only [«model::holder», Bool.and_eq_true, Bool.not_eq_true', decide_eq_true_eq] at hhold
    obtain ⟨⟨⟨⟨⟨⟨_, hB⟩, hC⟩, hD⟩, _⟩, hF⟩, _⟩ := hhold
    have hlL : l ∈ LEASE_IDS := by simpa using hB
    refine invB_gen h fun i hi c1 r1 t1 => ?_
    have hil : i ≠ l := fun he => by subst he; rw [Quint.Map.get_setBy_self] at r1; simp at r1
    rw [Quint.Map.get_setBy_of_ne _ (Ne.symm hil)] at c1 r1 t1 ⊢
    refine Or.inr ⟨c1, r1, rfl, fun hb => ?_⟩
    have hne : (Quint.Map.get s.leases i).taskId ≠ (Quint.Map.get s.sessions x).taskId := fun he =>
      hil (h1.uniq i hi l hlL c1 r1 hC hF (he.trans hD.symm))
    rw [Quint.Map.get_setBy_of_ne _ (Ne.symm hne)]
    exact hb
  | ingest_commitR_18 => exact h
  | ingest_recordR_commitR => exact invB_expire h1 h (deadOk_single ‹_›)
  | ingest_refuse_commitR_20 => exact h
  | cancel_refuse_commitR => exact h
  | cancel_recordR_commitR => exact invB_expire h1 h deadOk_deadOf
  | cancel_commitR seqs results t ht w hw l hl x hx hseqs hres pay hpay c hc g1 g2 =>
    refine invB_gen h fun i hi c1 r1 t1 => ?_
    by_cases hn : Quint.Set.mem i («model::activeLeases» LEASE_IDS s.leases t) = true
    · simp only [Quint.Map.get_mapBy _ hi, hn, ↓reduceIte] at r1
      simp at r1
    · simp only [Quint.Map.get_mapBy _ hi, hn, Bool.false_eq_true, ↓reduceIte] at c1 r1 t1 ⊢
      refine Or.inr ⟨c1, r1, trivial, fun hb => ?_⟩
      have hne : t ≠ (Quint.Map.get s.leases i).taskId := fun he =>
        hn (by simp [«model::activeLeases», hi, c1, r1, he])
      rw [Quint.Map.get_put_of_ne _ hne]
      exact hb
  | read_recordR_commitR => exact invB_expire h1 h deadOk_deadOf
  | sweep_recordR_commitR => exact invB_expire h1 h deadOk_deadAt
  | tick =>
    refine invB_expire h1 h (deadOk_tick fun i hi => ?_)
    simp only [Bool.and_eq_true, Bool.not_eq_true'] at hi
    exact ⟨hi.1.1.1.1, hi.1.1.1.2⟩
  | idle_refuse_commitR => exact h

/-- info: 'props.invB_step' depends on axioms: [propext, Classical.choice, Quot.sound] -/
#guard_msgs in
#print axioms invB_step

/-! ### Recording an expiry already past its deadline changes nothing anyone can observe -/

theorem deadAt_past {L : Quint.Set Int} {ls : Quint.Map Int Lease} {c : Int} :
    ∀ k ∈ «model::deadAt» L ls c, (Quint.Map.get ls k).expiresAt ≤ c := by
  intro k hk
  simp only [«model::deadAt», Quint.Set.mem_filter, Bool.and_eq_true, Bool.not_eq_true', decide_eq_true_eq] at hk
  exact hk.2.2

/-- info: 'props.deadAt_past' depends on axioms: [propext, Classical.choice, Quot.sound] -/
#guard_msgs in
#print axioms deadAt_past

theorem deadOf_past {L : Quint.Set Int} {ls : Quint.Map Int Lease} {c t : Int} :
    ∀ k ∈ «model::deadOf» L ls c t, (Quint.Map.get ls k).expiresAt ≤ c := by
  intro k hk
  simp only [«model::deadOf», Quint.Set.mem_filter] at hk
  exact deadAt_past k hk.1

/-- info: 'props.deadOf_past' depends on axioms: [propext, Classical.choice, Quot.sound] -/
#guard_msgs in
#print axioms deadOf_past

theorem single_past {T L : Quint.Set Int} {ts : Quint.Map Int Task} {ls : Quint.Map Int Lease} {c t w l : Int}
    (he : «model::expiredHolder» T L ts ls c t w l = true) :
    ∀ k ∈ Quint.Set.ofList [l], (Quint.Map.get ls k).expiresAt ≤ c := by
  intro k hk
  rw [Quint.Set.mem_ofList, List.mem_singleton] at hk
  subst hk
  exact (expiredHolder_spec he).2.2.2.2.2.2

/-- info: 'props.single_past' depends on axioms: [propext, Classical.choice, Quot.sound] -/
#guard_msgs in
#print axioms single_past

theorem expL_exp {L dead : Quint.Set Int} {ls : Quint.Map Int Lease} :
    ∀ i ∈ L, (Quint.Map.get («model::expireLeases» L ls dead) i).expiresAt = (Quint.Map.get ls i).expiresAt := by
  intro i hi
  by_cases hm : i ∈ dead
  · rw [expL_in hi hm]
  · rw [expL_out hi hm]

/-- info: 'props.expL_exp' depends on axioms: [propext, Classical.choice, Quot.sound] -/
#guard_msgs in
#print axioms expL_exp

theorem taskViewT_idle {TASKS WORKERS SESSION_IDS LEASE_IDS : Std.ExtTreeSet Int compare}
    {MAX_SEQ TTL MAX_TIME MAX_ATTEMPTS : Int}
    {th : Theory TASKS WORKERS SESSION_IDS LEASE_IDS MAX_SEQ TTL MAX_TIME MAX_ATTEMPTS}
    {ts : Quint.Map Int Task} {ls : Quint.Map Int Lease} {c u : Int}
    (h : ¬ (((Quint.Map.get ts u).status = .TLeased ∨ (Quint.Map.get ts u).status = .TRunning) ∧
          ∃ i ∈ LEASE_IDS, (Quint.Map.get ls i).created = true ∧ (Quint.Map.get ls i).released = false ∧
            (Quint.Map.get ls i).taskId = u ∧ (Quint.Map.get ls i).expiresAt ≤ c)) :
    taskViewT th ts ls c u = Quint.Map.get ts u := by
  rw [taskViewT_eq]
  exact if_neg h

/-- info: 'props.taskViewT_idle' depends on axioms: [propext, Classical.choice, Quot.sound] -/
#guard_msgs in
#print axioms taskViewT_idle

theorem taskViewT_ended {TASKS WORKERS SESSION_IDS LEASE_IDS : Std.ExtTreeSet Int compare}
    {MAX_SEQ TTL MAX_TIME MAX_ATTEMPTS : Int}
    {th : Theory TASKS WORKERS SESSION_IDS LEASE_IDS MAX_SEQ TTL MAX_TIME MAX_ATTEMPTS}
    {ts : Quint.Map Int Task} {ls : Quint.Map Int Lease} {c u : Int}
    (h : ((Quint.Map.get ts u).status = .TLeased ∨ (Quint.Map.get ts u).status = .TRunning) ∧
          ∃ i ∈ LEASE_IDS, (Quint.Map.get ls i).created = true ∧ (Quint.Map.get ls i).released = false ∧
            (Quint.Map.get ls i).taskId = u ∧ (Quint.Map.get ls i).expiresAt ≤ c) :
    taskViewT th ts ls c u = { Quint.Map.get ts u with
      status := if (Quint.Map.get ts u).attempts ≥ MAX_ATTEMPTS then .TFailed else .TQueued } := by
  rw [taskViewT_eq]
  exact if_pos h

/-- info: 'props.taskViewT_ended' depends on axioms: [propext, Classical.choice, Quot.sound] -/
#guard_msgs in
#print axioms taskViewT_ended

theorem sessionViewT_idle {TASKS WORKERS SESSION_IDS LEASE_IDS : Std.ExtTreeSet Int compare}
    {MAX_SEQ TTL MAX_TIME MAX_ATTEMPTS : Int}
    {th : Theory TASKS WORKERS SESSION_IDS LEASE_IDS MAX_SEQ TTL MAX_TIME MAX_ATTEMPTS}
    {ls : Quint.Map Int Lease} {ss : Quint.Map Int Session} {c x : Int}
    (h : ¬ ((Quint.Map.get ss x).opened = true ∧ (Quint.Map.get ss x).status = .SRunning ∧
          (Quint.Map.get ss x).leaseId ∈ LEASE_IDS ∧
          (Quint.Map.get ls (Quint.Map.get ss x).leaseId).created = true ∧
          (Quint.Map.get ls (Quint.Map.get ss x).leaseId).released = false ∧
          (Quint.Map.get ls (Quint.Map.get ss x).leaseId).expiresAt ≤ c)) :
    sessionViewT th ls ss c x = Quint.Map.get ss x := by
  rw [sessionViewT_eq]
  exact if_neg h

/-- info: 'props.sessionViewT_idle' depends on axioms: [propext, Classical.choice, Quot.sound] -/
#guard_msgs in
#print axioms sessionViewT_idle

theorem sessionViewT_ended {TASKS WORKERS SESSION_IDS LEASE_IDS : Std.ExtTreeSet Int compare}
    {MAX_SEQ TTL MAX_TIME MAX_ATTEMPTS : Int}
    {th : Theory TASKS WORKERS SESSION_IDS LEASE_IDS MAX_SEQ TTL MAX_TIME MAX_ATTEMPTS}
    {ls : Quint.Map Int Lease} {ss : Quint.Map Int Session} {c x : Int}
    (h : (Quint.Map.get ss x).opened = true ∧ (Quint.Map.get ss x).status = .SRunning ∧
          (Quint.Map.get ss x).leaseId ∈ LEASE_IDS ∧
          (Quint.Map.get ls (Quint.Map.get ss x).leaseId).created = true ∧
          (Quint.Map.get ls (Quint.Map.get ss x).leaseId).released = false ∧
          (Quint.Map.get ls (Quint.Map.get ss x).leaseId).expiresAt ≤ c) :
    sessionViewT th ls ss c x = { Quint.Map.get ss x with status := .SInterrupted } := by
  rw [sessionViewT_eq]
  exact if_pos h

/-- info: 'props.sessionViewT_ended' depends on axioms: [propext, Classical.choice, Quot.sound] -/
#guard_msgs in
#print axioms sessionViewT_ended

theorem obs_expire {TASKS WORKERS SESSION_IDS LEASE_IDS : Std.ExtTreeSet Int compare}
    {MAX_SEQ TTL MAX_TIME MAX_ATTEMPTS : Int}
    {th : Theory TASKS WORKERS SESSION_IDS LEASE_IDS MAX_SEQ TTL MAX_TIME MAX_ATTEMPTS}
    {ts : Quint.Map Int Task} {ls : Quint.Map Int Lease} {ss : Quint.Map Int Session} {c : Int}
    {dead : Quint.Set Int}
    (h1 : Inv1 LEASE_IDS TASKS ts ls) (hB : InvB LEASE_IDS TASKS ts ls) (hd : DeadOk LEASE_IDS ls dead)
    (hpast : ∀ k ∈ dead, (Quint.Map.get ls k).expiresAt ≤ c) :
    ((∀ t ∈ TASKS, taskViewT th («model::expireTasks» TASKS MAX_ATTEMPTS ts ls dead)
        («model::expireLeases» LEASE_IDS ls dead) c t = taskViewT th ts ls c t) ∧
      ∀ i ∈ LEASE_IDS, leaseView (Quint.Map.get («model::expireLeases» LEASE_IDS ls dead) i) c =
        leaseView (Quint.Map.get ls i) c) ∧
    ∀ x ∈ SESSION_IDS, sessionViewT th («model::expireLeases» LEASE_IDS ls dead)
        («model::expireSessions» SESSION_IDS ss dead) c x = sessionViewT th ls ss c x := by
  refine ⟨⟨fun u hu => ?_, fun i hi => ?_⟩, fun x hx => ?_⟩
  · by_cases hk : ∃ k ∈ dead, (Quint.Map.get ls k).taskId = u
    · obtain ⟨k, hk, hku⟩ := hk
      obtain ⟨hkL, hkc, hkr⟩ := hd k hk
      have hb := hB.busy k hkL hkc hkr (hku ▸ hu)
      rw [hku] at hb
      have hget := expT_in (MAXA := MAX_ATTEMPTS) (ts := ts) hu hk hku
      rw [taskViewT_idle (th := th) (ts := «model::expireTasks» TASKS MAX_ATTEMPTS ts ls dead)
          (ls := «model::expireLeases» LEASE_IDS ls dead) (c := c) (u := u) (fun hC => by
          have := hC.1
          rw [hget] at this
          by_cases hm : (Quint.Map.get ts u).attempts ≥ MAX_ATTEMPTS <;> simp [hm] at this),
        hget, taskViewT_ended ⟨hb, k, hkL, hkc, hkr, hku, hpast k hk⟩]
    · rw [taskViewT_eq, taskViewT_eq, expT_out hu (fun k hk' he => hk ⟨k, hk', he⟩)]
      have hiff : (∃ i ∈ LEASE_IDS, (Quint.Map.get («model::expireLeases» LEASE_IDS ls dead) i).created = true ∧
          (Quint.Map.get («model::expireLeases» LEASE_IDS ls dead) i).released = false ∧
          (Quint.Map.get («model::expireLeases» LEASE_IDS ls dead) i).taskId = u ∧
          (Quint.Map.get («model::expireLeases» LEASE_IDS ls dead) i).expiresAt ≤ c) ↔
        (∃ i ∈ LEASE_IDS, (Quint.Map.get ls i).created = true ∧ (Quint.Map.get ls i).released = false ∧
          (Quint.Map.get ls i).taskId = u ∧ (Quint.Map.get ls i).expiresAt ≤ c) := by
        constructor
        · rintro ⟨i, hi, a, b, d, e⟩
          by_cases hm : i ∈ dead
          · rw [expL_in hi hm] at d; exact (hk ⟨i, hm, d⟩).elim
          · rw [expL_out hi hm] at a b d e; exact ⟨i, hi, a, b, d, e⟩
        · rintro ⟨i, hi, a, b, d, e⟩
          by_cases hm : i ∈ dead
          · exact (hk ⟨i, hm, d⟩).elim
          · refine ⟨i, hi, ?_⟩; rw [expL_out hi hm]; exact ⟨a, b, d, e⟩
      simp only [hiff]
  · by_cases hm : i ∈ dead
    · obtain ⟨_, hc, hr⟩ := hd i hm
      rw [expL_in hi hm]
      unfold leaseView
      simp [hc, hr, hpast i hm]
    · rw [expL_out hi hm]
  · by_cases hS : (Quint.Map.get ss x).opened = true ∧ (Quint.Map.get ss x).leaseId ∈ dead ∧
        (Quint.Map.get ss x).status = .SRunning
    · have hget : Quint.Map.get («model::expireSessions» SESSION_IDS ss dead) x =
          { Quint.Map.get ss x with status := .SInterrupted } := by rw [expS_get hx, if_pos hS]
      obtain ⟨ho, hm, hrun⟩ := hS
      obtain ⟨hL, hc, hr⟩ := hd _ hm
      rw [sessionViewT_idle (th := th) (ls := «model::expireLeases» LEASE_IDS ls dead)
          (ss := «model::expireSessions» SESSION_IDS ss dead) (c := c) (x := x)
          (fun hC => by have := hC.2.1; rw [hget] at this; simp at this), hget,
        sessionViewT_ended ⟨ho, hrun, hL, hc, hr, hpast _ hm⟩]
    · have hget : Quint.Map.get («model::expireSessions» SESSION_IDS ss dead) x = Quint.Map.get ss x := by
        rw [expS_get hx, if_neg hS]
      by_cases hC : (Quint.Map.get ss x).opened = true ∧ (Quint.Map.get ss x).status = .SRunning ∧
          (Quint.Map.get ss x).leaseId ∈ LEASE_IDS ∧
          (Quint.Map.get ls (Quint.Map.get ss x).leaseId).created = true ∧
          (Quint.Map.get ls (Quint.Map.get ss x).leaseId).released = false ∧
          (Quint.Map.get ls (Quint.Map.get ss x).leaseId).expiresAt ≤ c
      · obtain ⟨b1, b2, b3, b4, b5, b6⟩ := hC
        have hm : (Quint.Map.get ss x).leaseId ∉ dead := fun hm => hS ⟨b1, hm, b2⟩
        have hl := expL_out (ls := ls) b3 hm
        rw [sessionViewT_ended (th := th) (ls := «model::expireLeases» LEASE_IDS ls dead)
          (ss := «model::expireSessions» SESSION_IDS ss dead) (c := c) (x := x)
          ⟨by rw [hget]; exact b1, by rw [hget]; exact b2, by rw [hget]; exact b3,
          by rw [hget, hl]; exact b4, by rw [hget, hl]; exact b5, by rw [hget, hl]; exact b6⟩,
          sessionViewT_ended ⟨b1, b2, b3, b4, b5, b6⟩, hget]
      · rw [sessionViewT_idle hC, sessionViewT_idle (th := th) (ls := «model::expireLeases» LEASE_IDS ls dead)
          (ss := «model::expireSessions» SESSION_IDS ss dead) (c := c) (x := x) (fun hA => by
          rw [hget] at hA
          obtain ⟨a1, a2, a3, a4, a5, a6⟩ := hA
          by_cases hm : (Quint.Map.get ss x).leaseId ∈ dead
          · rw [expL_in a3 hm] at a5; simp at a5
          · rw [expL_out a3 hm] at a4 a5 a6; exact hC ⟨a1, a2, a3, a4, a5, a6⟩), hget]

/-- info: 'props.obs_expire' depends on axioms: [propext, Classical.choice, Quot.sound] -/
#guard_msgs in
#print axioms obs_expire

/-! ### C2 over the steps -/

/-- A step that records the expiry of leases already past their deadline (or a clock step) keeps C2. -/
theorem c2_record {TASKS WORKERS SESSION_IDS LEASE_IDS : Std.ExtTreeSet Int compare}
    {MAX_SEQ TTL MAX_TIME MAX_ATTEMPTS : Int}
    {th : Theory TASKS WORKERS SESSION_IDS LEASE_IDS MAX_SEQ TTL MAX_TIME MAX_ATTEMPTS}
    {s s' : State (FieldAbstractType TASKS WORKERS SESSION_IDS LEASE_IDS MAX_SEQ TTL MAX_TIME MAX_ATTEMPTS)}
    {dead : Quint.Set Int}
    (h1 : Inv1 LEASE_IDS TASKS s.tasks s.leases) (hB : InvB LEASE_IDS TASKS s.tasks s.leases)
    (hd : DeadOk LEASE_IDS s.leases dead) (hpast : ∀ k ∈ dead, (Quint.Map.get s.leases k).expiresAt ≤ s.now)
    (eT : s'.tasks = «model::expireTasks» TASKS MAX_ATTEMPTS s.tasks s.leases dead)
    (eL : s'.leases = «model::expireLeases» LEASE_IDS s.leases dead)
    (eS : s'.sessions = «model::expireSessions» SESSION_IDS s.sessions dead)
    (eE : s'.events = s.events) (pT : s'.prevTasks = s.tasks) (pL : s'.prevLeases = s.leases)
    (pS : s'.prevSessions = s.sessions) (pE : s'.prevEvents = s.events) (pN : s'.prevNow = s.now)
    (hN : s'.now = s.now ∨ s'.lastReq.kind = ReqKind.KClock) :
    C2At th s' := by
  unfold C2At
  refine ⟨⟨⟨fun i hi hc => ?_, fun y hy hc => ?_⟩, fun y hy hc => ?_⟩, fun hp => ?_⟩
  · exfalso; apply hc.2; rw [eL, pL]; exact expL_exp i hi
  · exfalso
    have h0 := hc.1
    rw [eS, (expS_frame y hy).1] at h0
    apply hc.2; rw [pS]; exact h0
  · exfalso; apply hc; rw [eE, pE]
  · rcases hN with hN | hN
    · unfold ObsSame
      rw [eT, eL, eS, eE, pT, pL, pS, pE, pN, hN]
      exact ⟨obs_expire h1 hB hd hpast, rfl⟩
    · exfalso
      rcases hp with (⟨⟨hk, _⟩, _⟩ | ⟨⟨⟨⟨hk, _⟩, _⟩, _⟩, _⟩) | ⟨⟨hk, _⟩, _⟩ <;> rw [hN] at hk <;> cases hk

/-- info: 'props.c2_record' depends on axioms: [propext, Classical.choice, Quot.sound] -/
#guard_msgs in
#print axioms c2_record

theorem c2_step {TASKS WORKERS SESSION_IDS LEASE_IDS : Std.ExtTreeSet Int compare}
    {MAX_SEQ TTL MAX_TIME MAX_ATTEMPTS : Int} (hL : ∀ i ∈ LEASE_IDS, i < «model::BIG»)
    {th : Theory TASKS WORKERS SESSION_IDS LEASE_IDS MAX_SEQ TTL MAX_TIME MAX_ATTEMPTS} {s s'}
    (h : Inv1 LEASE_IDS TASKS s.tasks s.leases) (hB : InvB LEASE_IDS TASKS s.tasks s.leases) (hs : Step th s s') :
    C2At th s' := by
  cases hs with
  | claim_refuse_commitR =>
    exact ⟨⟨⟨fun _ _ hc => (hc.2 rfl).elim, fun _ _ hc => (hc.2 hc.1).elim⟩, fun _ _ hc => (hc rfl).elim⟩,
      fun _ => ⟨⟨⟨fun _ _ => rfl, fun _ _ => rfl⟩, fun _ _ => rfl⟩, rfl⟩⟩
  | claim_recordR_commitR =>
    exact c2_record h hB deadOk_deadOf deadOf_past rfl rfl rfl rfl rfl rfl rfl rfl rfl (Or.inl rfl)
  | claim_commitR seqs results t ht w hw l hl x hx hseqs hres pay hpay c hc h1 h2 h3 =>
    obtain ⟨hidL, hidc⟩ := claim_id_free hL h3
    unfold C2At
    dsimp only
    refine ⟨⟨⟨fun i hi hc => ?_, fun y hy hc => ?_⟩, fun _ _ hc => (hc rfl).elim⟩, fun hp => ?_⟩
    · exfalso
      apply hc.2
      have hne : i ≠ «model::minOf» (Quint.Set.filter LEASE_IDS fun i => !(Quint.Map.get s.leases i).created)
          «model::BIG» := fun he => by rw [he, hidc] at hc; exact Bool.noConfusion hc.1
      rw [Quint.Map.get_mapBy _ hi]
      simp only [hne, ↓reduceIte]
      exact exp_ite rfl
    · have hc1 := hc.1
      rw [Quint.Map.get_mapBy _ hy] at hc1
      split at hc1
      · exact (hc.2 hc1).elim
      · exact (hc.2 hc1).elim
    · rcases hp with (⟨⟨_, i, hi, hwi, hlive⟩, hst⟩ | ⟨⟨⟨⟨hk, _⟩, _⟩, _⟩, _⟩) | ⟨⟨hk, _⟩, _⟩
      · exfalso
        rw [uOf_mem] at hi
        rw [leaseAtT_of hi.1] at hwi hlive
        rw [taskAtT_of ht] at hst
        have hact := activeLease_eq hi.1 hi.2.1.1 hi.2.1.2 hi.2.2 (Int.le_of_lt (hL i hi.1))
          (fun k hk k1 k2 k3 => h.uniq k hk i hi.1 k1 k2 hi.2.1.1 hi.2.1.2 (k3.trans hi.2.2.symm))
        have hbusy : (decide ((Quint.Map.get s.tasks t).status = TaskStatus.TLeased) ||
            decide ((Quint.Map.get s.tasks t).status = TaskStatus.TRunning)) = true := by
          simp at hst; simp [hst]
        by_cases hi0 : i = «model::NO_ID»
        · have hq : ¬(Quint.Map.get s.tasks t).status = TaskStatus.TQueued := by
            simp at hst; rcases hst with hh | hh <;> simp [hh]
          exact (h2 hq).1.1.2 (hact.trans hi0)
        · exact h1 ⟨⟨by rw [hact]; exact hi0, by rw [hact]; exact hlive⟩, by rw [hact]; exact hwi⟩ hbusy
      · cases hk
      · cases hk
  | renew_commitR seqs results t ht w hw l hl x hx hseqs hres pay hpay c hc hh =>
    obtain ⟨hheld, htl⟩ := heldAtT_of_holder (th := th) hh
    unfold C2At
    dsimp only
    refine ⟨⟨⟨fun i hi hc => ?_, fun _ _ hc => (hc.2 hc.1).elim⟩, fun _ _ hc => (hc rfl).elim⟩, fun hp => ?_⟩
    · by_cases hil : l = i
      · subst hil
        exact ⟨rfl, htl ▸ hheld⟩
      · exfalso
        apply hc.2
        rw [Quint.Map.get_setBy_of_ne _ hil]
    · rcases hp with (⟨⟨hk, _⟩, _⟩ | ⟨⟨⟨⟨hk, _⟩, _⟩, _⟩, _⟩) | ⟨⟨hk, _⟩, _⟩ <;> cases hk
  | renew_recordR_commitR =>
    exact c2_record h hB (deadOk_single ‹_›) (single_past ‹_›) rfl rfl rfl rfl rfl rfl rfl rfl rfl (Or.inl rfl)
  | renew_refuse_commitR =>
    exact ⟨⟨⟨fun _ _ hc => (hc.2 rfl).elim, fun _ _ hc => (hc.2 hc.1).elim⟩, fun _ _ hc => (hc rfl).elim⟩,
      fun _ => ⟨⟨⟨fun _ _ => rfl, fun _ _ => rfl⟩, fun _ _ => rfl⟩, rfl⟩⟩
  | openSession_refuse_commitR_6 =>
    exact ⟨⟨⟨fun _ _ hc => (hc.2 rfl).elim, fun _ _ hc => (hc.2 hc.1).elim⟩, fun _ _ hc => (hc rfl).elim⟩,
      fun _ => ⟨⟨⟨fun _ _ => rfl, fun _ _ => rfl⟩, fun _ _ => rfl⟩, rfl⟩⟩
  | openSession_refuse_commitR_7 =>
    exact ⟨⟨⟨fun _ _ hc => (hc.2 rfl).elim, fun _ _ hc => (hc.2 hc.1).elim⟩, fun _ _ hc => (hc rfl).elim⟩,
      fun _ => ⟨⟨⟨fun _ _ => rfl, fun _ _ => rfl⟩, fun _ _ => rfl⟩, rfl⟩⟩
  | openSession_refuse_commitR_8 =>
    exact ⟨⟨⟨fun _ _ hc => (hc.2 rfl).elim, fun _ _ hc => (hc.2 hc.1).elim⟩, fun _ _ hc => (hc rfl).elim⟩,
      fun _ => ⟨⟨⟨fun _ _ => rfl, fun _ _ => rfl⟩, fun _ _ => rfl⟩, rfl⟩⟩
  | openSession_commitR seqs results t ht w hw l hl x hx hseqs hres pay hpay c hc h1 h2 h3 h4 =>
    obtain ⟨hheld, _⟩ := heldAtT_of_holder (th := th) h2
    unfold C2At
    dsimp only
    refine ⟨⟨⟨fun _ _ hc => (hc.2 rfl).elim, fun y hy hc => ?_⟩, fun _ _ hc => (hc rfl).elim⟩, fun hp => ?_⟩
    · by_cases hxy : x = y
      · subst hxy
        rw [Quint.Map.get_put_self]
        exact ⟨hheld, rfl⟩
      · have hc1 := hc.1
        simp only [Quint.Map.get_put_of_ne _ hxy] at hc1
        exact (hc.2 hc1).elim
    · rcases hp with (⟨⟨hk, _⟩, _⟩ | ⟨⟨⟨⟨_, hop⟩, _⟩, _⟩, _⟩) | ⟨⟨hk, _⟩, _⟩
      · cases hk
      · simp only [sessionAtT_of hx] at hop
        exact (h3 hop).elim
      · cases hk
  | openSession_recordR_commitR =>
    exact c2_record h hB (deadOk_single ‹_›) (single_past ‹_›) rfl rfl rfl rfl rfl rfl rfl rfl rfl (Or.inl rfl)
  | openSession_refuse_commitR_11 =>
    exact ⟨⟨⟨fun _ _ hc => (hc.2 rfl).elim, fun _ _ hc => (hc.2 hc.1).elim⟩, fun _ _ hc => (hc rfl).elim⟩,
      fun _ => ⟨⟨⟨fun _ _ => rfl, fun _ _ => rfl⟩, fun _ _ => rfl⟩, rfl⟩⟩
  | ingest_refuse_commitR_12 =>
    exact ⟨⟨⟨fun _ _ hc => (hc.2 rfl).elim, fun _ _ hc => (hc.2 hc.1).elim⟩, fun _ _ hc => (hc rfl).elim⟩,
      fun _ => ⟨⟨⟨fun _ _ => rfl, fun _ _ => rfl⟩, fun _ _ => rfl⟩, rfl⟩⟩
  | ingest_refuse_commitR_13 =>
    exact ⟨⟨⟨fun _ _ hc => (hc.2 rfl).elim, fun _ _ hc => (hc.2 hc.1).elim⟩, fun _ _ hc => (hc rfl).elim⟩,
      fun _ => ⟨⟨⟨fun _ _ => rfl, fun _ _ => rfl⟩, fun _ _ => rfl⟩, rfl⟩⟩
  | ingest_refuse_commitR_14 =>
    exact ⟨⟨⟨fun _ _ hc => (hc.2 rfl).elim, fun _ _ hc => (hc.2 hc.1).elim⟩, fun _ _ hc => (hc rfl).elim⟩,
      fun _ => ⟨⟨⟨fun _ _ => rfl, fun _ _ => rfl⟩, fun _ _ => rfl⟩, rfl⟩⟩
  | ingest_refuse_commitR_15 =>
    exact ⟨⟨⟨fun _ _ hc => (hc.2 rfl).elim, fun _ _ hc => (hc.2 hc.1).elim⟩, fun _ _ hc => (hc rfl).elim⟩,
      fun _ => ⟨⟨⟨fun _ _ => rfl, fun _ _ => rfl⟩, fun _ _ => rfl⟩, rfl⟩⟩
  | ingest_refuse_commitR_16 =>
    exact ⟨⟨⟨fun _ _ hc => (hc.2 rfl).elim, fun _ _ hc => (hc.2 hc.1).elim⟩, fun _ _ hc => (hc rfl).elim⟩,
      fun _ => ⟨⟨⟨fun _ _ => rfl, fun _ _ => rfl⟩, fun _ _ => rfl⟩, rfl⟩⟩
  | ingest_commitR_17 seqs results t ht w hw l hl x hx hseqs hres pay hpay c hc hop hwk hlk k hk hkgt hhold hrun
      hbad hgt hmem =>
    obtain ⟨hheld, _⟩ := heldAtT_of_holder (th := th) hhold
    unfold C2At
    dsimp only
    refine ⟨⟨⟨fun i hi hc => ?_, fun y hy hc => ?_⟩, fun y hy hne => ?_⟩, fun hp => ?_⟩
    · exfalso
      apply hc.2
      rw [Quint.Map.get_setBy]
      split
      · next he => subst he; rfl
      · rfl
    · have hc1 := hc.1
      rw [Quint.Map.get_put] at hc1
      split at hc1
      · next he => subst he; exact (hc.2 hop).elim
      · exact (hc.2 hc1).elim
    · by_cases hyx : y = x
      · subst hyx; exact ⟨hheld, hlk⟩
      · exact (hne (rows_union_other (fun e he => by
          simp only [Quint.Set.mem_map] at he; obtain ⟨_, _, rfl⟩ := he; rfl) hyx)).elim
    · rcases hp with (⟨⟨hk', _⟩, _⟩ | ⟨⟨⟨⟨hk', _⟩, _⟩, _⟩, _⟩) | ⟨_, hall⟩
      · cases hk'
      · cases hk'
      · simp only [sessionAtT_of hx] at hall
        have := hall k hk
        omega
  | ingest_commitR_18 seqs results t ht w hw l hl x hx hseqs hres pay hpay c hc hop hwk hlk k hk hkgt hhold hrun
      hbad hnt =>
    obtain ⟨hheld, _⟩ := heldAtT_of_holder (th := th) hhold
    unfold C2At
    dsimp only
    refine ⟨⟨⟨fun _ _ hc => (hc.2 rfl).elim, fun y hy hc => ?_⟩, fun y hy hne => ?_⟩, fun hp => ?_⟩
    · have hc1 := hc.1
      rw [Quint.Map.get_put] at hc1
      split at hc1
      · next he => subst he; exact (hc.2 hop).elim
      · exact (hc.2 hc1).elim
    · by_cases hyx : y = x
      · subst hyx; exact ⟨hheld, hlk⟩
      · exact (hne (rows_union_other (fun e he => by
          simp only [Quint.Set.mem_map] at he; obtain ⟨_, _, rfl⟩ := he; rfl) hyx)).elim
    · rcases hp with (⟨⟨hk', _⟩, _⟩ | ⟨⟨⟨⟨hk', _⟩, _⟩, _⟩, _⟩) | ⟨_, hall⟩
      · cases hk'
      · cases hk'
      · simp only [sessionAtT_of hx] at hall
        have := hall k hk
        omega
  | ingest_recordR_commitR =>
    exact c2_record h hB (deadOk_single ‹_›) (single_past ‹_›) rfl rfl rfl rfl rfl rfl rfl rfl rfl (Or.inl rfl)
  | ingest_refuse_commitR_20 =>
    exact ⟨⟨⟨fun _ _ hc => (hc.2 rfl).elim, fun _ _ hc => (hc.2 hc.1).elim⟩, fun _ _ hc => (hc rfl).elim⟩,
      fun _ => ⟨⟨⟨fun _ _ => rfl, fun _ _ => rfl⟩, fun _ _ => rfl⟩, rfl⟩⟩
  | cancel_refuse_commitR =>
    exact ⟨⟨⟨fun _ _ hc => (hc.2 rfl).elim, fun _ _ hc => (hc.2 hc.1).elim⟩, fun _ _ hc => (hc rfl).elim⟩,
      fun _ => ⟨⟨⟨fun _ _ => rfl, fun _ _ => rfl⟩, fun _ _ => rfl⟩, rfl⟩⟩
  | cancel_recordR_commitR =>
    exact c2_record h hB deadOk_deadOf deadOf_past rfl rfl rfl rfl rfl rfl rfl rfl rfl (Or.inl rfl)
  | cancel_commitR =>
    unfold C2At
    dsimp only
    refine ⟨⟨⟨fun i hi hc => (hc.2 ?_).elim, fun y hy hc => ?_⟩, fun _ _ hc => (hc rfl).elim⟩, fun hp => ?_⟩
    · rw [Quint.Map.get_mapBy _ hi]; exact exp_ite rfl
    · have hc1 := hc.1
      rw [Quint.Map.get_mapBy _ hy] at hc1
      split at hc1 <;> exact (hc.2 hc1).elim
    · rcases hp with (⟨⟨hk, _⟩, _⟩ | ⟨⟨⟨⟨hk, _⟩, _⟩, _⟩, _⟩) | ⟨⟨hk, _⟩, _⟩ <;> cases hk
  | read_recordR_commitR =>
    exact c2_record h hB deadOk_deadOf deadOf_past rfl rfl rfl rfl rfl rfl rfl rfl rfl (Or.inl rfl)
  | sweep_recordR_commitR =>
    exact c2_record h hB deadOk_deadAt deadAt_past rfl rfl rfl rfl rfl rfl rfl rfl rfl (Or.inl rfl)
  | tick =>
    refine c2_record h hB (deadOk_tick fun i hi => ?_) (fun k hk => ?_) rfl rfl rfl rfl rfl rfl rfl rfl rfl
      (Or.inr rfl)
    · simp only [Bool.and_eq_true, Bool.not_eq_true'] at hi
      exact ⟨hi.1.1.1.1, hi.1.1.1.2⟩
    · split at hk
      · simp at hk
      · simp only [Quint.Set.mem_filter, Bool.and_eq_true, Bool.not_eq_true', decide_eq_true_eq] at hk
        exact hk.2.1.1.2
  | idle_refuse_commitR =>
    exact ⟨⟨⟨fun _ _ hc => (hc.2 rfl).elim, fun _ _ hc => (hc.2 hc.1).elim⟩, fun _ _ hc => (hc rfl).elim⟩,
      fun _ => ⟨⟨⟨fun _ _ => rfl, fun _ _ => rfl⟩, fun _ _ => rfl⟩, rfl⟩⟩

/-- info: 'props.c2_step' depends on axioms: [propext, Classical.choice, Quot.sound] -/
#guard_msgs in
#print axioms c2_step

/-- `inv_C2` in every reachable state, for every value of the constants the approved assumes accept. -/
theorem inv_C2_of {TASKS WORKERS SESSION_IDS LEASE_IDS : Std.ExtTreeSet Int compare}
    {MAX_SEQ TTL MAX_TIME MAX_ATTEMPTS : Int}
    (th : Theory TASKS WORKERS SESSION_IDS LEASE_IDS MAX_SEQ TTL MAX_TIME MAX_ATTEMPTS)
    (st : State (FieldAbstractType TASKS WORKERS SESSION_IDS LEASE_IDS MAX_SEQ TTL MAX_TIME MAX_ATTEMPTS))
    (hr : (relationalTransitionSystem TASKS WORKERS SESSION_IDS LEASE_IDS MAX_SEQ TTL MAX_TIME MAX_ATTEMPTS).reachable
      th st) :
    C2At th st :=
  (reachable_induction (P := fun th s => Inv1 LEASE_IDS TASKS s.tasks s.leases ∧
      InvB LEASE_IDS TASKS s.tasks s.leases ∧ C2At th s)
    (fun _ _ _ hi => ⟨inv1_init hi, invB_init hi, by
      cases hi
      exact ⟨⟨⟨fun _ _ hc => (hc.2 rfl).elim, fun _ _ hc => (hc.2 hc.1).elim⟩, fun _ _ hc => (hc rfl).elim⟩,
        fun _ => ⟨⟨⟨fun _ _ => rfl, fun _ _ => rfl⟩, fun _ _ => rfl⟩, rfl⟩⟩⟩)
    (fun _ _ _ has hP hst => ⟨inv1_step hP.1 hst, invB_step hP.1 hP.2.1 hst,
      c2_step (assm_ok has).1 hP.1 hP.2.1 hst⟩) th st hr).2.2

/-- info: 'props.inv_C2_of' depends on axioms: [propext, Classical.choice, Quot.sound] -/
#guard_msgs in
#print axioms inv_C2_of

theorem inv_C2_holds : holds% inv_C2 := inv_C2_holds_of fun th st hr => inv_C2_of th st hr

/-! ## C4: a stored result item settles session, lease and task in its own step

`inv_C4` needs the approved `assume leaseIdsBelowBig = LEASE_IDS.forall(i => i < BIG)`: without it a claim can take
`minOf(free, BIG) = BIG`, a lease id that already exists, and overwrite the lease of a settled session. -/
def settledInT {TASKS WORKERS SESSION_IDS LEASE_IDS : Std.ExtTreeSet Int compare}
    {MAX_SEQ TTL MAX_TIME MAX_ATTEMPTS : Int}
    (th : Theory TASKS WORKERS SESSION_IDS LEASE_IDS MAX_SEQ TTL MAX_TIME MAX_ATTEMPTS)
    (ts : Quint.Map Int Task) (ls : Quint.Map Int Lease) (ss : Quint.Map Int Session) (x : Int) : Bool :=
  settledIn (TASKS := TASKS) (WORKERS := WORKERS) (SESSION_IDS := SESSION_IDS) (LEASE_IDS := LEASE_IDS)
    (MAX_SEQ := MAX_SEQ) (TTL := TTL) (MAX_TIME := MAX_TIME) (MAX_ATTEMPTS := MAX_ATTEMPTS) ts ls ss x th

/-- `inv_C4` of the state `s`, with the helpers applied to the theory. -/
def C4At {TASKS WORKERS SESSION_IDS LEASE_IDS : Std.ExtTreeSet Int compare} {MAX_SEQ TTL MAX_TIME MAX_ATTEMPTS : Int}
    (th : Theory TASKS WORKERS SESSION_IDS LEASE_IDS MAX_SEQ TTL MAX_TIME MAX_ATTEMPTS)
    (s : State (FieldAbstractType TASKS WORKERS SESSION_IDS LEASE_IDS MAX_SEQ TTL MAX_TIME MAX_ATTEMPTS)) : Prop :=
  ∀ x ∈ SESSION_IDS, (Quint.Map.get s.sessions x).opened = true →
    (decide (resultRowsOf s.events x ≠ Quint.Set.ofList []) = settledInT th s.tasks s.leases s.sessions x ∧
      ∀ r ∈ resultRowsOf s.events x, statusMatches (Quint.Map.get s.sessions x).status r.payload = true) ∧
    (resultRowsOf s.events x ≠ Quint.Set.ofList [] ∧ resultRowsOf s.prevEvents x = Quint.Set.ofList [] →
      (¬(Quint.Map.get s.prevSessions x).status ∈ TERMINAL_SESSION ∧
          ¬(leaseAtT th s.prevLeases (Quint.Map.get s.sessions x).leaseId).released = true) ∧
        ¬(taskAtT th s.prevTasks (Quint.Map.get s.sessions x).taskId).status ∈
          Quint.Set.ofList [TaskStatus.TDone, TaskStatus.TFailed])

/-- `C4At` is `inv_C4`: a proof of `C4At` in every reachable state of every instance is `holds% inv_C4`. -/
theorem inv_C4_holds_of
    (h : ∀ {TASKS WORKERS SESSION_IDS LEASE_IDS : Std.ExtTreeSet Int compare} {MAX_SEQ TTL MAX_TIME MAX_ATTEMPTS : Int}
      (th : Theory TASKS WORKERS SESSION_IDS LEASE_IDS MAX_SEQ TTL MAX_TIME MAX_ATTEMPTS) st,
      (relationalTransitionSystem TASKS WORKERS SESSION_IDS LEASE_IDS MAX_SEQ TTL MAX_TIME MAX_ATTEMPTS).reachable
        th st → C4At th st) :
    holds% inv_C4 := by
  intro TASKS WORKERS SESSION_IDS LEASE_IDS MAX_SEQ TTL MAX_TIME MAX_ATTEMPTS th st hr
  exact h th st hr

/-- info: 'props.inv_C4_holds_of' depends on axioms: [propext, Classical.choice, Quot.sound] -/
#guard_msgs in
#print axioms inv_C4_holds_of

theorem rr_ne_iff {evs : Quint.Set Event} {x : Int} :
    resultRowsOf evs x ≠ Quint.Set.ofList [] ↔ ∃ e ∈ evs, e.sessionId = x ∧ e.isResult = true := by
  constructor
  · intro h
    refine Classical.byContradiction fun hn => h (Std.ExtTreeSet.ext_mem fun e => ?_)
    simp only [resultRowsOf, Quint.Set.mem_filter, Bool.and_eq_true, decide_eq_true_eq, Quint.Set.mem_ofList,
      List.not_mem_nil, iff_false]
    exact fun ⟨he, hs, hr⟩ => hn ⟨e, he, hs, hr⟩
  · rintro ⟨e, he, hs, hr⟩ heq
    have hm : e ∈ resultRowsOf evs x := by simp [resultRowsOf, he, hs, hr]
    rw [heq] at hm
    simp at hm

/-- info: 'props.rr_ne_iff' depends on axioms: [propext, Classical.choice, Quot.sound] -/
#guard_msgs in
#print axioms rr_ne_iff

theorem settled_true {TASKS WORKERS SESSION_IDS LEASE_IDS : Std.ExtTreeSet Int compare}
    {MAX_SEQ TTL MAX_TIME MAX_ATTEMPTS : Int}
    (th : Theory TASKS WORKERS SESSION_IDS LEASE_IDS MAX_SEQ TTL MAX_TIME MAX_ATTEMPTS)
    {ts : Quint.Map Int Task} {ls : Quint.Map Int Lease} {ss : Quint.Map Int Session} {x : Int} {p : Payload}
    (hl : (Quint.Map.get ss x).leaseId ∈ LEASE_IDS) (ht : (Quint.Map.get ss x).taskId ∈ TASKS)
    (hp : p = .PCompleted ∨ p = .PFailed ∨ p = .PAborted)
    (hs : (Quint.Map.get ss x).status = «model::sessionStatusOf» p)
    (hc : (Quint.Map.get ls (Quint.Map.get ss x).leaseId).created = true)
    (hr : (Quint.Map.get ls (Quint.Map.get ss x).leaseId).released = true)
    (hrr : (Quint.Map.get ls (Quint.Map.get ss x).leaseId).releaseReason =
      if p = .PCompleted then .RCompleted else .RFailed)
    (htk : (Quint.Map.get ts (Quint.Map.get ss x).taskId).status = if p = .PCompleted then .TDone else .TFailed) :
    settledInT th ts ls ss x = true := by
  cases th
  rcases hp with rfl | rfl | rfl <;>
    simp_all [settledInT, settledIn, leaseAt, taskAt, «model::sessionStatusOf», TERMINAL_SESSION]

/-- info: 'props.settled_true' depends on axioms: [propext, Classical.choice, Quot.sound] -/
#guard_msgs in
#print axioms settled_true

theorem settled_false {TASKS WORKERS SESSION_IDS LEASE_IDS : Std.ExtTreeSet Int compare}
    {MAX_SEQ TTL MAX_TIME MAX_ATTEMPTS : Int}
    (th : Theory TASKS WORKERS SESSION_IDS LEASE_IDS MAX_SEQ TTL MAX_TIME MAX_ATTEMPTS)
    {ts : Quint.Map Int Task} {ls : Quint.Map Int Lease} {ss : Quint.Map Int Session} {x : Int}
    (hl : (Quint.Map.get ss x).leaseId ∈ LEASE_IDS)
    (h : (Quint.Map.get ss x).status = .SRunning ∨ (Quint.Map.get ss x).status = .SInterrupted ∨
      ((Quint.Map.get ss x).status = .SAborted ∧
        (Quint.Map.get ls (Quint.Map.get ss x).leaseId).releaseReason = .RCancelled)) :
    settledInT th ts ls ss x = false := by
  cases th
  rcases h with h | h | ⟨h, h'⟩ <;> simp [settledInT, settledIn, leaseAt, hl, h, TERMINAL_SESSION] <;> simp [h']

/-- info: 'props.settled_false' depends on axioms: [propext, Classical.choice, Quot.sound] -/
#guard_msgs in
#print axioms settled_false

theorem statusMatches_of {p : Payload} (hp : p = .PCompleted ∨ p = .PFailed ∨ p = .PAborted) :
    statusMatches («model::sessionStatusOf» p) p = true := by
  rcases hp with rfl | rfl | rfl <;> simp [statusMatches, «model::sessionStatusOf»]

/-- info: 'props.statusMatches_of' depends on axioms: [propext] -/
#guard_msgs in
#print axioms statusMatches_of

/-- An active lease other than NO_ID is an unreleased lease of the task, when every lease id is below BIG. -/
theorem act_mem {L : Quint.Set Int} {ls : Quint.Map Int Lease} {t : Int} (hL : ∀ i ∈ L, i < «model::BIG»)
    (h : «model::activeLease» L ls t ≠ «model::NO_ID») :
    «model::activeLease» L ls t ∈ L ∧ (Quint.Map.get ls («model::activeLease» L ls t)).created = true ∧
      (Quint.Map.get ls («model::activeLease» L ls t)).released = false ∧
      (Quint.Map.get ls («model::activeLease» L ls t)).taskId = t := by
  by_cases he : «model::activeLeases» L ls t = Quint.Set.ofList []
  · exact (h (by unfold «model::activeLease»; simp [he])).elim
  · have hj : ∃ j, j ∈ «model::activeLeases» L ls t := by
      refine Classical.byContradiction fun hn => he (Std.ExtTreeSet.ext_mem fun k => ?_)
      simp only [Quint.Set.mem_ofList, List.not_mem_nil, iff_false]
      exact fun hk => hn ⟨k, hk⟩
    obtain ⟨j, hjm⟩ := hj
    have hdef : «model::activeLease» L ls t = «model::minOf» («model::activeLeases» L ls t) «model::BIG» := by
      unfold «model::activeLease»; simp [he]
    rw [hdef]
    rcases minOf_mem_or («model::activeLeases» L ls t) «model::BIG» with hm | hm
    · simp only [«model::activeLeases», Quint.Set.mem_filter, Bool.and_eq_true, Bool.not_eq_true',
        decide_eq_true_eq] at hm
      exact ⟨hm.1, hm.2.1.1, hm.2.1.2, hm.2.2⟩
    · have hle := minOf_le_mem _ «model::BIG» j hjm
      simp only [«model::activeLeases», Quint.Set.mem_filter] at hjm
      have := hL j hjm.1
      omega

/-- info: 'props.act_mem' depends on axioms: [propext, Classical.choice, Quot.sound] -/
#guard_msgs in
#print axioms act_mem

/-- C4's supporting invariants: an opened session's lease exists and is of its task, and no two opened sessions
share a lease; the task of an unreleased lease is neither done nor failed; a session with no result item is
running, interrupted, or aborted by a cancel that released its lease; a result item's payload is a terminal one, and
its session, lease and task were settled by it. -/
structure Inv4 (T L S : Quint.Set Int) (ts : Quint.Map Int Task) (ls : Quint.Map Int Lease)
    (ss : Quint.Map Int Session) (evs : Quint.Set Event) : Prop where
  ses : ∀ x ∈ S, (Quint.Map.get ss x).opened = true → (Quint.Map.get ss x).leaseId ∈ L ∧
    (Quint.Map.get ls (Quint.Map.get ss x).leaseId).created = true ∧
    (Quint.Map.get ls (Quint.Map.get ss x).leaseId).taskId = (Quint.Map.get ss x).taskId ∧
    (Quint.Map.get ss x).taskId ∈ T
  sesU : ∀ x ∈ S, ∀ y ∈ S, (Quint.Map.get ss x).opened = true → (Quint.Map.get ss y).opened = true →
    (Quint.Map.get ss x).leaseId = (Quint.Map.get ss y).leaseId → x = y
  dead : ∀ i ∈ L, (Quint.Map.get ls i).created = true → (Quint.Map.get ls i).released = false →
    (Quint.Map.get ls i).taskId ∈ T →
    (Quint.Map.get ts (Quint.Map.get ls i).taskId).status ≠ .TDone ∧
      (Quint.Map.get ts (Quint.Map.get ls i).taskId).status ≠ .TFailed
  noRes : ∀ x ∈ S, (Quint.Map.get ss x).opened = true → (∀ e ∈ evs, e.sessionId = x → e.isResult = false) →
    (Quint.Map.get ss x).status = .SRunning ∨ (Quint.Map.get ss x).status = .SInterrupted ∨
      ((Quint.Map.get ss x).status = .SAborted ∧
        (Quint.Map.get ls (Quint.Map.get ss x).leaseId).released = true ∧
        (Quint.Map.get ls (Quint.Map.get ss x).leaseId).releaseReason = .RCancelled)
  res : ∀ r ∈ evs, r.isResult = true →
    (r.payload = .PCompleted ∨ r.payload = .PFailed ∨ r.payload = .PAborted) ∧
    (Quint.Map.get ss r.sessionId).status = «model::sessionStatusOf» r.payload ∧
    (Quint.Map.get ls (Quint.Map.get ss r.sessionId).leaseId).released = true ∧
    (Quint.Map.get ls (Quint.Map.get ss r.sessionId).leaseId).releaseReason =
      (if r.payload = .PCompleted then .RCompleted else .RFailed) ∧
    (Quint.Map.get ts (Quint.Map.get ss r.sessionId).taskId).status =
      (if r.payload = .PCompleted then .TDone else .TFailed)

theorem sOf_ne_running {p : Payload} : «model::sessionStatusOf» p ≠ .SRunning := sessionStatusOf_ne p

/-- info: 'props.sOf_ne_running' depends on axioms: [propext] -/
#guard_msgs in
#print axioms sOf_ne_running

/-- The frame of `Inv4` for a step that adds no result item and changes no opened session but its status. -/
theorem inv4_frame {T L S : Quint.Set Int} {ts ts' : Quint.Map Int Task} {ls ls' : Quint.Map Int Lease}
    {ss ss' : Quint.Map Int Session} {evs evs' : Quint.Set Event}
    (h3 : Inv3 S ss evs) (h4 : Inv4 T L S ts ls ss evs)
    (hLP : ∀ i ∈ L, (Quint.Map.get ls i).created = true → (Quint.Map.get ls' i).created = true ∧
      (Quint.Map.get ls' i).taskId = (Quint.Map.get ls i).taskId ∧
      ((Quint.Map.get ls i).released = true → Quint.Map.get ls' i = Quint.Map.get ls i))
    (hLU : ∀ i ∈ L, (Quint.Map.get ls' i).created = true → (Quint.Map.get ls' i).released = false →
      (Quint.Map.get ls' i).taskId ∈ T →
      ((Quint.Map.get ts' (Quint.Map.get ls' i).taskId).status ≠ .TDone ∧
        (Quint.Map.get ts' (Quint.Map.get ls' i).taskId).status ≠ .TFailed) ∨
      ((Quint.Map.get ls i).created = true ∧ (Quint.Map.get ls i).released = false ∧
        (Quint.Map.get ls' i).taskId = (Quint.Map.get ls i).taskId))
    (hTD : ∀ u ∈ T, ((Quint.Map.get ts' u).status = .TDone ∨ (Quint.Map.get ts' u).status = .TFailed) →
      ((Quint.Map.get ts u).status = .TDone ∨ (Quint.Map.get ts u).status = .TFailed) ∨
      (∀ i ∈ L, (Quint.Map.get ls' i).created = true → (Quint.Map.get ls' i).released = false →
        (Quint.Map.get ls' i).taskId ≠ u))
    (hTP : ∀ u ∈ T, ((Quint.Map.get ts u).status = .TDone ∨ (Quint.Map.get ts u).status = .TFailed) →
      Quint.Map.get ts' u = Quint.Map.get ts u)
    (hSP : ∀ x ∈ S, (Quint.Map.get ss' x).opened = (Quint.Map.get ss x).opened ∧
      (Quint.Map.get ss' x).leaseId = (Quint.Map.get ss x).leaseId ∧
      (Quint.Map.get ss' x).taskId = (Quint.Map.get ss x).taskId ∧
      ((Quint.Map.get ss x).status ≠ .SRunning → (Quint.Map.get ss' x).status = (Quint.Map.get ss x).status) ∧
      ((Quint.Map.get ss x).status = .SRunning → (Quint.Map.get ss' x).status = .SRunning ∨
        (Quint.Map.get ss' x).status = .SInterrupted ∨
        ((Quint.Map.get ss' x).status = .SAborted ∧
          (Quint.Map.get ls' (Quint.Map.get ss x).leaseId).released = true ∧
          (Quint.Map.get ls' (Quint.Map.get ss x).leaseId).releaseReason = .RCancelled)))
    (hE : ∀ e ∈ evs', e.isResult = true → e ∈ evs) (hE' : ∀ e ∈ evs, e ∈ evs') :
    Inv4 T L S ts' ls' ss' evs' := by
  constructor
  · intro x hx ho
    obtain ⟨o, li, ti, _, _⟩ := hSP x hx
    rw [o] at ho
    obtain ⟨a, b, c, d⟩ := h4.ses x hx ho
    obtain ⟨b', c', _⟩ := hLP _ a b
    rw [li, ti]
    exact ⟨a, b', c'.trans c, d⟩
  · intro x hx y hy hox hoy hl
    obtain ⟨o1, l1, _⟩ := hSP x hx
    obtain ⟨o2, l2, _⟩ := hSP y hy
    rw [o1] at hox; rw [o2] at hoy; rw [l1, l2] at hl
    exact h4.sesU x hx y hy hox hoy hl
  · intro i hi hc hr ht
    rcases hLU i hi hc hr ht with h | ⟨c0, r0, t0⟩
    · exact h
    · rw [t0] at ht ⊢
      obtain ⟨d1, d2⟩ := h4.dead i hi c0 r0 ht
      refine ⟨fun hd => ?_, fun hf => ?_⟩
      · rcases hTD _ ht (Or.inl hd) with h | h
        · rcases h with h | h; exact d1 h; exact d2 h
        · exact h i hi hc hr t0
      · rcases hTD _ ht (Or.inr hf) with h | h
        · rcases h with h | h; exact d1 h; exact d2 h
        · exact h i hi hc hr t0
  · intro x hx ho hnr
    obtain ⟨o, li, _, sne, srun⟩ := hSP x hx
    rw [o] at ho
    have hnr' : ∀ e ∈ evs, e.sessionId = x → e.isResult = false := fun e he hs => hnr e (hE' e he) hs
    obtain ⟨a, b, _, _⟩ := h4.ses x hx ho
    rcases h4.noRes x hx ho hnr' with h | h | ⟨h, hr, hrr⟩
    · rcases srun h with h' | h' | ⟨h', hr', hrr'⟩
      · exact Or.inl h'
      · exact Or.inr (Or.inl h')
      · rw [li]; exact Or.inr (Or.inr ⟨h', hr', hrr'⟩)
    · rw [sne (by rw [h]; simp)]; exact Or.inr (Or.inl h)
    · rw [sne (by rw [h]; simp), li, (hLP _ a b).2.2 hr]; exact Or.inr (Or.inr ⟨h, hr, hrr⟩)
  · intro r hr hres
    have hr0 := hE r hr hres
    obtain ⟨p, st, rel, rr, tk⟩ := h4.res r hr0 hres
    have hxS := h3.ses r hr0
    have hox := h3.opened r hr0
    obtain ⟨o, li, ti, sne, _⟩ := hSP _ hxS
    obtain ⟨a, b, _, d⟩ := h4.ses _ hxS hox
    have hst : (Quint.Map.get ss' r.sessionId).status = (Quint.Map.get ss r.sessionId).status :=
      sne (by rw [st]; exact sOf_ne_running)
    have hls : Quint.Map.get ls' (Quint.Map.get ss r.sessionId).leaseId =
        Quint.Map.get ls (Quint.Map.get ss r.sessionId).leaseId := (hLP _ a b).2.2 rel
    have hts : Quint.Map.get ts' (Quint.Map.get ss r.sessionId).taskId =
        Quint.Map.get ts (Quint.Map.get ss r.sessionId).taskId := hTP _ d (by
      rw [tk]; split <;> simp)
    rw [hst, li, ti, hls, hts]
    exact ⟨p, st, rel, rr, tk⟩

/-- info: 'props.inv4_frame' depends on axioms: [propext, Classical.choice, Quot.sound] -/
#guard_msgs in
#print axioms inv4_frame

theorem noNewResult {evs evs' : Quint.Set Event} {x : Int} (hE : ∀ e ∈ evs', e.isResult = true → e ∈ evs)
    (h : resultRowsOf evs' x ≠ Quint.Set.ofList [] ∧ resultRowsOf evs x = Quint.Set.ofList []) : False := by
  obtain ⟨e, he, hs, hr⟩ := rr_ne_iff.mp h.1
  exact rr_ne_iff.mpr ⟨e, hE e he hr, hs, hr⟩ h.2

/-- info: 'props.noNewResult' depends on axioms: [propext, Classical.choice, Quot.sound] -/
#guard_msgs in
#print axioms noNewResult

theorem task_done_ne {P : Prop} {_ : Decidable P} {r k : Task}
    (hr : r.status ≠ .TDone ∧ r.status ≠ .TFailed)
    (h : (if P then r else k).status = .TDone ∨ (if P then r else k).status = .TFailed) :
    k.status = .TDone ∨ k.status = .TFailed := by
  by_cases hp : P
  · simp only [hp, ↓reduceIte] at h; rcases h with h | h; exact absurd h hr.1; exact absurd h hr.2
  · simpa [hp] using h

/-- info: 'props.task_done_ne' depends on axioms: [propext] -/
#guard_msgs in
#print axioms task_done_ne

/-- `Inv4` after a step that adds no result item, keeps every opened session but its status, and changes each
lease by keeping it, releasing an unreleased one, changing an unreleased one but its flags, or creating one. -/
theorem inv4_gen {T L S : Quint.Set Int} {ts ts' : Quint.Map Int Task} {ls ls' : Quint.Map Int Lease}
    {ss ss' : Quint.Map Int Session} {evs evs' : Quint.Set Event}
    (h1 : Inv1 L T ts ls) (h3 : Inv3 S ss evs) (h4 : Inv4 T L S ts ls ss evs)
    (hother : ∀ i ∈ L, Quint.Map.get ls' i = Quint.Map.get ls i ∨
      ((Quint.Map.get ls i).created = true ∧ (Quint.Map.get ls i).released = false ∧
        (Quint.Map.get ls' i).created = true ∧ (Quint.Map.get ls' i).taskId = (Quint.Map.get ls i).taskId ∧
        (Quint.Map.get ls' i).released = true) ∨
      ((Quint.Map.get ls i).released = false ∧ (Quint.Map.get ls' i).released = false ∧
        (Quint.Map.get ls' i).created = (Quint.Map.get ls i).created ∧
        (Quint.Map.get ls' i).taskId = (Quint.Map.get ls i).taskId) ∨
      ((Quint.Map.get ls i).created = false ∧ ((Quint.Map.get ls' i).taskId ∈ T →
        (Quint.Map.get ts' (Quint.Map.get ls' i).taskId).status ≠ .TDone ∧
        (Quint.Map.get ts' (Quint.Map.get ls' i).taskId).status ≠ .TFailed)))
    (hts : ∀ u ∈ T, Quint.Map.get ts' u = Quint.Map.get ts u ∨
      (∃ k ∈ L, (Quint.Map.get ls k).created = true ∧ (Quint.Map.get ls k).released = false ∧
        (Quint.Map.get ls k).taskId = u ∧ (Quint.Map.get ls' k).released = true) ∨
      (((Quint.Map.get ts u).status ≠ .TDone ∧ (Quint.Map.get ts u).status ≠ .TFailed) ∧
        ((Quint.Map.get ts' u).status ≠ .TDone ∧ (Quint.Map.get ts' u).status ≠ .TFailed)))
    (hSP : ∀ x ∈ S, (Quint.Map.get ss' x).opened = (Quint.Map.get ss x).opened ∧
      (Quint.Map.get ss' x).leaseId = (Quint.Map.get ss x).leaseId ∧
      (Quint.Map.get ss' x).taskId = (Quint.Map.get ss x).taskId ∧
      ((Quint.Map.get ss x).status ≠ .SRunning → (Quint.Map.get ss' x).status = (Quint.Map.get ss x).status) ∧
      ((Quint.Map.get ss x).status = .SRunning → (Quint.Map.get ss' x).status = .SRunning ∨
        (Quint.Map.get ss' x).status = .SInterrupted ∨
        ((Quint.Map.get ss' x).status = .SAborted ∧
          (Quint.Map.get ls' (Quint.Map.get ss x).leaseId).released = true ∧
          (Quint.Map.get ls' (Quint.Map.get ss x).leaseId).releaseReason = .RCancelled)))
    (hE : ∀ e ∈ evs', e.isResult = true → e ∈ evs) (hE' : ∀ e ∈ evs, e ∈ evs') :
    Inv4 T L S ts' ls' ss' evs' := by
  refine inv4_frame h3 h4 (fun i hi hc => ?_) (fun i hi hc hr ht => ?_) (fun u hu hd => ?_) (fun u hu hd => ?_)
    hSP hE hE'
  · rcases hother i hi with he | ⟨_, r0, c1, t1, _⟩ | ⟨r0, _, c1, t1⟩ | ⟨c0, _⟩
    · rw [he]; exact ⟨hc, rfl, fun _ => rfl⟩
    · exact ⟨c1, t1, fun hr => by rw [r0] at hr; exact Bool.noConfusion hr⟩
    · exact ⟨c1 ▸ hc, t1, fun hr => by rw [r0] at hr; exact Bool.noConfusion hr⟩
    · rw [c0] at hc; exact Bool.noConfusion hc
  · rcases hother i hi with he | ⟨_, _, _, _, r1⟩ | ⟨r0, _, c1, t1⟩ | ⟨_, hn⟩
    · rw [he] at hc hr ⊢; exact Or.inr ⟨hc, hr, rfl⟩
    · rw [r1] at hr; exact Bool.noConfusion hr
    · exact Or.inr ⟨c1 ▸ hc, r0, t1⟩
    · exact Or.inl (hn ht)
  · rcases hts u hu with he | ⟨k, hk, ck, rk, tk, rk'⟩ | ⟨_, n1, n2⟩
    · rw [he] at hd; exact Or.inl hd
    · refine Or.inr fun i hi hc hr hti => ?_
      rcases hother i hi with he | ⟨_, _, _, _, r1⟩ | ⟨r0, _, c1, t1⟩ | ⟨_, hn⟩
      · rw [he] at hc hr hti
        have := h1.uniq i hi k hk hc hr ck rk (hti.trans tk.symm)
        subst this
        rw [he] at rk'; rw [rk'] at hr; exact Bool.noConfusion hr
      · rw [r1] at hr; exact Bool.noConfusion hr
      · rw [t1] at hti
        have := h1.uniq i hi k hk (c1 ▸ hc) r0 ck rk (hti.trans tk.symm)
        subst this
        rw [rk'] at hr; exact Bool.noConfusion hr
      · have hn' := hn (by rw [hti]; exact hu)
        rw [hti] at hn'
        rcases hd with hd | hd; exact absurd hd hn'.1; exact absurd hd hn'.2
    · rcases hd with hd | hd; exact absurd hd n1; exact absurd hd n2
  · rcases hts u hu with he | ⟨k, hk, ck, rk, tk, _⟩ | ⟨⟨n1, n2⟩, _⟩
    · exact he
    · have := h4.dead k hk ck rk (by rw [tk]; exact hu)
      rw [tk] at this
      rcases hd with hd | hd; exact absurd hd this.1; exact absurd hd this.2
    · rcases hd with hd | hd; exact absurd hd n1; exact absurd hd n2

/-- info: 'props.inv4_gen' depends on axioms: [propext, Classical.choice, Quot.sound] -/
#guard_msgs in
#print axioms inv4_gen

theorem inv4_open {T L S : Quint.Set Int} {ts ts' : Quint.Map Int Task} {ls : Quint.Map Int Lease}
    {ss : Quint.Map Int Session} {evs : Quint.Set Event} {x l t : Int} {v : Session}
    (h3 : Inv3 S ss evs) (h4 : Inv4 T L S ts ls ss evs)
    (hxo : ¬(Quint.Map.get ss x).opened = true) (hl : l ∈ L) (hlc : (Quint.Map.get ls l).created = true)
    (hlt : (Quint.Map.get ls l).taskId = t) (ht : t ∈ T)
    (hfree : ∀ y ∈ S, (Quint.Map.get ss y).opened = true → (Quint.Map.get ss y).leaseId ≠ l)
    (hv : v.opened = true ∧ v.leaseId = l ∧ v.taskId = t ∧ v.status = .SRunning)
    (htsP : ∀ u, ((Quint.Map.get ts u).status = .TDone ∨ (Quint.Map.get ts u).status = .TFailed) →
      Quint.Map.get ts' u = Quint.Map.get ts u)
    (htsD : ∀ u, ((Quint.Map.get ts' u).status = .TDone ∨ (Quint.Map.get ts' u).status = .TFailed) →
      ((Quint.Map.get ts u).status = .TDone ∨ (Quint.Map.get ts u).status = .TFailed)) :
    Inv4 T L S ts' ls (Quint.Map.put ss x v) evs := by
  obtain ⟨vo, vl, vt, vs⟩ := hv
  have hne : ∀ e ∈ evs, x ≠ e.sessionId := fun e he hxe => hxo (by rw [hxe]; exact h3.opened e he)
  constructor
  · intro y hy ho
    rw [Quint.Map.get_put] at ho ⊢
    split
    · rw [vl, vt]; exact ⟨hl, hlc, hlt, ht⟩
    · next hxy => rw [if_neg hxy] at ho; exact h4.ses y hy ho
  · intro y₁ hy₁ y₂ hy₂ ho₁ ho₂ hll
    by_cases h₁ : x = y₁ <;> by_cases h₂ : x = y₂
    · exact h₁.symm.trans h₂
    · subst h₁
      rw [Quint.Map.get_put_of_ne _ h₂] at ho₂
      rw [Quint.Map.get_put_self, Quint.Map.get_put_of_ne _ h₂, vl] at hll
      exact (hfree y₂ hy₂ ho₂ hll.symm).elim
    · subst h₂
      rw [Quint.Map.get_put_of_ne _ h₁] at ho₁
      rw [Quint.Map.get_put_self, Quint.Map.get_put_of_ne _ h₁, vl] at hll
      exact (hfree y₁ hy₁ ho₁ hll).elim
    · rw [Quint.Map.get_put_of_ne _ h₁] at ho₁ hll
      rw [Quint.Map.get_put_of_ne _ h₂] at ho₂ hll
      exact h4.sesU y₁ hy₁ y₂ hy₂ ho₁ ho₂ hll
  · intro i hi hc hr hti
    obtain ⟨d1, d2⟩ := h4.dead i hi hc hr hti
    refine ⟨fun hd => ?_, fun hf => ?_⟩
    · rcases htsD _ (Or.inl hd) with h | h; exact d1 h; exact d2 h
    · rcases htsD _ (Or.inr hf) with h | h; exact d1 h; exact d2 h
  · intro y hy ho hnr
    rw [Quint.Map.get_put] at ho ⊢
    split
    · exact Or.inl vs
    · next hxy => rw [if_neg hxy] at ho; exact h4.noRes y hy ho hnr
  · intro r hr hres
    rw [Quint.Map.get_put_of_ne _ (hne r hr)]
    obtain ⟨p, st, rel, rr, tk⟩ := h4.res r hr hres
    rw [htsP _ (by rw [tk]; split <;> simp)]
    exact ⟨p, st, rel, rr, tk⟩

/-- info: 'props.inv4_open' depends on axioms: [propext, Classical.choice, Quot.sound] -/
#guard_msgs in
#print axioms inv4_open

theorem inv4_ingest7 {T L S : Quint.Set Int} {ts ts' : Quint.Map Int Task} {ls ls' : Quint.Map Int Lease}
    {ss : Quint.Map Int Session} {evs R : Quint.Set Event} {x l : Int} {pay : Payload} {v : Session}
    (h1 : Inv1 L T ts ls) (h3 : Inv3 S ss evs) (h4 : Inv4 T L S ts ls ss evs)
    (hx : x ∈ S) (hop : (Quint.Map.get ss x).opened = true) (hrun : (Quint.Map.get ss x).status = .SRunning)
    (hlx : (Quint.Map.get ss x).leaseId = l) (hl : l ∈ L) (hlr : (Quint.Map.get ls l).released = false)
    (hpay : pay = .PCompleted ∨ pay = .PFailed ∨ pay = .PAborted)
    (hts_x : (Quint.Map.get ts' (Quint.Map.get ss x).taskId).status =
      if pay = .PCompleted then .TDone else .TFailed)
    (hts : ∀ u, u ≠ (Quint.Map.get ss x).taskId → Quint.Map.get ts' u = Quint.Map.get ts u)
    (hls_l : (Quint.Map.get ls' l).released = true ∧
      (Quint.Map.get ls' l).releaseReason = (if pay = .PCompleted then .RCompleted else .RFailed) ∧
      (Quint.Map.get ls' l).created = (Quint.Map.get ls l).created ∧
      (Quint.Map.get ls' l).taskId = (Quint.Map.get ls l).taskId)
    (hls : ∀ i, i ≠ l → Quint.Map.get ls' i = Quint.Map.get ls i)
    (hv : v.opened = true ∧ v.leaseId = (Quint.Map.get ss x).leaseId ∧ v.taskId = (Quint.Map.get ss x).taskId ∧
      v.status = «model::sessionStatusOf» pay)
    (hR : ∀ e ∈ R, e.sessionId = x ∧ (e.isResult = true → e.payload = pay))
    (hRx : ∃ e ∈ R, e.sessionId = x ∧ e.isResult = true) :
    Inv4 T L S ts' ls' (Quint.Map.put ss x v) (Quint.Set.union evs R) := by
  obtain ⟨vo, vl, vt, vs⟩ := hv
  obtain ⟨a, b, c, d⟩ := h4.ses x hx hop
  rw [hlx] at a b c
  -- every lease keeps its created flag and task
  have hct : ∀ i, (Quint.Map.get ls' i).created = (Quint.Map.get ls i).created ∧
      (Quint.Map.get ls' i).taskId = (Quint.Map.get ls i).taskId := by
    intro i
    by_cases hil : i = l
    · subst hil; exact ⟨hls_l.2.2.1, hls_l.2.2.2⟩
    · rw [hls i hil]; exact ⟨rfl, rfl⟩
  -- the task of x is neither done nor failed before the step
  have htx := h4.dead l hl b hlr (by rw [c]; exact d)
  rw [c] at htx
  -- an opened session other than x has another lease
  have hother : ∀ y ∈ S, (Quint.Map.get ss y).opened = true → y ≠ x → (Quint.Map.get ss y).leaseId ≠ l :=
    fun y hy hoy hyx hyl => hyx (h4.sesU y hy x hx hoy hop (hyl.trans hlx.symm))
  constructor
  · intro y hy ho
    rw [Quint.Map.get_put] at ho ⊢
    split
    · next hxy =>
      subst hxy
      rw [vl, vt, hlx, (hct l).1, (hct l).2]
      exact ⟨hl, b, c, d⟩
    · next hxy =>
      rw [if_neg hxy] at ho
      obtain ⟨a', b', c', d'⟩ := h4.ses y hy ho
      rw [(hct _).1, (hct _).2]
      exact ⟨a', b', c', d'⟩
  · intro y₁ hy₁ y₂ hy₂ ho₁ ho₂ hll
    by_cases h₁ : x = y₁ <;> by_cases h₂ : x = y₂
    · exact h₁.symm.trans h₂
    · subst h₁
      rw [Quint.Map.get_put_of_ne _ h₂] at ho₂
      rw [Quint.Map.get_put_self, Quint.Map.get_put_of_ne _ h₂, vl] at hll
      exact h4.sesU _ hx y₂ hy₂ hop ho₂ hll
    · subst h₂
      rw [Quint.Map.get_put_of_ne _ h₁] at ho₁
      rw [Quint.Map.get_put_self, Quint.Map.get_put_of_ne _ h₁, vl] at hll
      exact h4.sesU y₁ hy₁ _ hx ho₁ hop hll
    · rw [Quint.Map.get_put_of_ne _ h₁] at ho₁ hll
      rw [Quint.Map.get_put_of_ne _ h₂] at ho₂ hll
      exact h4.sesU y₁ hy₁ y₂ hy₂ ho₁ ho₂ hll
  · intro i hi hc hr hti
    have hil : i ≠ l := fun he => by rw [he, hls_l.1] at hr; exact Bool.noConfusion hr
    rw [hls i hil] at hc hr hti ⊢
    have hu : (Quint.Map.get ls i).taskId ≠ (Quint.Map.get ss x).taskId := fun he =>
      hil (h1.uniq i hi l hl hc hr b hlr (he.trans c.symm))
    rw [hts _ hu]
    exact h4.dead i hi hc hr hti
  · intro y hy ho hnr
    rw [Quint.Map.get_put] at ho ⊢
    split
    · next hxy =>
      subst hxy
      obtain ⟨e, he, hs, hr⟩ := hRx
      rw [hnr e ((Quint.Set.mem_union e _ _).mpr (Or.inr he)) hs] at hr
      exact Bool.noConfusion hr
    · next hxy =>
      rw [if_neg hxy] at ho
      have hyl := hother y hy ho (Ne.symm hxy)
      rw [hls _ hyl]
      exact h4.noRes y hy ho fun e he hs => hnr e ((Quint.Set.mem_union e _ _).mpr (Or.inl he)) hs
  · intro r hr hres
    rcases (Quint.Set.mem_union r _ _).mp hr with hr | hr
    · obtain ⟨p, st, rel, rr, tk⟩ := h4.res r hr hres
      have hyx : x ≠ r.sessionId := fun he => by
        rw [← he] at st; rw [hrun] at st; exact sOf_ne_running st.symm
      have hoy := h3.opened r hr
      have hyl := hother _ (h3.ses r hr) hoy (Ne.symm hyx)
      have htne : (Quint.Map.get ss r.sessionId).taskId ≠ (Quint.Map.get ss x).taskId := fun he => by
        rw [he] at tk
        split at tk
        · exact htx.1 tk
        · exact htx.2 tk
      rw [Quint.Map.get_put_of_ne _ hyx, hls _ hyl, hts _ htne]
      exact ⟨p, st, rel, rr, tk⟩
    · obtain ⟨hs, hp⟩ := hR r hr
      have hp' := hp hres
      rw [hs, Quint.Map.get_put_self, vs, vl, vt, hlx, hp']
      exact ⟨hpay, rfl, hls_l.1, hls_l.2.1, hts_x⟩

/-- info: 'props.inv4_ingest7' depends on axioms: [propext, Classical.choice, Quot.sound] -/
#guard_msgs in
#print axioms inv4_ingest7

/-- C4's step part: a result item stored at this step finds its session running, its lease unreleased and its
task neither done nor failed. -/
def C4Step {TASKS WORKERS SESSION_IDS LEASE_IDS : Std.ExtTreeSet Int compare} {MAX_SEQ TTL MAX_TIME MAX_ATTEMPTS : Int}
    (th : Theory TASKS WORKERS SESSION_IDS LEASE_IDS MAX_SEQ TTL MAX_TIME MAX_ATTEMPTS)
    (s : State (FieldAbstractType TASKS WORKERS SESSION_IDS LEASE_IDS MAX_SEQ TTL MAX_TIME MAX_ATTEMPTS)) : Prop :=
  ∀ x ∈ SESSION_IDS, (Quint.Map.get s.sessions x).opened = true →
    (resultRowsOf s.events x ≠ Quint.Set.ofList [] ∧ resultRowsOf s.prevEvents x = Quint.Set.ofList [] →
      (¬(Quint.Map.get s.prevSessions x).status ∈ TERMINAL_SESSION ∧
          ¬(leaseAtT th s.prevLeases (Quint.Map.get s.sessions x).leaseId).released = true) ∧
        ¬(taskAtT th s.prevTasks (Quint.Map.get s.sessions x).taskId).status ∈
          Quint.Set.ofList [TaskStatus.TDone, TaskStatus.TFailed])

theorem c4_now {TASKS WORKERS SESSION_IDS LEASE_IDS : Std.ExtTreeSet Int compare}
    {MAX_SEQ TTL MAX_TIME MAX_ATTEMPTS : Int}
    (th : Theory TASKS WORKERS SESSION_IDS LEASE_IDS MAX_SEQ TTL MAX_TIME MAX_ATTEMPTS)
    {ts : Quint.Map Int Task} {ls : Quint.Map Int Lease} {ss : Quint.Map Int Session} {evs : Quint.Set Event}
    (h4 : Inv4 TASKS LEASE_IDS SESSION_IDS ts ls ss evs) :
    ∀ x ∈ SESSION_IDS, (Quint.Map.get ss x).opened = true →
      decide (resultRowsOf evs x ≠ Quint.Set.ofList []) = settledInT th ts ls ss x ∧
      ∀ r ∈ resultRowsOf evs x, statusMatches (Quint.Map.get ss x).status r.payload = true := by
  intro x hx ho
  obtain ⟨a, b, _, d⟩ := h4.ses x hx ho
  refine ⟨?_, fun r hr => ?_⟩
  · by_cases hR : ∃ e ∈ evs, e.sessionId = x ∧ e.isResult = true
    · obtain ⟨e, he, hs, hr⟩ := hR
      obtain ⟨p, st, rel, rr, tk⟩ := h4.res e he hr
      rw [hs] at st rel rr tk
      rw [decide_eq_true (rr_ne_iff.mpr ⟨e, he, hs, hr⟩)]
      exact (settled_true th a d p st b rel rr tk).symm
    · have hn : ¬ resultRowsOf evs x ≠ Quint.Set.ofList [] := fun h => hR (rr_ne_iff.mp h)
      rw [decide_eq_false hn]
      refine (settled_false th a ?_).symm
      have hnr : ∀ e ∈ evs, e.sessionId = x → e.isResult = false := fun e he hs => by
        cases hr : e.isResult
        · rfl
        · exact (hR ⟨e, he, hs, hr⟩).elim
      rcases h4.noRes x hx ho hnr with h | h | ⟨h, _, h'⟩
      · exact Or.inl h
      · exact Or.inr (Or.inl h)
      · exact Or.inr (Or.inr ⟨h, h'⟩)
  · simp only [resultRowsOf, Quint.Set.mem_filter, Bool.and_eq_true, decide_eq_true_eq] at hr
    obtain ⟨p, st, _⟩ := h4.res r hr.1 hr.2.2
    rw [hr.2.1] at st
    rw [st]
    exact statusMatches_of p

/-- info: 'props.c4_now' depends on axioms: [propext, Classical.choice, Quot.sound] -/
#guard_msgs in
#print axioms c4_now

theorem report_of_done {L : Quint.Set Int} {MAXA : Int} {ts : Quint.Map Int Task} {ls : Quint.Map Int Lease}
    {c t : Int} (h : (Quint.Map.get ts t).status = .TDone ∨ (Quint.Map.get ts t).status = .TFailed) :
    «model::reportTask» L MAXA ts ls c t = (Quint.Map.get ts t).status := by
  unfold «model::reportTask»
  rcases h with h | h <;> simp [h]

/-- info: 'props.report_of_done' depends on axioms: [propext, Classical.choice, Quot.sound] -/
#guard_msgs in
#print axioms report_of_done


/-- Recording the expiry of created, unreleased leases keeps `Inv4`. -/
theorem inv4_expire {T L S dead : Quint.Set Int} {ts : Quint.Map Int Task} {ls : Quint.Map Int Lease}
    {ss : Quint.Map Int Session} {evs : Quint.Set Event} {MAXA : Int}
    (h1 : Inv1 L T ts ls) (h3 : Inv3 S ss evs) (h4 : Inv4 T L S ts ls ss evs) (hd : DeadOk L ls dead) :
    Inv4 T L S («model::expireTasks» T MAXA ts ls dead) («model::expireLeases» L ls dead)
      («model::expireSessions» S ss dead) evs := by
  refine inv4_gen h1 h3 h4 (fun i hi => ?_) (fun u hu => ?_) (fun y hy => ?_) (fun e he _ => he) (fun e he => he)
  · by_cases hm : i ∈ dead
    · obtain ⟨_, hc, hr⟩ := hd i hm
      rw [expL_in hi hm]
      exact Or.inr (Or.inl ⟨hc, hr, hc, rfl, rfl⟩)
    · exact Or.inl (expL_out hi hm)
  · by_cases hk : ∃ k ∈ dead, (Quint.Map.get ls k).taskId = u
    · obtain ⟨k, hk, hku⟩ := hk
      obtain ⟨hkL, hkc, hkr⟩ := hd k hk
      exact Or.inr (Or.inl ⟨k, hkL, hkc, hkr, hku, by rw [expL_in hkL hk]⟩)
    · exact Or.inl (expT_out hu fun k hk' he => hk ⟨k, hk', he⟩)
  · obtain ⟨a, b, c, _, e, f⟩ := expS_frame (dead := dead) (ss := ss) y hy
    exact ⟨a, b, c, e, fun hr => (f hr).elim Or.inl (fun h => Or.inr (Or.inl h))⟩

/-- info: 'props.inv4_expire' depends on axioms: [propext, Classical.choice, Quot.sound] -/
#guard_msgs in
#print axioms inv4_expire

theorem c4_step {TASKS WORKERS SESSION_IDS LEASE_IDS : Std.ExtTreeSet Int compare}
    {MAX_SEQ TTL MAX_TIME MAX_ATTEMPTS : Int} (hL : ∀ i ∈ LEASE_IDS, i < «model::BIG»)
    {th : Theory TASKS WORKERS SESSION_IDS LEASE_IDS MAX_SEQ TTL MAX_TIME MAX_ATTEMPTS} {s s'}
    (h1 : Inv1 LEASE_IDS TASKS s.tasks s.leases) (h3 : Inv3 SESSION_IDS s.sessions s.events)
    (h4 : Inv4 TASKS LEASE_IDS SESSION_IDS s.tasks s.leases s.sessions s.events) (hs : Step th s s') :
    Inv4 TASKS LEASE_IDS SESSION_IDS s'.tasks s'.leases s'.sessions s'.events ∧ C4Step th s' := by
  cases hs with
  | claim_refuse_commitR => exact ⟨h4, fun _ _ _ hc => (noNewResult (fun e he _ => he) hc).elim⟩
  | claim_recordR_commitR =>
    exact ⟨inv4_expire h1 h3 h4 deadOk_deadOf, fun _ _ _ hc => (noNewResult (fun e he _ => he) hc).elim⟩
  | claim_commitR seqs results t ht w hw l hl x hx hseqs hres pay hpay c hc h1' h2 h3' =>
    obtain ⟨hidL, hidc⟩ := claim_id_free hL h3'
    unfold C4Step
    dsimp only
    have htnd : (Quint.Map.get s.tasks t).status ≠ .TDone ∧ (Quint.Map.get s.tasks t).status ≠ .TFailed := by
      by_cases hq : (Quint.Map.get s.tasks t).status = .TQueued
      · rw [hq]; exact ⟨by simp, by simp⟩
      · have hb := (h2 hq).1.1.1
        simp only [Bool.or_eq_true, decide_eq_true_eq] at hb
        rcases hb with hb | hb <;> rw [hb] <;> exact ⟨by simp, by simp⟩
    refine ⟨inv4_gen h1 h3 h4 (fun i hi => ?_) (fun u hu => ?_) (fun y hy => ?_) (fun e he _ => he)
      (fun e he => he), fun _ _ _ hc => (noNewResult (fun e he _ => he) hc).elim⟩
    · by_cases hii : i = «model::minOf» (Quint.Set.filter LEASE_IDS fun i => !(Quint.Map.get s.leases i).created)
          «model::BIG»
      · refine Or.inr (Or.inr (Or.inr ⟨by rw [hii]; exact hidc, fun _ => ?_⟩))
        rw [hii]
        simp [Quint.Map.get_mapBy _ hidL]
      · simp only [Quint.Map.get_mapBy _ hi]
        rw [if_neg hii]
        split
        · next hC =>
          have ha := act_mem hL hC.1.1.1.2
          rw [← hC.2] at ha
          exact Or.inr (Or.inl ⟨ha.2.1, ha.2.2.1, ha.2.1, rfl, rfl⟩)
        · exact Or.inl rfl
    · by_cases hut : u = t
      · subst hut
        refine Or.inr (Or.inr ⟨htnd, ?_⟩)
        simp
      · exact Or.inl (Quint.Map.get_put_of_ne _ (Ne.symm hut))
    · simp only [Quint.Map.get_mapBy _ hy]
      split
      · next hC => exact ⟨rfl, rfl, rfl, fun h => absurd hC.2 h, fun _ => Or.inr (Or.inl rfl)⟩
      · exact ⟨rfl, rfl, rfl, fun _ => rfl, fun h => Or.inl h⟩
  | renew_commitR seqs results t ht w hw l hl x hx hseqs hres pay hpay c hc hh =>
    unfold C4Step
    dsimp only
    refine ⟨inv4_gen h1 h3 h4 (fun i hi => ?_) (fun u hu => Or.inl rfl)
      (fun y hy => ⟨rfl, rfl, rfl, fun _ => rfl, fun h => Or.inl h⟩) (fun e he _ => he) (fun e he => he),
      fun _ _ _ hc => (noNewResult (fun e he _ => he) hc).elim⟩
    rw [Quint.Map.get_setBy]
    split
    · next he =>
      subst he
      simp only [«model::holder», Bool.and_eq_true, Bool.not_eq_true'] at hh
      exact Or.inr (Or.inr (Or.inl ⟨hh.1.2, hh.1.2, rfl, rfl⟩))
    · exact Or.inl rfl
  | renew_recordR_commitR =>
    exact ⟨inv4_expire h1 h3 h4 (deadOk_single ‹_›), fun _ _ _ hc => (noNewResult (fun e he _ => he) hc).elim⟩
  | renew_refuse_commitR => exact ⟨h4, fun _ _ _ hc => (noNewResult (fun e he _ => he) hc).elim⟩
  | openSession_refuse_commitR_6 => exact ⟨h4, fun _ _ _ hc => (noNewResult (fun e he _ => he) hc).elim⟩
  | openSession_refuse_commitR_7 => exact ⟨h4, fun _ _ _ hc => (noNewResult (fun e he _ => he) hc).elim⟩
  | openSession_refuse_commitR_8 => exact ⟨h4, fun _ _ _ hc => (noNewResult (fun e he _ => he) hc).elim⟩
  | openSession_commitR seqs results t ht w hw l hl x hx hseqs hres pay hpay c hc g1 g2 g3 g4 =>
    unfold C4Step
    dsimp only
    simp only [«model::holder», Bool.and_eq_true, Bool.not_eq_true', decide_eq_true_eq] at g2
    refine ⟨inv4_open h3 h4 g3 hl g2.1.1.1.1.2 g2.1.1.1.2 ht (fun y hy ho hyl => g4 ?_) ⟨rfl, rfl, rfl, rfl⟩
      (fun u hu => ?_) (fun u hu => ?_), fun _ _ _ hc => (noNewResult (fun e he _ => he) hc).elim⟩
    · simp only [Quint.Set.exists_eq_true, Bool.and_eq_true, decide_eq_true_eq]
      exact ⟨y, hy, ho, hyl⟩
    · rw [Quint.Map.get_setBy]
      split
      · next he =>
        subst he
        split
        · next hh => rcases hu with hu | hu <;> rw [hu] at hh <;> simp at hh
        · rfl
      · rfl
    · rw [Quint.Map.get_setBy] at hu
      split at hu
      · next he => subst he; exact task_done_ne ⟨by simp, by simp⟩ hu
      · exact hu
  | openSession_recordR_commitR =>
    exact ⟨inv4_expire h1 h3 h4 (deadOk_single ‹_›), fun _ _ _ hc => (noNewResult (fun e he _ => he) hc).elim⟩
  | openSession_refuse_commitR_11 => exact ⟨h4, fun _ _ _ hc => (noNewResult (fun e he _ => he) hc).elim⟩
  | ingest_refuse_commitR_12 => exact ⟨h4, fun _ _ _ hc => (noNewResult (fun e he _ => he) hc).elim⟩
  | ingest_refuse_commitR_13 => exact ⟨h4, fun _ _ _ hc => (noNewResult (fun e he _ => he) hc).elim⟩
  | ingest_refuse_commitR_14 => exact ⟨h4, fun _ _ _ hc => (noNewResult (fun e he _ => he) hc).elim⟩
  | ingest_refuse_commitR_15 => exact ⟨h4, fun _ _ _ hc => (noNewResult (fun e he _ => he) hc).elim⟩
  | ingest_refuse_commitR_16 => exact ⟨h4, fun _ _ _ hc => (noNewResult (fun e he _ => he) hc).elim⟩
  | ingest_commitR_17 seqs results t ht w hw l hl x hx hseqs hres pay hpay c hc hop hwk hlk k hk hkgt hhold hrun
      hbad hgt hmem =>
    unfold C4Step
    dsimp only
    simp only [«model::holder», Bool.and_eq_true, Bool.not_eq_true', decide_eq_true_eq] at hhold
    have hlr := hhold.1.2
    have hpay' : pay = .PCompleted ∨ pay = .PFailed ∨ pay = .PAborted := by
      have := hbad ⟨hgt, hmem⟩
      simp only [«model::PAYLOADS», Quint.Set.mem_ofList, List.mem_cons, List.not_mem_nil] at hpay
      rcases hpay with h | h | h | h | h
      · exact Or.inl h
      · exact Or.inr (Or.inl h)
      · exact Or.inr (Or.inr h)
      · exact (this h).elim
      · exact h.elim
    have hR : ∀ e ∈ ((seqs.filter fun k => decide (k > (Quint.Map.get s.sessions x).lastEventSeq) &&
          decide (k ≤ «model::lastTaken» MAX_SEQ (Quint.Map.get s.sessions x).lastEventSeq seqs results)).map
          fun k => Event.mk (Quint.Set.mem k results)
            (if Quint.Set.mem k results = true then pay else Payload.PNone) k x),
        e.sessionId = x ∧ (e.isResult = true → e.payload = pay) := by
      intro e he
      simp only [Quint.Set.mem_map] at he
      obtain ⟨j, _, rfl⟩ := he
      exact ⟨rfl, fun hj => by simp only at hj ⊢; rw [hj]; rfl⟩
    have hRx : ∃ e ∈ ((seqs.filter fun k => decide (k > (Quint.Map.get s.sessions x).lastEventSeq) &&
          decide (k ≤ «model::lastTaken» MAX_SEQ (Quint.Map.get s.sessions x).lastEventSeq seqs results)).map
          fun k => Event.mk (Quint.Set.mem k results)
            (if Quint.Set.mem k results = true then pay else Payload.PNone) k x),
        e.sessionId = x ∧ e.isResult = true := by
      have hlast : «model::lastTaken» MAX_SEQ (Quint.Map.get s.sessions x).lastEventSeq seqs results ∈ seqs := by
        simp only [Quint.Set.mem_powerset] at hres
        exact hres _ (by simpa using hmem)
      exact ⟨_, (Quint.Set.mem_map _ _ _).mpr ⟨_, (Quint.Set.mem_filter _ _ _).mpr ⟨hlast, by
        simp only [Bool.and_eq_true, decide_eq_true_eq]; exact ⟨hgt, Int.le_refl _⟩⟩, rfl⟩, rfl, hmem⟩
    obtain ⟨hxl, hxc, hxt, hxT⟩ := h4.ses x hx hop
    rw [hlk] at hxl hxc hxt
    have hdx := h4.dead l hl hxc hlr (by rw [hxt]; exact hxT)
    rw [hxt] at hdx
    refine ⟨inv4_ingest7 h1 h3 h4 hx hop hrun hlk hl hlr hpay' (by rw [Quint.Map.get_setBy_self])
      (fun u hu => Quint.Map.get_setBy_of_ne _ (Ne.symm hu)) (by rw [Quint.Map.get_setBy_self]; exact ⟨rfl, rfl, rfl, rfl⟩)
      (fun i hi => Quint.Map.get_setBy_of_ne _ (Ne.symm hi)) ⟨hop, rfl, rfl, rfl⟩ hR hRx, ?_⟩
    intro y hy _ hc
    by_cases hyx : y = x
    · subst hyx
      rw [Quint.Map.get_put_self]
      dsimp only
      rw [hlk, leaseAtT_of hl, taskAtT_of hxT, hrun]
      refine ⟨⟨by simp [TERMINAL_SESSION], by rw [hlr]; simp⟩, ?_⟩
      simp only [Quint.Set.mem_ofList, List.mem_cons, List.not_mem_nil, or_false]
      rintro (h | h); exact hdx.1 h; exact hdx.2 h
    · exfalso
      obtain ⟨e, he, hs, hr⟩ := rr_ne_iff.mp hc.1
      rcases (Quint.Set.mem_union e _ _).mp he with he | he
      · exact rr_ne_iff.mpr ⟨e, he, hs, hr⟩ hc.2
      · exact hyx (hs.symm.trans (hR e he).1)
  | ingest_commitR_18 seqs results t ht w hw l hl x hx hseqs hres pay hpay c hc hop hwk hlk k hk hkgt hhold hrun
      hbad hnt =>
    unfold C4Step
    dsimp only
    have hnr : ∀ e ∈ ((seqs.filter fun k => decide (k > (Quint.Map.get s.sessions x).lastEventSeq) &&
          decide (k ≤ «model::lastTaken» MAX_SEQ (Quint.Map.get s.sessions x).lastEventSeq seqs results)).map
          fun k => Event.mk (Quint.Set.mem k results)
            (if Quint.Set.mem k results = true then pay else Payload.PNone) k x), e.isResult = false := by
      intro e he
      simp only [Quint.Set.mem_map, Quint.Set.mem_filter, Bool.and_eq_true, decide_eq_true_eq] at he
      obtain ⟨j, ⟨hj, hlt, hle⟩, rfl⟩ := he
      cases hjr : Quint.Set.mem j results
      · rfl
      · exfalso
        have hjr' : j ∈ results := by simpa using hjr
        have hb := seqs_bound hseqs j hj
        have hgt' : «model::lastTaken» MAX_SEQ (Quint.Map.get s.sessions x).lastEventSeq seqs results >
            (Quint.Map.get s.sessions x).lastEventSeq := by omega
        by_cases hjl : j = «model::lastTaken» MAX_SEQ (Quint.Map.get s.sessions x).lastEventSeq seqs results
        · rw [hjl] at hjr; exact hnt hgt' hjr
        · exact lastTaken_noResult hgt' j hb.1 hb.2 hlt (by omega) hjr'
    have hE : ∀ e ∈ Quint.Set.union s.events ((seqs.filter fun k => decide (k > (Quint.Map.get s.sessions x).lastEventSeq) &&
          decide (k ≤ «model::lastTaken» MAX_SEQ (Quint.Map.get s.sessions x).lastEventSeq seqs results)).map
          fun k => Event.mk (Quint.Set.mem k results)
            (if Quint.Set.mem k results = true then pay else Payload.PNone) k x), e.isResult = true → e ∈ s.events := by
      intro e he hr
      rcases (Quint.Set.mem_union e _ _).mp he with he | he
      · exact he
      · rw [hnr e he] at hr; exact Bool.noConfusion hr
    refine ⟨inv4_gen h1 h3 h4 (fun i _ => Or.inl rfl) (fun u _ => Or.inl rfl) (fun y hy => ?_) hE
      (fun e he => (Quint.Set.mem_union e _ _).mpr (Or.inl he)), fun _ _ _ hc => (noNewResult hE hc).elim⟩
    rw [Quint.Map.get_put]
    split
    · next he => subst he; exact ⟨rfl, rfl, rfl, fun _ => rfl, fun h => Or.inl h⟩
    · exact ⟨rfl, rfl, rfl, fun _ => rfl, fun h => Or.inl h⟩
  | ingest_recordR_commitR =>
    exact ⟨inv4_expire h1 h3 h4 (deadOk_single ‹_›), fun _ _ _ hc => (noNewResult (fun e he _ => he) hc).elim⟩
  | ingest_refuse_commitR_20 => exact ⟨h4, fun _ _ _ hc => (noNewResult (fun e he _ => he) hc).elim⟩
  | cancel_refuse_commitR => exact ⟨h4, fun _ _ _ hc => (noNewResult (fun e he _ => he) hc).elim⟩
  | cancel_recordR_commitR =>
    exact ⟨inv4_expire h1 h3 h4 deadOk_deadOf, fun _ _ _ hc => (noNewResult (fun e he _ => he) hc).elim⟩
  | cancel_commitR seqs results t ht w hw l hl x hx hseqs hres pay hpay c hc g1 g2 g3 =>
    unfold C4Step
    dsimp only
    refine ⟨inv4_gen h1 h3 h4 (fun i hi => ?_) (fun u hu => ?_) (fun y hy => ?_) (fun e he _ => he)
      (fun e he => he), fun _ _ _ hc => (noNewResult (fun e he _ => he) hc).elim⟩
    · simp only [Quint.Map.get_mapBy _ hi]
      split
      · next hC =>
        simp only [«model::activeLeases», Quint.Set.mem_eq_true, Quint.Set.mem_filter, Bool.and_eq_true,
          Bool.not_eq_true', decide_eq_true_eq] at hC
        exact Or.inr (Or.inl ⟨hC.2.1.1, hC.2.1.2, hC.2.1.1, rfl, rfl⟩)
      · exact Or.inl rfl
    · by_cases hut : u = t
      · subst hut
        refine Or.inr (Or.inr ⟨⟨fun hd => g2 ?_, fun hf => g3 ?_⟩, by simp⟩)
        · rw [report_of_done (Or.inl hd), hd]
        · rw [report_of_done (Or.inr hf), hf]
      · exact Or.inl (Quint.Map.get_put_of_ne _ (Ne.symm hut))
    · simp only [Quint.Map.get_mapBy _ hy]
      split
      · next hC =>
        have hmem := hC.1.2
        have hm' := hmem
        simp only [«model::activeLeases», Quint.Set.mem_eq_true, Quint.Set.mem_filter, Bool.and_eq_true,
          Bool.not_eq_true', decide_eq_true_eq] at hm'
        refine ⟨rfl, rfl, rfl, fun h => absurd hC.2 h, fun _ => Or.inr (Or.inr ⟨rfl, ?_, ?_⟩)⟩ <;>
          rw [Quint.Map.get_mapBy _ hm'.1] <;> simp [show (Quint.Map.get s.sessions y).leaseId ∈
            «model::activeLeases» LEASE_IDS s.leases t by simpa using hmem]
      · exact ⟨rfl, rfl, rfl, fun _ => rfl, fun h => Or.inl h⟩
  | read_recordR_commitR =>
    exact ⟨inv4_expire h1 h3 h4 deadOk_deadOf, fun _ _ _ hc => (noNewResult (fun e he _ => he) hc).elim⟩
  | sweep_recordR_commitR =>
    exact ⟨inv4_expire h1 h3 h4 deadOk_deadAt, fun _ _ _ hc => (noNewResult (fun e he _ => he) hc).elim⟩
  | tick =>
    refine ⟨inv4_expire h1 h3 h4 (deadOk_tick fun i hi => ?_), fun _ _ _ hc => (noNewResult (fun e he _ => he) hc).elim⟩
    simp only [Bool.and_eq_true, Bool.not_eq_true'] at hi
    exact ⟨hi.1.1.1.1, hi.1.1.1.2⟩
  | idle_refuse_commitR => exact ⟨h4, fun _ _ _ hc => (noNewResult (fun e he _ => he) hc).elim⟩

/-- info: 'props.c4_step' depends on axioms: [propext, Classical.choice, Quot.sound] -/
#guard_msgs in
#print axioms c4_step

/-- `inv_C4` in every reachable state, for every value of the constants the approved assumes accept. -/
theorem inv_C4_of {TASKS WORKERS SESSION_IDS LEASE_IDS : Std.ExtTreeSet Int compare}
    {MAX_SEQ TTL MAX_TIME MAX_ATTEMPTS : Int}
    (th : Theory TASKS WORKERS SESSION_IDS LEASE_IDS MAX_SEQ TTL MAX_TIME MAX_ATTEMPTS)
    (st : State (FieldAbstractType TASKS WORKERS SESSION_IDS LEASE_IDS MAX_SEQ TTL MAX_TIME MAX_ATTEMPTS))
    (hr : (relationalTransitionSystem TASKS WORKERS SESSION_IDS LEASE_IDS MAX_SEQ TTL MAX_TIME MAX_ATTEMPTS).reachable
      th st) :
    C4At th st := by
  have hP := reachable_induction
    (P := fun th s => Inv1 LEASE_IDS TASKS s.tasks s.leases ∧ P3 SESSION_IDS s.sessions s.events s.prevEvents ∧
      Inv4 TASKS LEASE_IDS SESSION_IDS s.tasks s.leases s.sessions s.events ∧ C4Step th s)
    (fun _ _ _ hi => ⟨inv1_init hi, inv3_init hi, by
      cases hi
      refine ⟨⟨fun x hx ho => ?_, fun x hx _ _ ho => ?_, fun i hi hc => ?_, fun x hx ho => ?_, fun r hr => ?_⟩,
        fun _ _ _ hc => (noNewResult (fun e he _ => he) hc).elim⟩ <;>
        simp_all [Quint.Map.get_mapBy, «model::NO_SESSION», «model::NO_LEASE»]⟩)
    (fun _ _ _ has hP hst => ⟨inv1_step hP.1 hst, inv3_step hP.2.1 hst,
      c4_step (assm_ok has).1 hP.1 hP.2.1.1 hP.2.2.1 hst⟩) th st hr
  intro x hx ho
  exact ⟨c4_now th hP.2.2.1 x hx ho, hP.2.2.2 x hx ho⟩

/-- info: 'props.inv_C4_of' depends on axioms: [propext, Classical.choice, Quot.sound] -/
#guard_msgs in
#print axioms inv_C4_of

theorem inv_C4_holds : holds% inv_C4 := inv_C4_holds_of fun th st hr => inv_C4_of th st hr

/-! ## C7c: a lease_expired reply and an unrecorded expiry cannot both be true

A step property: every step whose reply is lease_expired recorded that lease's expiry in its own transaction. No
supporting invariant is needed; the holder guard's lease_expired refusal is the only lease_expired reply of the model
(`holderCheck_ne`: the other refusals of the guard never answer lease_expired). -/

/-- `inv_C7c` of the state `s`, with the helpers applied to the theory. -/
def C7cAt {TASKS WORKERS SESSION_IDS LEASE_IDS : Std.ExtTreeSet Int compare}
    {MAX_SEQ TTL MAX_TIME MAX_ATTEMPTS : Int}
    (th : Theory TASKS WORKERS SESSION_IDS LEASE_IDS MAX_SEQ TTL MAX_TIME MAX_ATTEMPTS)
    (s : State (FieldAbstractType TASKS WORKERS SESSION_IDS LEASE_IDS MAX_SEQ TTL MAX_TIME MAX_ATTEMPTS)) : Prop :=
  (s.lastReq.kind ∈ Quint.Set.ofList [ReqKind.KRenew, ReqKind.KOpen, ReqKind.KIngest] ∧ s.outcome = "lease_expired" →
      (leaseAtT th s.leases s.lastReq.lease).released = true ∧
        (leaseAtT th s.leases s.lastReq.lease).releaseReason = ReleaseReason.RExpired) ∧
    (s.lastReq.kind = ReqKind.KClaim ∧ s.outcome = "lease_expired" →
      ∀ i ∈ uOf th s.prevLeases s.lastReq.task,
        (Quint.Map.get s.leases i).released = true ∧ (Quint.Map.get s.leases i).releaseReason = ReleaseReason.RExpired)

/-- `C7cAt` is `inv_C7c`: a proof of `C7cAt` in every reachable state of every instance is `holds% inv_C7c`. -/
theorem inv_C7c_holds_of
    (h : ∀ {TASKS WORKERS SESSION_IDS LEASE_IDS : Std.ExtTreeSet Int compare} {MAX_SEQ TTL MAX_TIME MAX_ATTEMPTS : Int}
      (th : Theory TASKS WORKERS SESSION_IDS LEASE_IDS MAX_SEQ TTL MAX_TIME MAX_ATTEMPTS) st,
      (relationalTransitionSystem TASKS WORKERS SESSION_IDS LEASE_IDS MAX_SEQ TTL MAX_TIME MAX_ATTEMPTS).reachable
        th st → C7cAt th st) :
    holds% inv_C7c := by
  intro TASKS WORKERS SESSION_IDS LEASE_IDS MAX_SEQ TTL MAX_TIME MAX_ATTEMPTS th st hr
  exact h th st hr

/-- info: 'props.inv_C7c_holds_of' depends on axioms: [propext, Classical.choice, Quot.sound] -/
#guard_msgs in
#print axioms inv_C7c_holds_of

/-- The holder guard answers lease_expired only for a lease `expiredHolder` accepts. -/
theorem holderCheck_ne {T L : Quint.Set Int} {ts : Quint.Map Int Task} {ls : Quint.Map Int Lease} {c t w l : Int}
    (hn : ¬ «model::expiredHolder» T L ts ls c t w l = true) :
    «model::holderCheck» T L ls c t w l ≠ "lease_expired" := by
  intro h
  unfold «model::holderCheck» at h
  split at h
  · simp at h
  · split at h
    · simp at h
    · split at h
      · simp at h
      · split at h
        · apply hn
          simp only [«model::expiredHolder», Bool.and_eq_true, decide_eq_true_eq, Bool.not_eq_true']
          simp_all
        · simp at h

/-- info: 'props.holderCheck_ne' depends on axioms: [propext, Classical.choice, Quot.sound] -/
#guard_msgs in
#print axioms holderCheck_ne

/-- A step that records the expiry of the lease it names leaves that lease released expired. -/
theorem single_recorded {TASKS WORKERS SESSION_IDS LEASE_IDS : Std.ExtTreeSet Int compare}
    {MAX_SEQ TTL MAX_TIME MAX_ATTEMPTS : Int}
    {th : Theory TASKS WORKERS SESSION_IDS LEASE_IDS MAX_SEQ TTL MAX_TIME MAX_ATTEMPTS}
    {ls : Quint.Map Int Lease} {l : Int} (hl : l ∈ LEASE_IDS) :
    (leaseAtT th («model::expireLeases» LEASE_IDS ls (Quint.Set.ofList [l])) l).released = true ∧
      (leaseAtT th («model::expireLeases» LEASE_IDS ls (Quint.Set.ofList [l])) l).releaseReason =
        ReleaseReason.RExpired := by
  rw [leaseAtT_of hl, expL_in hl (by simp)]
  exact ⟨rfl, rfl⟩

/-- info: 'props.single_recorded' depends on axioms: [propext, Classical.choice, Quot.sound] -/
#guard_msgs in
#print axioms single_recorded

theorem c7c_step {TASKS WORKERS SESSION_IDS LEASE_IDS : Std.ExtTreeSet Int compare}
    {MAX_SEQ TTL MAX_TIME MAX_ATTEMPTS : Int}
    {th : Theory TASKS WORKERS SESSION_IDS LEASE_IDS MAX_SEQ TTL MAX_TIME MAX_ATTEMPTS} {s s'}
    (hs : Step th s s') : C7cAt th s' := by
  cases hs with
  | renew_recordR_commitR seqs results t ht w hw l hl x hx hseqs hres pay hpay c hc =>
    exact ⟨fun _ => single_recorded hl, fun h => by simp at h⟩
  | openSession_recordR_commitR seqs results t ht w hw l hl x hx hseqs hres pay hpay c hc =>
    exact ⟨fun _ => single_recorded hl, fun h => by simp at h⟩
  | ingest_recordR_commitR seqs results t ht w hw l hl x hx hseqs hres pay hpay c hc =>
    exact ⟨fun _ => single_recorded hl, fun h => by simp at h⟩
  | renew_refuse_commitR =>
    exact ⟨fun h => absurd h.2 (holderCheck_ne ‹_›), fun h => by simp at h⟩
  | openSession_refuse_commitR_11 =>
    exact ⟨fun h => absurd h.2 (holderCheck_ne ‹_›), fun h => by simp at h⟩
  | ingest_refuse_commitR_20 =>
    exact ⟨fun h => absurd h.2 (holderCheck_ne ‹_›), fun h => by simp at h⟩
  | ingest_commitR_18 =>
    refine ⟨fun h => ?_, fun h => by simp at h⟩
    have h2 := h.2
    split at h2 <;> simp at h2
  | sweep_recordR_commitR =>
    refine ⟨fun h => by simp at h, fun h => by simp at h⟩
  | tick =>
    refine ⟨fun h => by simp at h, fun h => by simp at h⟩
  | _ => exact ⟨fun h => by simp at h, fun h => by simp at h⟩

/-- info: 'props.c7c_step' depends on axioms: [propext, Classical.choice, Quot.sound] -/
#guard_msgs in
#print axioms c7c_step

/-- `inv_C7c` in every reachable state of every instance. -/
theorem inv_C7c_of {TASKS WORKERS SESSION_IDS LEASE_IDS : Std.ExtTreeSet Int compare}
    {MAX_SEQ TTL MAX_TIME MAX_ATTEMPTS : Int}
    (th : Theory TASKS WORKERS SESSION_IDS LEASE_IDS MAX_SEQ TTL MAX_TIME MAX_ATTEMPTS)
    (st : State (FieldAbstractType TASKS WORKERS SESSION_IDS LEASE_IDS MAX_SEQ TTL MAX_TIME MAX_ATTEMPTS))
    (hr : (relationalTransitionSystem TASKS WORKERS SESSION_IDS LEASE_IDS MAX_SEQ TTL MAX_TIME MAX_ATTEMPTS).reachable
      th st) :
    C7cAt th st :=
  reachable_induction (P := fun th s => C7cAt th s)
    (fun _ _ _ hi => by cases hi; exact ⟨fun h => by simp at h, fun h => by simp at h⟩)
    (fun _ _ _ _ _ hst => c7c_step hst) th st hr

/-- info: 'props.inv_C7c_of' depends on axioms: [propext, Classical.choice, Quot.sound] -/
#guard_msgs in
#print axioms inv_C7c_of

theorem inv_C7c_holds : holds% inv_C7c := inv_C7c_holds_of fun th st hr => inv_C7c_of th st hr

/-! ## C6: a task counts as leased or running exactly when it has one live lease

Needs the amended approved assume `LEASE_IDS.forall(i => i != NO_ID and i < BIG)`: a lease id equal to NO_ID hides a
task's unreleased lease from `reportTask` (S2-U17 TICKETS.md T1). -/

/-- A leased or running task has an unreleased lease (the converse of `InvB`). -/
structure InvA (L T : Quint.Set Int) (ts : Quint.Map Int Task) (ls : Quint.Map Int Lease) : Prop where
  held : ∀ u ∈ T, Busy (Quint.Map.get ts u) → ∃ i ∈ L, (Quint.Map.get ls i).created = true ∧
    (Quint.Map.get ls i).released = false ∧ (Quint.Map.get ls i).taskId = u

theorem invA_gen {L T : Quint.Set Int} {ts ts' : Quint.Map Int Task} {ls ls' : Quint.Map Int Lease}
    (h : InvA L T ts ls)
    (hu : ∀ u ∈ T, Busy (Quint.Map.get ts' u) →
      (∃ i ∈ L, (Quint.Map.get ls' i).created = true ∧ (Quint.Map.get ls' i).released = false ∧
        (Quint.Map.get ls' i).taskId = u) ∨
      (Busy (Quint.Map.get ts u) ∧ ∀ i ∈ L, (Quint.Map.get ls i).created = true → (Quint.Map.get ls i).released = false →
        (Quint.Map.get ls i).taskId = u → (Quint.Map.get ls' i).created = true ∧
          (Quint.Map.get ls' i).released = false ∧ (Quint.Map.get ls' i).taskId = u)) :
    InvA L T ts' ls' := by
  constructor
  intro u hu' hb
  rcases hu u hu' hb with h' | ⟨hb0, hk⟩
  · exact h'
  · obtain ⟨i, hi, c, r, t⟩ := h.held u hu' hb0
    exact ⟨i, hi, hk i hi c r t⟩

/-- info: 'props.invA_gen' depends on axioms: [propext, Classical.choice, Quot.sound] -/
#guard_msgs in
#print axioms invA_gen

theorem invA_expire {L T dead : Quint.Set Int} {ts : Quint.Map Int Task} {ls : Quint.Map Int Lease} {MAXA : Int}
    (h : InvA L T ts ls) :
    InvA L T («model::expireTasks» T MAXA ts ls dead) («model::expireLeases» L ls dead) := by
  refine invA_gen h fun u hu hb => Or.inr ?_
  by_cases hk : ∃ k ∈ dead, (Quint.Map.get ls k).taskId = u
  · obtain ⟨k, hk, hku⟩ := hk
    rw [expT_in hu hk hku] at hb
    exact absurd hb (by by_cases ha : (Quint.Map.get ts u).attempts ≥ MAXA <;> simp [Busy, ha])
  · have hn : ∀ k ∈ dead, (Quint.Map.get ls k).taskId ≠ u := fun k hk' he => hk ⟨k, hk', he⟩
    rw [expT_out hu hn] at hb
    refine ⟨hb, fun i hi c r t => ?_⟩
    have hid : i ∉ dead := fun hm => hn i hm t
    rw [expL_out hi hid]
    exact ⟨c, r, t⟩

/-- info: 'props.invA_expire' depends on axioms: [propext, Classical.choice, Quot.sound] -/
#guard_msgs in
#print axioms invA_expire

theorem invA_init {TASKS WORKERS SESSION_IDS LEASE_IDS : Std.ExtTreeSet Int compare}
    {MAX_SEQ TTL MAX_TIME MAX_ATTEMPTS : Int}
    {th : Theory TASKS WORKERS SESSION_IDS LEASE_IDS MAX_SEQ TTL MAX_TIME MAX_ATTEMPTS} {s}
    (h : Initial th s) : InvA LEASE_IDS TASKS s.tasks s.leases := by
  cases h
  constructor
  intro u hu hb
  simp [Quint.Map.get_mapBy _ hu, Busy] at hb

/-- info: 'props.invA_init' depends on axioms: [propext, Classical.choice, Quot.sound] -/
#guard_msgs in
#print axioms invA_init

theorem invA_step {TASKS WORKERS SESSION_IDS LEASE_IDS : Std.ExtTreeSet Int compare}
    {MAX_SEQ TTL MAX_TIME MAX_ATTEMPTS : Int} (hL : ∀ i ∈ LEASE_IDS, i < «model::BIG»)
    {th : Theory TASKS WORKERS SESSION_IDS LEASE_IDS MAX_SEQ TTL MAX_TIME MAX_ATTEMPTS} {s s'}
    (h : InvA LEASE_IDS TASKS s.tasks s.leases) (hs : Step th s s') :
    InvA LEASE_IDS TASKS s'.tasks s'.leases := by
  cases hs with
  | claim_refuse_commitR => exact h
  | claim_recordR_commitR => exact invA_expire h
  | claim_commitR seqs results t ht w hw l hl x hx hseqs hres pay hpay c hc g1 g2 g3 =>
    obtain ⟨hidL, hidc⟩ := claim_id_free hL g3
    refine invA_gen h fun u hu hb => ?_
    by_cases hut : u = t
    · subst hut
      refine Or.inl ⟨_, hidL, ?_⟩
      simp [Quint.Map.get_mapBy _ hidL]
    · rw [Quint.Map.get_put_of_ne _ (Ne.symm hut)] at hb
      refine Or.inr ⟨hb, fun i hi c1 r1 t1 => ?_⟩
      have hii : ¬ i = «model::minOf» (Quint.Set.filter LEASE_IDS fun i => !(Quint.Map.get s.leases i).created)
          «model::BIG» := fun he => by rw [he, hidc] at c1; exact Bool.noConfusion c1
      simp only [Quint.Map.get_mapBy _ hi]
      rw [if_neg hii]
      split
      · next hC =>
        have ha := act_mem hL hC.1.1.1.2
        rw [← hC.2] at ha
        exact absurd (t1.symm.trans ha.2.2.2) hut
      · exact ⟨c1, r1, t1⟩
  | renew_commitR =>
    refine invA_gen h fun u hu hb => Or.inr ⟨hb, fun i hi c1 r1 t1 => ?_⟩
    rw [Quint.Map.get_setBy]
    split
    · next he => subst he; exact ⟨c1, r1, t1⟩
    · exact ⟨c1, r1, t1⟩
  | renew_recordR_commitR => exact invA_expire h
  | renew_refuse_commitR => exact h
  | openSession_refuse_commitR_6 => exact h
  | openSession_refuse_commitR_7 => exact h
  | openSession_refuse_commitR_8 => exact h
  | openSession_commitR =>
    refine invA_gen h fun u hu hb => Or.inr ⟨?_, fun i hi c1 r1 t1 => ⟨c1, r1, t1⟩⟩
    rw [Quint.Map.get_setBy] at hb
    split at hb
    · next he =>
      subst he
      split at hb
      · next hk => exact Or.inl hk
      · exact hb
    · exact hb
  | openSession_recordR_commitR => exact invA_expire h
  | openSession_refuse_commitR_11 => exact h
  | ingest_refuse_commitR_12 => exact h
  | ingest_refuse_commitR_13 => exact h
  | ingest_refuse_commitR_14 => exact h
  | ingest_refuse_commitR_15 => exact h
  | ingest_refuse_commitR_16 => exact h
  | ingest_commitR_17 seqs results t ht w hw l hl x hx hseqs hres pay hpay c hc hop hwk hlk k hk hkgt hhold hrun
      hbad hgt hmem =>
    simp only [«model::holder», Bool.and_eq_true, Bool.not_eq_true', decide_eq_true_eq] at hhold
    obtain ⟨⟨⟨⟨⟨⟨_, _⟩, _⟩, hD⟩, _⟩, _⟩, _⟩ := hhold
    refine invA_gen h fun u hu hb => Or.inr ?_
    have hus : u ≠ (Quint.Map.get s.sessions x).taskId := by
      intro he
      subst he
      rw [Quint.Map.get_setBy_self] at hb
      revert hb
      split <;> simp [Busy]
    rw [Quint.Map.get_setBy_of_ne _ (Ne.symm hus)] at hb
    refine ⟨hb, fun i hi c1 r1 t1 => ?_⟩
    have hil : i ≠ l := fun he => by subst he; exact hus (t1.symm.trans hD)
    rw [Quint.Map.get_setBy_of_ne _ (Ne.symm hil)]
    exact ⟨c1, r1, t1⟩
  | ingest_commitR_18 => exact h
  | ingest_recordR_commitR => exact invA_expire h
  | ingest_refuse_commitR_20 => exact h
  | cancel_refuse_commitR => exact h
  | cancel_recordR_commitR => exact invA_expire h
  | cancel_commitR seqs results t ht w hw l hl x hx hseqs hres pay hpay c hc g1 g2 =>
    refine invA_gen h fun u hu hb => Or.inr ?_
    by_cases hut : u = t
    · subst hut
      simp [Busy] at hb
    · rw [Quint.Map.get_put_of_ne _ (Ne.symm hut)] at hb
      refine ⟨hb, fun i hi c1 r1 t1 => ?_⟩
      have hn : ¬ Quint.Set.mem i («model::activeLeases» LEASE_IDS s.leases t) = true := by
        simp [«model::activeLeases», hi, c1, r1, t1, hut]
      simp only [Quint.Map.get_mapBy _ hi, hn, Bool.false_eq_true, ↓reduceIte]
      exact ⟨c1, r1, t1⟩
  | read_recordR_commitR => exact invA_expire h
  | sweep_recordR_commitR => exact invA_expire h
  | tick => exact invA_expire h
  | idle_refuse_commitR => exact h

/-- info: 'props.invA_step' depends on axioms: [propext, Classical.choice, Quot.sound] -/
#guard_msgs in
#print axioms invA_step

theorem size_eq_one' {A : Quint.Set Int} {j : Int} (h : ∀ i, i ∈ A ↔ i = j) : Quint.Set.size A = 1 := by
  have : A = Quint.Set.ofList [j] := Std.ExtTreeSet.ext_mem fun i => by
    rw [h i, Quint.Set.mem_ofList, List.mem_singleton]
  rw [this, Quint.Set.size_ofList (by simp)]
  rfl

/-- info: 'props.size_eq_one'' depends on axioms: [propext, Classical.choice, Quot.sound] -/
#guard_msgs in
#print axioms size_eq_one'

theorem size_eq_zero' {A : Quint.Set Int} (h : ∀ i, i ∉ A) : Quint.Set.size A = 0 := by
  have : A = Quint.Set.ofList ([] : List Int) := Std.ExtTreeSet.ext_mem fun i => by
    simp only [Quint.Set.mem_ofList, List.not_mem_nil, iff_false]
    exact h i
  rw [this, Quint.Set.size_ofList (by simp)]
  rfl

/-- info: 'props.size_eq_zero'' depends on axioms: [propext, Classical.choice, Quot.sound] -/
#guard_msgs in
#print axioms size_eq_zero'

/-- The task's unreleased leases not past their expiresAt by `c` (props' `liveOf`). -/
def liveSet (L : Quint.Set Int) (ls : Quint.Map Int Lease) (c t : Int) : Quint.Set Int :=
  (Quint.Set.filter L fun i => (Quint.Map.get ls i).created && !(Quint.Map.get ls i).released &&
      decide ((Quint.Map.get ls i).taskId = t)).filter fun i => decide (c < (Quint.Map.get ls i).expiresAt)

/-- `inv_C6` of the state `s`. -/
def C6At {TASKS WORKERS SESSION_IDS LEASE_IDS : Std.ExtTreeSet Int compare} {MAX_SEQ TTL MAX_TIME MAX_ATTEMPTS : Int}
    (s : State (FieldAbstractType TASKS WORKERS SESSION_IDS LEASE_IDS MAX_SEQ TTL MAX_TIME MAX_ATTEMPTS)) : Prop :=
  ∀ t ∈ TASKS,
    Quint.Set.mem («model::reportTask» LEASE_IDS MAX_ATTEMPTS s.tasks s.leases s.now t)
        (Quint.Set.ofList [TaskStatus.TLeased, TaskStatus.TRunning]) =
      decide (Quint.Set.size (liveSet LEASE_IDS s.leases s.now t) = 1) ∧
    (¬Quint.Set.mem («model::reportTask» LEASE_IDS MAX_ATTEMPTS s.tasks s.leases s.now t)
        (Quint.Set.ofList [TaskStatus.TLeased, TaskStatus.TRunning]) = true →
      Quint.Set.size (liveSet LEASE_IDS s.leases s.now t) = 0)

theorem inv_C6_holds_of
    (h : ∀ {TASKS WORKERS SESSION_IDS LEASE_IDS : Std.ExtTreeSet Int compare} {MAX_SEQ TTL MAX_TIME MAX_ATTEMPTS : Int}
      (th : Theory TASKS WORKERS SESSION_IDS LEASE_IDS MAX_SEQ TTL MAX_TIME MAX_ATTEMPTS) st,
      (relationalTransitionSystem TASKS WORKERS SESSION_IDS LEASE_IDS MAX_SEQ TTL MAX_TIME MAX_ATTEMPTS).reachable
        th st → C6At st) :
    holds% inv_C6 := by
  intro TASKS WORKERS SESSION_IDS LEASE_IDS MAX_SEQ TTL MAX_TIME MAX_ATTEMPTS th st hr
  have hc := h th st hr
  cases th
  simp only [inv_C6, liveOf, unreleasedOf, isUnreleased]
  exact hc

/-- info: 'props.inv_C6_holds_of' depends on axioms: [propext, Classical.choice, Quot.sound] -/
#guard_msgs in
#print axioms inv_C6_holds_of

/-- C6 from the lease invariants, when no lease id is NO_ID and every lease id is below BIG. -/
theorem c6_of {L T : Quint.Set Int} {MAXA c : Int} {ts : Quint.Map Int Task} {ls : Quint.Map Int Lease}
    (hL : ∀ i ∈ L, i ≠ «model::NO_ID» ∧ i < «model::BIG»)
    (h1 : Inv1 L T ts ls) (hB : InvB L T ts ls) (hA : InvA L T ts ls) (t : Int) (ht : t ∈ T) :
    Quint.Set.mem («model::reportTask» L MAXA ts ls c t) (Quint.Set.ofList [TaskStatus.TLeased, TaskStatus.TRunning]) =
      decide (Quint.Set.size (liveSet L ls c t) = 1) ∧
    (¬Quint.Set.mem («model::reportTask» L MAXA ts ls c t)
        (Quint.Set.ofList [TaskStatus.TLeased, TaskStatus.TRunning]) = true →
      Quint.Set.size (liveSet L ls c t) = 0) := by
  by_cases hj : ∃ j ∈ L, (Quint.Map.get ls j).created = true ∧ (Quint.Map.get ls j).released = false ∧
      (Quint.Map.get ls j).taskId = t
  · obtain ⟨j, hjL, hjc, hjr, hjt⟩ := hj
    have hact : «model::activeLease» L ls t = j :=
      activeLease_eq hjL hjc hjr hjt (h1.big j hjL hjc)
        (fun k hk kc kr kt => h1.uniq k hk j hjL kc kr hjc hjr (kt.trans hjt.symm))
    have hbusy : Busy (Quint.Map.get ts t) := by
      have := hB.busy j hjL hjc hjr (hjt ▸ ht)
      rwa [hjt] at this
    have hmem : ∀ i, i ∈ liveSet L ls c t ↔ i = j ∧ c < (Quint.Map.get ls j).expiresAt := by
      intro i
      simp only [liveSet, Quint.Set.mem_filter, Bool.and_eq_true, Bool.not_eq_true', decide_eq_true_eq]
      constructor
      · intro hi
        have he := h1.uniq i hi.1.1 j hjL hi.1.2.1.1 hi.1.2.1.2 hjc hjr (hi.1.2.2.trans hjt.symm)
        subst he
        exact ⟨rfl, hi.2⟩
      · rintro ⟨rfl, hlt⟩
        exact ⟨⟨hjL, ⟨hjc, hjr⟩, hjt⟩, hlt⟩
    have hne := (hL j hjL).1
    by_cases hlt : c < (Quint.Map.get ls j).expiresAt
    · have hsz : Quint.Set.size (liveSet L ls c t) = 1 :=
        size_eq_one' fun i => by rw [hmem]; exact ⟨fun h => h.1, fun h => ⟨h, hlt⟩⟩
      have hr : «model::reportTask» L MAXA ts ls c t = (Quint.Map.get ts t).status := by
        unfold «model::reportTask»
        rw [hact]
        simp [show ¬ (Quint.Map.get ls j).expiresAt ≤ c by omega]
      rw [hr, hsz]
      rcases hbusy with hb | hb <;> simp [hb]
    · have hsz : Quint.Set.size (liveSet L ls c t) = 0 :=
        size_eq_zero' fun i hi => hlt ((hmem i).mp hi).2
      have hr : «model::reportTask» L MAXA ts ls c t =
          if (Quint.Map.get ts t).attempts ≥ MAXA then .TFailed else .TQueued := by
        unfold «model::reportTask»
        rw [hact]
        rcases hbusy with hb | hb <;> simp [hb, hne, show (Quint.Map.get ls j).expiresAt ≤ c by omega]
      refine ⟨?_, fun _ => hsz⟩
      rw [hr, hsz]
      split <;> simp
  · have hsz : Quint.Set.size (liveSet L ls c t) = 0 := size_eq_zero' fun i hi => by
      simp only [liveSet, Quint.Set.mem_filter, Bool.and_eq_true, Bool.not_eq_true', decide_eq_true_eq] at hi
      exact hj ⟨i, hi.1.1, hi.1.2.1.1, hi.1.2.1.2, hi.1.2.2⟩
    have hempty : «model::activeLeases» L ls t = Quint.Set.ofList [] := Std.ExtTreeSet.ext_mem fun k => by
      simp only [«model::activeLeases», Quint.Set.mem_filter, Bool.and_eq_true, Bool.not_eq_true',
        decide_eq_true_eq, Quint.Set.mem_ofList, List.not_mem_nil, iff_false]
      exact fun hk => hj ⟨k, hk.1, hk.2.1.1, hk.2.1.2, hk.2.2⟩
    have hact : «model::activeLease» L ls t = «model::NO_ID» := by
      unfold «model::activeLease»
      simp [hempty]
    have hr : «model::reportTask» L MAXA ts ls c t = (Quint.Map.get ts t).status := by
      unfold «model::reportTask»
      rw [hact]
      simp
    have hnb : ¬ Busy (Quint.Map.get ts t) := fun hb => hj (hA.held t ht hb)
    simp only [Busy, not_or] at hnb
    refine ⟨?_, fun _ => hsz⟩
    rw [hr, hsz]
    simp [hnb.1, hnb.2]

/-- info: 'props.c6_of' depends on axioms: [propext, Classical.choice, Quot.sound] -/
#guard_msgs in
#print axioms c6_of

/-- `inv_C6` in every reachable state of every instance the amended assume accepts. -/
theorem inv_C6_of {TASKS WORKERS SESSION_IDS LEASE_IDS : Std.ExtTreeSet Int compare}
    {MAX_SEQ TTL MAX_TIME MAX_ATTEMPTS : Int}
    (th : Theory TASKS WORKERS SESSION_IDS LEASE_IDS MAX_SEQ TTL MAX_TIME MAX_ATTEMPTS)
    (st : State (FieldAbstractType TASKS WORKERS SESSION_IDS LEASE_IDS MAX_SEQ TTL MAX_TIME MAX_ATTEMPTS))
    (hr : (relationalTransitionSystem TASKS WORKERS SESSION_IDS LEASE_IDS MAX_SEQ TTL MAX_TIME MAX_ATTEMPTS).reachable
      th st) :
    C6At st := by
  have hP := reachable_induction
    (P := fun _ s => (∀ i ∈ LEASE_IDS, i ≠ «model::NO_ID» ∧ i < «model::BIG») ∧
      Inv1 LEASE_IDS TASKS s.tasks s.leases ∧ InvB LEASE_IDS TASKS s.tasks s.leases ∧
      InvA LEASE_IDS TASKS s.tasks s.leases)
    (fun _ _ has hi => ⟨(assm_all has).1, inv1_init hi, invB_init hi, invA_init hi⟩)
    (fun _ _ _ has hP hst => ⟨(assm_all has).1, inv1_step hP.2.1 hst, invB_step hP.2.1 hP.2.2.1 hst,
      invA_step (assm_ok has).1 hP.2.2.2 hst⟩) th st hr
  exact fun t ht => c6_of hP.1 hP.2.1 hP.2.2.1 hP.2.2.2 t ht

/-- info: 'props.inv_C6_of' depends on axioms: [propext, Classical.choice, Quot.sound] -/
#guard_msgs in
#print axioms inv_C6_of

theorem inv_C6_holds : holds% inv_C6 := inv_C6_holds_of fun th st hr => inv_C6_of th st hr


end props
