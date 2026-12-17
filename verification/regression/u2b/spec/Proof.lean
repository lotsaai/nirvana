import Quint

/-! S7-U02: Veil step-route proof, for every size, of `C12_StoredPrefix` and `C13_DeleteOnlyStored` of the
pinned U2b design model (outbox -> control plane). The spec is loaded as pinned and is not changed: the
supporting invariants are the fields of the structures `InvA` and `InvB` below (`Inv` is their conjunction),
`inv_init` proves that every `Initial` state has them and `inv_step` that every `Step` keeps them, and
`C12_StoredPrefix` (`InvA.pre`) and `C13_DeleteOnlyStored` (`InvA.c13`) are projected out of them through
`reachable_induction`. Every theorem besides the two obligations is audited with `#guard_msgs in #print axioms`.
The proved object is the design model, not the code. -/

quint_module "props.qnt" (main := props) (declared := false) (invariants := [C12_StoredPrefix, C13_DeleteOnlyStored])

#gen_steps

/-! ## Facts about the spec's pure functions -/

@[simp] theorem isFinal_eq (ws : WSess) :
    «model::isFinal» ws = decide (ws.state = "closed" ∨ ws.state = "interrupted") := by
  simp [«model::isFinal», «model::FINAL»]

/-- info: 'props.isFinal_eq' depends on axioms: [propext, Classical.choice, Quot.sound] -/
#guard_msgs in
#print axioms isFinal_eq

@[simp] theorem ackSess_lastSeq (ws : WSess) (n : Int) : («model::ackSess» ws n).lastSeq = ws.lastSeq := by
  unfold «model::ackSess»; split <;> rfl

/-- info: 'props.ackSess_lastSeq' depends on axioms: [propext, Classical.choice, Quot.sound] -/
#guard_msgs in
#print axioms ackSess_lastSeq

@[simp] theorem ackSess_terminalSeq (ws : WSess) (n : Int) :
    («model::ackSess» ws n).terminalSeq = ws.terminalSeq := by
  unfold «model::ackSess»; split <;> rfl

/-- info: 'props.ackSess_terminalSeq' depends on axioms: [propext, Classical.choice, Quot.sound] -/
#guard_msgs in
#print axioms ackSess_terminalSeq

theorem ackSess_interrupted (ws : WSess) (n : Int) :
    («model::ackSess» ws n).state = "interrupted" ↔ ws.state = "interrupted" := by
  unfold «model::ackSess»
  split
  · rfl
  · dsimp only
    split <;> simp_all

/-- info: 'props.ackSess_interrupted' depends on axioms: [propext, Classical.choice, Quot.sound] -/
#guard_msgs in
#print axioms ackSess_interrupted

theorem mem_ackOutbox {e : Item} {ob : List Item} {ws : WSess} {n : Int} :
    e ∈ «model::ackOutbox» ob ws n ↔ e ∈ ob ∧ (n ≤ ws.ackedSeq ∨ n < e.seq) := by
  unfold «model::ackOutbox»
  split
  · simp_all
  · simp_all
    intro _ h
    omega

/-- info: 'props.mem_ackOutbox' depends on axioms: [propext, Quot.sound] -/
#guard_msgs in
#print axioms mem_ackOutbox

theorem mem_dropFold (x : Int) (ob : List Item) (init : Quint.Set Int) :
    x ∈ Quint.List.foldl ob init (fun acc i => Quint.Set.union acc (Quint.Set.ofList [i.seq])) ↔
      x ∈ init ∨ ∃ i ∈ ob, i.seq = x := by
  induction ob generalizing init with
  | nil => simp
  | cons a l ih => simp only [Quint.List.foldl_cons, ih]; grind

/-- info: 'props.mem_dropFold' depends on axioms: [propext, Classical.choice, Quot.sound] -/
#guard_msgs in
#print axioms mem_dropFold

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

theorem mem_of_mem_slice' {α : Type} {l : List α} {i j : Int} {x : α} (h : x ∈ Quint.List.slice l i j) :
    x ∈ l :=
  List.mem_of_mem_drop (List.mem_of_mem_take h)

/-- info: 'props.mem_of_mem_slice'' depends on axioms: [propext] -/
#guard_msgs in
#print axioms mem_of_mem_slice'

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

/-- The seqs of a session's enqueued items are 1, 2, ... in order. -/
def SeqOK (E : List Item) : Prop := ∀ (k : Nat) (hk : k < E.length), E[k].seq = (k : Int) + 1

theorem SeqOK.index {E : List Item} (h : SeqOK E) {e : Item} (he : e ∈ E) :
    ∃ (k : Nat) (hk : k < E.length), E[k] = e ∧ e.seq = (k : Int) + 1 := by
  obtain ⟨k, hk, rfl⟩ := List.getElem_of_mem he
  exact ⟨k, hk, rfl, h k hk⟩

/-- info: 'props.SeqOK.index' does not depend on any axioms -/
#guard_msgs in
#print axioms SeqOK.index

theorem SeqOK.mem_prefix {C E : List Item} (h : SeqOK E) (hp : C <+: E) {e : Item} (he : e ∈ E)
    (hle : e.seq ≤ (C.length : Int)) : e ∈ C := by
  obtain ⟨k, hk, rfl, hs⟩ := h.index he
  have hkC : k < C.length := by omega
  rw [← hp.getElem hkC]
  exact List.getElem_mem hkC

/-- info: 'props.SeqOK.mem_prefix' depends on axioms: [propext, Quot.sound] -/
#guard_msgs in
#print axioms SeqOK.mem_prefix

theorem foldl_inv {α β : Type} (P : β → Prop) (f : β → α → β) (l : List α) (init : β)
    (h0 : P init) (hf : ∀ acc x, x ∈ l → P acc → P (f acc x)) : P (l.foldl f init) := by
  induction l generalizing init with
  | nil => exact h0
  | cons a t ih =>
    exact ih (f init a) (hf init a List.mem_cons_self h0) (fun acc x hx => hf acc x (List.mem_cons_of_mem a hx))

/-- info: 'props.foldl_inv' does not depend on any axioms -/
#guard_msgs in
#print axioms foldl_inv

/-- The step of `takeContig`'s fold, as the spec writes it. -/
def tcStep (acc : Rec_out_stop_want) (e : Item) : Rec_out_stop_want :=
  if (acc.stop || decide (e.seq < acc.want)) = true then acc
  else if decide (e.seq > acc.want) = true then { out := acc.out, stop := true, want := acc.want }
  else { out := acc.out ++ [e], stop := decide (e.typ = "result"), want := acc.want + 1 }

theorem takeContig_eq (items : List Item) (cur : Int) :
    «model::takeContig» items cur = (items.foldl tcStep { out := [], stop := false, want := cur + 1 }).out := rfl

/-- info: 'props.takeContig_eq' does not depend on any axioms -/
#guard_msgs in
#print axioms takeContig_eq

theorem takeContig_spec {E : List Item} (hE : SeqOK E) {items : List Item} (hitems : ∀ e ∈ items, e ∈ E)
    {n : Nat} (hn : n ≤ E.length) :
    ∃ m, «model::takeContig» items (n : Int) = (E.drop n).take m ∧ n + m ≤ E.length := by
  rw [takeContig_eq]
  have key := foldl_inv
    (fun (acc : Rec_out_stop_want) => ∃ m, acc.out = (E.drop n).take m ∧ acc.want = (n : Int) + m + 1 ∧
      n + m ≤ E.length) tcStep items { out := [], stop := false, want := (n : Int) + 1 }
    ⟨0, by simp, by simp, by omega⟩ ?_
  · obtain ⟨m, h1, -, h3⟩ := key
    exact ⟨m, h1, h3⟩
  · intro acc e he ⟨m, hout, hwant, hle⟩
    unfold tcStep
    split
    · exact ⟨m, hout, hwant, hle⟩
    · split
      · exact ⟨m, hout, hwant, hle⟩
      · rename_i h1 h2
        simp only [Bool.or_eq_true, decide_eq_true_eq, not_or, Int.not_lt] at h1
        simp only [decide_eq_true_eq, gt_iff_lt, Int.not_lt] at h2
        obtain ⟨k, hk, hek, hs⟩ := hE.index (hitems e he)
        have hkk : k = n + m := by omega
        subst hkk
        refine ⟨m + 1, ?_, by simp [hwant]; omega, by omega⟩
        rw [hout, List.take_add_one, List.getElem?_drop, List.getElem?_eq_getElem hk, hek]
        rfl

/-- info: 'props.takeContig_spec' depends on axioms: [propext, Quot.sound] -/
#guard_msgs in
#print axioms takeContig_spec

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

/-! ## Ghost updates leave the fields the invariants read -/

@[simp] theorem confirmIf_enqueued (gh : Ghost) (s : Int) (c : Bool) :
    («model::confirmIf» gh s c).enqueued = gh.enqueued := by unfold «model::confirmIf»; split <;> rfl

/-- info: 'props.confirmIf_enqueued' depends on axioms: [propext, Classical.choice, Quot.sound] -/
#guard_msgs in
#print axioms confirmIf_enqueued
@[simp] theorem confirmIf_leaseLostEver (gh : Ghost) (s : Int) (c : Bool) :
    («model::confirmIf» gh s c).leaseLostEver = gh.leaseLostEver := by unfold «model::confirmIf»; split <;> rfl

/-- info: 'props.confirmIf_leaseLostEver' depends on axioms: [propext, Classical.choice, Quot.sound] -/
#guard_msgs in
#print axioms confirmIf_leaseLostEver
@[simp] theorem confirmIf_interruptAfterLoss (gh : Ghost) (s : Int) (c : Bool) :
    («model::confirmIf» gh s c).interruptAfterLoss = gh.interruptAfterLoss := by unfold «model::confirmIf»; split <;> rfl

/-- info: 'props.confirmIf_interruptAfterLoss' depends on axioms: [propext, Classical.choice, Quot.sound] -/
#guard_msgs in
#print axioms confirmIf_interruptAfterLoss
@[simp] theorem confirmIf_interruptDropped (gh : Ghost) (s : Int) (c : Bool) :
    («model::confirmIf» gh s c).interruptDropped = gh.interruptDropped := by unfold «model::confirmIf»; split <;> rfl

/-- info: 'props.confirmIf_interruptDropped' depends on axioms: [propext, Classical.choice, Quot.sound] -/
#guard_msgs in
#print axioms confirmIf_interruptDropped
@[simp] theorem recordLostAcks_enqueued (gh : Ghost) (r : List Reply) :
    («model::recordLostAcks» gh r).enqueued = gh.enqueued := rfl

/-- info: 'props.recordLostAcks_enqueued' depends on axioms: [propext, Classical.choice, Quot.sound] -/
#guard_msgs in
#print axioms recordLostAcks_enqueued
@[simp] theorem recordLostAcks_leaseLostEver (gh : Ghost) (r : List Reply) :
    («model::recordLostAcks» gh r).leaseLostEver = gh.leaseLostEver := rfl

/-- info: 'props.recordLostAcks_leaseLostEver' depends on axioms: [propext, Classical.choice, Quot.sound] -/
#guard_msgs in
#print axioms recordLostAcks_leaseLostEver
@[simp] theorem recordLostAcks_interruptAfterLoss (gh : Ghost) (r : List Reply) :
    («model::recordLostAcks» gh r).interruptAfterLoss = gh.interruptAfterLoss := rfl

/-- info: 'props.recordLostAcks_interruptAfterLoss' depends on axioms: [propext, Classical.choice, Quot.sound] -/
#guard_msgs in
#print axioms recordLostAcks_interruptAfterLoss
@[simp] theorem recordLostAcks_interruptDropped (gh : Ghost) (r : List Reply) :
    («model::recordLostAcks» gh r).interruptDropped = gh.interruptDropped := rfl

/-- info: 'props.recordLostAcks_interruptDropped' depends on axioms: [propext, Classical.choice, Quot.sound] -/
#guard_msgs in
#print axioms recordLostAcks_interruptDropped
@[simp] theorem recordLossInterrupt_enqueued (gh : Ghost) (s : Int) (ob : List Item) :
    («model::recordLossInterrupt» gh s ob).enqueued = gh.enqueued := rfl

/-- info: 'props.recordLossInterrupt_enqueued' depends on axioms: [propext, Classical.choice, Quot.sound] -/
#guard_msgs in
#print axioms recordLossInterrupt_enqueued
@[simp] theorem recordLossInterrupt_leaseLostEver (gh : Ghost) (s : Int) (ob : List Item) :
    («model::recordLossInterrupt» gh s ob).leaseLostEver = gh.leaseLostEver := rfl

/-- info: 'props.recordLossInterrupt_leaseLostEver' depends on axioms: [propext, Classical.choice, Quot.sound] -/
#guard_msgs in
#print axioms recordLossInterrupt_leaseLostEver
@[simp] theorem recordLossInterrupt_interruptAfterLoss (gh : Ghost) (s : Int) (ob : List Item) :
    («model::recordLossInterrupt» gh s ob).interruptAfterLoss =
      Quint.Map.put gh.interruptAfterLoss s (Quint.Map.get gh.leaseLostEver s) := rfl

/-- info: 'props.recordLossInterrupt_interruptAfterLoss' depends on axioms: [propext, Classical.choice, Quot.sound] -/
#guard_msgs in
#print axioms recordLossInterrupt_interruptAfterLoss
@[simp] theorem recordLossInterrupt_interruptDropped (gh : Ghost) (s : Int) (ob : List Item) :
    («model::recordLossInterrupt» gh s ob).interruptDropped =
      Quint.Map.put gh.interruptDropped s
        (Quint.List.foldl ob (Quint.Set.ofList []) fun acc i => Quint.Set.union acc (Quint.Set.ofList [i.seq])) := rfl

/-- info: 'props.recordLossInterrupt_interruptDropped' depends on axioms: [propext, Classical.choice, Quot.sound] -/
#guard_msgs in
#print axioms recordLossInterrupt_interruptDropped

theorem SeqOK.append {E : List Item} (h : SeqOK E) {it : Item} (hit : it.seq = (E.length : Int) + 1) :
    SeqOK (E ++ [it]) := by
  intro k hk
  simp only [List.length_append, List.length_singleton] at hk
  by_cases hk' : k < E.length
  · rw [List.getElem_append_left hk']; exact h k hk'
  · have : k = E.length := by omega
    subst this
    simp [hit]

/-- info: 'props.SeqOK.append' depends on axioms: [propext, Quot.sound] -/
#guard_msgs in
#print axioms SeqOK.append

theorem ingest_todo {C E : List Item} (hE : SeqOK E) (hp : C <+: E) {items : List Item}
    (hitems : ∀ e ∈ items, e ∈ E) :
    C ++ «model::takeContig» items (C.length : Int) <+: E ∧
    ∀ e ∈ «model::takeContig» items (C.length : Int),
      e.seq ≤ ((C ++ «model::takeContig» items (C.length : Int)).length : Int) := by
  obtain ⟨m, htc, hm⟩ := takeContig_spec hE hitems hp.length_le
  rw [htc]
  have hC : E.take C.length = C := (List.prefix_iff_eq_take.mp hp).symm
  have hlen := hp.length_le
  constructor
  · have : C ++ (E.drop C.length).take m = E.take (C.length + m) := by rw [List.take_add, hC]
    rw [this]
    exact List.take_prefix _ _
  · intro e he
    obtain ⟨j, hj, rfl⟩ := List.getElem_of_mem he
    simp only [List.length_take, List.length_drop] at hj
    rw [List.getElem_take, List.getElem_drop, hE (C.length + j) (by omega)]
    simp only [List.length_append, List.length_take, List.length_drop]
    omega

/-- info: 'props.ingest_todo' depends on axioms: [propext, Classical.choice, Quot.sound] -/
#guard_msgs in
#print axioms ingest_todo

theorem mem_snoc_cases {α : Type} {l : List α} {x r : α} (h : r ∈ l ++ [x]) : r ∈ l ∨ r = x := by
  simpa using h

/-- info: 'props.mem_snoc_cases' depends on axioms: [propext] -/
#guard_msgs in
#print axioms mem_snoc_cases

theorem mem_get_setBy_append {E : Quint.Map Int (List Item)} {x k : Int} {l : List Item} {e : Item}
    (h : e ∈ Quint.Map.get E k) : e ∈ Quint.Map.get (Quint.Map.setBy E x (fun ob => ob ++ l)) k := by
  rw [Quint.Map.get_setBy]
  split
  · rename_i hxk; subst hxk; exact List.mem_append_left _ h
  · exact h

/-- info: 'props.mem_get_setBy_append' depends on axioms: [propext, Classical.choice, Quot.sound] -/
#guard_msgs in
#print axioms mem_get_setBy_append

/-! ## The supporting invariants

`InvA` is about the worker's outbox and sessions, the control plane's stored events, cursors, leases and
statuses, and the ghosts; `InvB` about what is in flight and the connection's state. `C12_StoredPrefix` is
`InvA.pre` and `C13_DeleteOnlyStored` is `InvA.c13`. -/

/-- The session's lease was once lost, or its result is stored. -/
def Gone (lease : Quint.Map Int String) (lle : Quint.Map Int Bool) (s : Int) : Prop :=
  Quint.Map.get lle s = true ∨ Quint.Map.get lease s = "settled"

/-- What a hello_ok, or the connection that applies one, says: cursors no greater than the control plane's,
and a session missing from the live leases is gone. -/
def SyncOK (S : Quint.Set Int) (cu : Quint.Map Int Int) (lv : Quint.Set Int) (cur : Quint.Map Int Int)
    (lease : Quint.Map Int String) (lle : Quint.Map Int Bool) : Prop :=
  (∀ k, Quint.Map.get cu k ≤ Quint.Map.get cur k) ∧ ∀ s ∈ S, s ∉ lv → Gone lease lle s

/-- A reply to the worker is true of the control plane: an ack no greater than the cursor, a hello_ok as
`SyncOK`, a nack only for a gone session, a cancel only for a lost lease. -/
def ReplyOK (S : Quint.Set Int) (cur : Quint.Map Int Int) (lease : Quint.Map Int String)
    (lle : Quint.Map Int Bool) (r : Reply) : Prop :=
  (r.tag = "ack" → r.seq ≤ Quint.Map.get cur r.s) ∧
  (r.tag = "hello_ok" → SyncOK S r.cursors r.live cur lease lle) ∧
  (r.tag = "nack" → r.s ∈ S → Gone lease lle r.s) ∧
  (r.tag = "cancel" → r.s ∈ S → Quint.Map.get lle r.s = true)

structure InvB (S : Quint.Set Int) (phase : String) (cu : Quint.Map Int Int) (lv : Quint.Set Int)
    (toCp : List Frame) (toW : List Reply) (cur : Quint.Map Int Int) (lease : Quint.Map Int String)
    (E : Quint.Map Int (List Item)) (lle : Quint.Map Int Bool) : Prop where
  frames : ∀ f ∈ toCp, ∀ e ∈ f.items, e ∈ Quint.Map.get E f.s
  replies : ∀ r ∈ toW, ReplyOK S cur lease lle r
  sync : phase = "sync" → SyncOK S cu lv cur lease lle

structure InvA (S : Quint.Set Int) (w : WorkerDb) (cp : ControlDb) (E : Quint.Map Int (List Item))
    (lle ial : Quint.Map Int Bool) (idr : Quint.Map Int (Quint.Set Int)) : Prop where
  seq : ∀ s ∈ S, SeqOK (Quint.Map.get E s)
  last : ∀ s ∈ S, (Quint.Map.get w.sess s).lastSeq = ((Quint.Map.get E s).length : Int)
  result : ∀ s ∈ S, ∀ e ∈ Quint.Map.get E s, e.typ = "result" →
    (Quint.Map.get w.sess s).terminalSeq ≠ 0 ∧ e.seq = ((Quint.Map.get E s).length : Int)
  pre : ∀ s ∈ S, Quint.Map.get cp.events s <+: Quint.Map.get E s
  cursor : ∀ s ∈ S, Quint.Map.get cp.cursor s = ((Quint.Map.get cp.events s).length : Int)
  outbox : ∀ s ∈ S, ∀ e ∈ Quint.Map.get w.outbox s, e ∈ Quint.Map.get E s
  lost : ∀ s ∈ S, Quint.Map.get cp.lease s ≠ "live" → Quint.Map.get cp.lease s ≠ "settled" →
    Quint.Map.get lle s = true
  settled : ∀ s ∈ S, Quint.Map.get cp.lease s = "settled" →
    (Quint.Map.get cp.events s).length = (Quint.Map.get E s).length ∧ (Quint.Map.get w.sess s).terminalSeq ≠ 0
  status : ∀ s ∈ S, (Quint.Map.get cp.lease s = "live" ∨ Quint.Map.get cp.lease s = "expired") →
    Quint.Map.get cp.status s = "running"
  c13 : ∀ s ∈ S, ∀ e ∈ Quint.Map.get E s, e ∈ Quint.Map.get w.outbox s ∨ e ∈ Quint.Map.get cp.events s ∨
    ((Quint.Map.get w.sess s).state = "interrupted" ∧ Quint.Map.get ial s = true ∧ e.seq ∈ Quint.Map.get idr s)

def Grow (S : Quint.Set Int) (cur : Quint.Map Int Int) (lease : Quint.Map Int String) (lle : Quint.Map Int Bool)
    (cur' : Quint.Map Int Int) (lease' : Quint.Map Int String) (lle' : Quint.Map Int Bool) : Prop :=
  (∀ k, Quint.Map.get cur k ≤ Quint.Map.get cur' k) ∧
  (∀ s ∈ S, Quint.Map.get lle s = true → Quint.Map.get lle' s = true) ∧
  (∀ s ∈ S, Gone lease lle s → Gone lease' lle' s)

theorem Grow.refl {S cur lease lle} : Grow S cur lease lle cur lease lle :=
  ⟨fun _ => Int.le_refl _, fun _ _ h => h, fun _ _ h => h⟩

/-- info: 'props.Grow.refl' depends on axioms: [propext, Classical.choice, Quot.sound] -/
#guard_msgs in
#print axioms Grow.refl

theorem SyncOK.grow {S cu lv cur lease lle cur' lease' lle'} (h : SyncOK S cu lv cur lease lle)
    (g : Grow S cur lease lle cur' lease' lle') : SyncOK S cu lv cur' lease' lle' :=
  ⟨fun k => Int.le_trans (h.1 k) (g.1 k), fun s hs hl => g.2.2 s hs (h.2 s hs hl)⟩

/-- info: 'props.SyncOK.grow' depends on axioms: [propext, Classical.choice, Quot.sound] -/
#guard_msgs in
#print axioms SyncOK.grow

theorem ReplyOK.grow {S cur lease lle cur' lease' lle' r} (h : ReplyOK S cur lease lle r)
    (g : Grow S cur lease lle cur' lease' lle') : ReplyOK S cur' lease' lle' r :=
  ⟨fun t => Int.le_trans (h.1 t) (g.1 _), fun t => (h.2.1 t).grow g, fun t hs => g.2.2 _ hs (h.2.2.1 t hs),
    fun t hs => g.2.1 _ hs (h.2.2.2 t hs)⟩

/-- info: 'props.ReplyOK.grow' depends on axioms: [propext, Classical.choice, Quot.sound] -/
#guard_msgs in
#print axioms ReplyOK.grow

theorem ReplyOK.ack {S cur lease lle} {x n : Int} (h : n ≤ Quint.Map.get cur x) :
    ReplyOK S cur lease lle («model::ackReply» x n) :=
  ⟨fun _ => h, fun h => by simp [«model::ackReply»] at h, fun h => by simp [«model::ackReply»] at h,
    fun h => by simp [«model::ackReply»] at h⟩

/-- info: 'props.ReplyOK.ack' depends on axioms: [propext, Classical.choice, Quot.sound] -/
#guard_msgs in
#print axioms ReplyOK.ack

theorem ReplyOK.nack {S cur lease lle} {x : Int} {reason : String} (h : x ∈ S → Gone lease lle x) :
    ReplyOK S cur lease lle («model::nackReply» x reason) :=
  ⟨fun h => by simp [«model::nackReply»] at h, fun h => by simp [«model::nackReply»] at h, fun _ => h,
    fun h => by simp [«model::nackReply»] at h⟩

/-- info: 'props.ReplyOK.nack' depends on axioms: [propext, Classical.choice, Quot.sound] -/
#guard_msgs in
#print axioms ReplyOK.nack

theorem ReplyOK.cancel {S cur lease lle} {x : Int} (h : x ∈ S → Quint.Map.get lle x = true) :
    ReplyOK S cur lease lle («model::cancelReply» x) :=
  ⟨fun h => by simp [«model::cancelReply»] at h, fun h => by simp [«model::cancelReply»] at h,
    fun h => by simp [«model::cancelReply»] at h, fun _ => h⟩

/-- info: 'props.ReplyOK.cancel' depends on axioms: [propext, Classical.choice, Quot.sound] -/
#guard_msgs in
#print axioms ReplyOK.cancel

theorem InvB.mono {S ph cu lv cp w cur lease E lle ph' cu' lv' cp' w' cur' lease' E' lle'}
    (h : InvB S ph cu lv cp w cur lease E lle)
    (hcp : ∀ f ∈ cp', f ∈ cp ∨ ∀ e ∈ f.items, e ∈ Quint.Map.get E' f.s)
    (hw : ∀ r ∈ w', r ∈ w ∨ ReplyOK S cur' lease' lle' r)
    (hph : ph' = "sync" → SyncOK S cu' lv' cur' lease' lle')
    (hE : ∀ k, ∀ e ∈ Quint.Map.get E k, e ∈ Quint.Map.get E' k)
    (g : Grow S cur lease lle cur' lease' lle') : InvB S ph' cu' lv' cp' w' cur' lease' E' lle' :=
  { frames := fun f hf e he => by
      rcases hcp f hf with h' | h'
      · exact hE _ e (h.frames f h' e he)
      · exact h' e he
    replies := fun r hr => by
      rcases hw r hr with h' | h'
      · exact (h.replies r h').grow g
      · exact h'
    sync := hph }

/-- info: 'props.InvB.mono' depends on axioms: [propext, Classical.choice, Quot.sound] -/
#guard_msgs in
#print axioms InvB.mono

/-- The connection is down and nothing is in flight. -/
theorem InvB.nil {S ph cu lv cur lease E lle} (hph : ph ≠ "sync") : InvB S ph cu lv [] [] cur lease E lle :=
  { frames := by simp, replies := by simp, sync := fun h => absurd h hph }

/-- info: 'props.InvB.nil' depends on axioms: [propext, Classical.choice, Quot.sound] -/
#guard_msgs in
#print axioms InvB.nil

/-- A reply or frame is dropped from the front, nothing else changes. -/
theorem InvB.sub {S ph cu lv cp w cur lease E lle cp' w'} (h : InvB S ph cu lv cp w cur lease E lle)
    (hcp : ∀ f ∈ cp', f ∈ cp) (hw : ∀ r ∈ w', r ∈ w) : InvB S ph cu lv cp' w' cur lease E lle :=
  h.mono (fun f hf => Or.inl (hcp f hf)) (fun r hr => Or.inl (hw r hr)) (fun hp => (h.sync hp).grow Grow.refl)
    (fun _ _ he => he) Grow.refl

/-- info: 'props.InvB.sub' depends on axioms: [propext, Classical.choice, Quot.sound] -/
#guard_msgs in
#print axioms InvB.sub

theorem InvA.enqueue {S w cp E lle ial idr} (h : InvA S w cp E lle ial idr) {x : Int} (hx : x ∈ S)
    (hfin : ¬ «model::isFinal» (Quint.Map.get w.sess x) = true)
    (hterm : (Quint.Map.get w.sess x).terminalSeq = 0)
    (it : Item) (hseq : it.seq = (Quint.Map.get w.sess x).lastSeq + 1) (ws' : WSess)
    (hlast : ws'.lastSeq = (Quint.Map.get w.sess x).lastSeq + 1)
    (hres : it.typ = "result" → ws'.terminalSeq ≠ 0) :
    InvA S { outbox := Quint.Map.setBy w.outbox x (fun ob => ob ++ [it]), sess := Quint.Map.put w.sess x ws' } cp
      (Quint.Map.setBy E x (fun ob => ob ++ [it])) lle ial idr := by
  have hnot : Quint.Map.get cp.lease x ≠ "settled" := fun hs => (h.settled x hx hs).2 hterm
  have hlx := h.last x hx
  simp only [isFinal_eq, decide_eq_true_eq, not_or] at hfin
  constructor
  · intro s hs
    by_cases hxs : x = s
    · subst hxs; simp only [Quint.Map.get_setBy_self]; exact (h.seq x hs).append (by rw [hseq, hlx])
    · simp only [Quint.Map.get_setBy_of_ne _ hxs]; exact h.seq s hs
  · intro s hs
    by_cases hxs : x = s
    · subst hxs; simp only [Quint.Map.get_setBy_self, Quint.Map.get_put_self, List.length_append,
        List.length_singleton]; omega
    · simp only [Quint.Map.get_setBy_of_ne _ hxs, Quint.Map.get_put_of_ne _ hxs]; exact h.last s hs
  · intro s hs e he ht
    by_cases hxs : x = s
    · subst hxs
      simp only [Quint.Map.get_setBy_self, Quint.Map.get_put_self, List.length_append,
        List.length_singleton] at he ⊢
      rcases mem_snoc_cases he with he | rfl
      · exact absurd hterm (h.result x hs e he ht).1
      · exact ⟨hres ht, by omega⟩
    · simp only [Quint.Map.get_setBy_of_ne _ hxs, Quint.Map.get_put_of_ne _ hxs] at he ⊢
      exact h.result s hs e he ht
  · intro s hs
    by_cases hxs : x = s
    · subst hxs; simp only [Quint.Map.get_setBy_self]
      exact (h.pre x hs).trans (List.prefix_append _ _)
    · simp only [Quint.Map.get_setBy_of_ne _ hxs]; exact h.pre s hs
  · exact h.cursor
  · intro s hs e he
    by_cases hxs : x = s
    · subst hxs
      simp only [Quint.Map.get_setBy_self, List.mem_append, List.mem_singleton] at he ⊢
      rcases he with he | he
      · exact Or.inl (h.outbox x hs e he)
      · exact Or.inr he
    · simp only [Quint.Map.get_setBy_of_ne _ hxs] at he ⊢; exact h.outbox s hs e he
  · exact h.lost
  · intro s hs hls
    by_cases hxs : x = s
    · subst hxs; exact absurd hls hnot
    · simp only [Quint.Map.get_setBy_of_ne _ hxs, Quint.Map.get_put_of_ne _ hxs]; exact h.settled s hs hls
  · exact h.status
  · intro s hs e he
    by_cases hxs : x = s
    · subst hxs
      simp only [Quint.Map.get_setBy_self, Quint.Map.get_put_self, List.mem_append, List.mem_singleton] at he ⊢
      rcases he with he | rfl
      · rcases h.c13 x hs e he with h1 | h1 | h1
        · exact Or.inl (Or.inl h1)
        · exact Or.inr (Or.inl h1)
        · exact absurd h1.1 hfin.2
      · exact Or.inl (Or.inr rfl)
    · simp only [Quint.Map.get_setBy_of_ne _ hxs, Quint.Map.get_put_of_ne _ hxs] at he ⊢
      exact h.c13 s hs e he

/-- info: 'props.InvA.enqueue' depends on axioms: [propext, Classical.choice, Quot.sound] -/
#guard_msgs in
#print axioms InvA.enqueue

theorem InvA.ack {S w cp E lle ial idr} (h : InvA S w cp E lle ial idr) (x n : Int)
    (hn : x ∈ S → n ≤ Quint.Map.get cp.cursor x) :
    InvA S { outbox := Quint.Map.put w.outbox x
               («model::ackOutbox» (Quint.Map.get w.outbox x) (Quint.Map.get w.sess x) n),
             sess := Quint.Map.put w.sess x («model::ackSess» (Quint.Map.get w.sess x) n) } cp E lle ial idr := by
  constructor
  · exact h.seq
  · intro s hs
    by_cases hxs : x = s
    · subst hxs; simp only [Quint.Map.get_put_self, ackSess_lastSeq]; exact h.last x hs
    · simp only [Quint.Map.get_put_of_ne _ hxs]; exact h.last s hs
  · intro s hs e he ht
    by_cases hxs : x = s
    · subst hxs; simp only [Quint.Map.get_put_self, ackSess_terminalSeq]; exact h.result x hs e he ht
    · simp only [Quint.Map.get_put_of_ne _ hxs]; exact h.result s hs e he ht
  · exact h.pre
  · exact h.cursor
  · intro s hs e he
    by_cases hxs : x = s
    · subst hxs; simp only [Quint.Map.get_put_self, mem_ackOutbox] at he
      exact h.outbox x hs e he.1
    · simp only [Quint.Map.get_put_of_ne _ hxs] at he; exact h.outbox s hs e he
  · exact h.lost
  · intro s hs hls
    by_cases hxs : x = s
    · subst hxs; simp only [Quint.Map.get_put_self, ackSess_terminalSeq]; exact h.settled x hs hls
    · simp only [Quint.Map.get_put_of_ne _ hxs]; exact h.settled s hs hls
  · exact h.status
  · intro s hs e he
    by_cases hxs : x = s
    · subst hxs
      simp only [Quint.Map.get_put_self, mem_ackOutbox, ackSess_interrupted]
      rcases h.c13 x hs e he with h1 | h1 | h1
      · by_cases hk : n ≤ (Quint.Map.get w.sess x).ackedSeq ∨ n < e.seq
        · exact Or.inl ⟨h1, hk⟩
        · refine Or.inr (Or.inl ((h.seq x hs).mem_prefix (h.pre x hs) he ?_))
          have := hn hs
          rw [h.cursor x hs] at this
          omega
      · exact Or.inr (Or.inl h1)
      · exact Or.inr (Or.inr h1)
    · simp only [Quint.Map.get_put_of_ne _ hxs]; exact h.c13 s hs e he

/-- info: 'props.InvA.ack' depends on axioms: [propext, Classical.choice, Quot.sound] -/
#guard_msgs in
#print axioms InvA.ack

theorem InvA.interrupt {S w cp E lle ial idr} (h : InvA S w cp E lle ial idr) (x : Int)
    (hgone : x ∈ S → Gone cp.lease lle x)
    (hnot : (Quint.Map.get w.sess x).state ≠ "interrupted") (ob : List Item)
    (hob : x ∈ S → ∀ e ∈ Quint.Map.get w.outbox x, e ∈ ob ∨ e ∈ Quint.Map.get cp.events x)
    (ws' : WSess) (hst : ws'.state = "interrupted") (hl : ws'.lastSeq = (Quint.Map.get w.sess x).lastSeq)
    (ht : ws'.terminalSeq = (Quint.Map.get w.sess x).terminalSeq) :
    InvA S { outbox := Quint.Map.put w.outbox x [], sess := Quint.Map.put w.sess x ws' } cp E lle
      (Quint.Map.put ial x (Quint.Map.get lle x))
      (Quint.Map.put idr x
        (Quint.List.foldl ob (Quint.Set.ofList []) fun acc i => Quint.Set.union acc (Quint.Set.ofList [i.seq]))) := by
  constructor
  · exact h.seq
  · intro s hs
    by_cases hxs : x = s
    · subst hxs; simp only [Quint.Map.get_put_self, hl]; exact h.last x hs
    · simp only [Quint.Map.get_put_of_ne _ hxs]; exact h.last s hs
  · intro s hs e he hty
    by_cases hxs : x = s
    · subst hxs; simp only [Quint.Map.get_put_self, ht]; exact h.result x hs e he hty
    · simp only [Quint.Map.get_put_of_ne _ hxs]; exact h.result s hs e he hty
  · exact h.pre
  · exact h.cursor
  · intro s hs e he
    by_cases hxs : x = s
    · subst hxs; simp at he
    · simp only [Quint.Map.get_put_of_ne _ hxs] at he; exact h.outbox s hs e he
  · exact h.lost
  · intro s hs hls
    by_cases hxs : x = s
    · subst hxs; simp only [Quint.Map.get_put_self, ht]; exact h.settled x hs hls
    · simp only [Quint.Map.get_put_of_ne _ hxs]; exact h.settled s hs hls
  · exact h.status
  · intro s hs e he
    by_cases hxs : x = s
    · subst hxs
      simp only [Quint.Map.get_put_self]
      rcases h.c13 x hs e he with h1 | h1 | h1
      · rcases hob hs e h1 with h2 | h2
        · rcases hgone hs with h3 | h3
          · exact Or.inr (Or.inr ⟨hst, h3, (mem_dropFold _ _ _).mpr (Or.inr ⟨e, h2, rfl⟩)⟩)
          · have hsx := h.settled x hs h3
            have heq := (h.pre x hs).eq_of_length hsx.1
            exact Or.inr (Or.inl (heq ▸ he))
        · exact Or.inr (Or.inl h2)
      · exact Or.inr (Or.inl h1)
      · exact absurd h1.1 hnot
    · simp only [Quint.Map.get_put_of_ne _ hxs]; exact h.c13 s hs e he

/-- info: 'props.InvA.interrupt' depends on axioms: [propext, Classical.choice, Quot.sound] -/
#guard_msgs in
#print axioms InvA.interrupt

theorem InvA.ingest {S w cp E lle ial idr} (h : InvA S w cp E lle ial idr) (x : Int) (todo : List Item)
    (hpre : x ∈ S → Quint.Map.get cp.events x ++ todo <+: Quint.Map.get E x)
    (hle : x ∈ S → ∀ e ∈ todo, e.seq ≤ ((Quint.Map.get cp.events x ++ todo).length : Int))
    (hlive : Quint.Map.get cp.lease x = "live") :
    InvA S w { cursor := Quint.Map.put cp.cursor x (Quint.Map.get cp.cursor x + Quint.List.length todo),
               events := Quint.Map.setBy cp.events x (fun l => l ++ todo),
               lease := if «model::hasResult» todo = true then Quint.Map.put cp.lease x "settled" else cp.lease,
               status := if «model::hasResult» todo = true then Quint.Map.put cp.status x "completed"
                 else cp.status } E lle ial idr := by
  constructor
  · exact h.seq
  · exact h.last
  · exact h.result
  · intro s hs
    by_cases hxs : x = s
    · subst hxs; simp only [Quint.Map.get_setBy_self]; exact hpre hs
    · simp only [Quint.Map.get_setBy_of_ne _ hxs]; exact h.pre s hs
  · intro s hs
    by_cases hxs : x = s
    · subst hxs
      simp only [Quint.Map.get_setBy_self, Quint.Map.get_put_self, List.length_append, Quint.List.length_eq,
        h.cursor x hs]
      omega
    · simp only [Quint.Map.get_setBy_of_ne _ hxs, Quint.Map.get_put_of_ne _ hxs]; exact h.cursor s hs
  · exact h.outbox
  · intro s hs hl1 hl2
    by_cases hr : «model::hasResult» todo = true
    · simp only [hr, ↓reduceIte] at hl1 hl2 ⊢
      by_cases hxs : x = s
      · subst hxs; simp at hl2
      · simp only [Quint.Map.get_put_of_ne _ hxs] at hl1 hl2; exact h.lost s hs hl1 hl2
    · simp only [hr, Bool.false_eq_true, ↓reduceIte] at hl1 hl2 ⊢; exact h.lost s hs hl1 hl2
  · intro s hs hls
    by_cases hr : «model::hasResult» todo = true
    · simp only [hr, ↓reduceIte] at hls
      by_cases hxs : x = s
      · subst hxs
        obtain ⟨e, he, hty⟩ := (hasResult_iff todo).mp hr
        have hp := hpre hs
        have heE : e ∈ Quint.Map.get E x := hp.subset (List.mem_append_right _ he)
        have hres := h.result x hs e heE hty
        have h1 := hle hs e he
        have h2 := hp.length_le
        simp only [Quint.Map.get_setBy_self]
        refine ⟨?_, hres.1⟩
        have := hres.2
        omega
      · simp only [Quint.Map.get_put_of_ne _ hxs, Quint.Map.get_setBy_of_ne _ hxs] at hls ⊢
        exact h.settled s hs hls
    · simp only [hr, Bool.false_eq_true, ↓reduceIte] at hls
      by_cases hxs : x = s
      · subst hxs; rw [hlive] at hls; simp at hls
      · simp only [Quint.Map.get_setBy_of_ne _ hxs]; exact h.settled s hs hls
  · intro s hs hl
    by_cases hr : «model::hasResult» todo = true
    · simp only [hr, ↓reduceIte] at hl ⊢
      by_cases hxs : x = s
      · subst hxs; simp at hl
      · simp only [Quint.Map.get_put_of_ne _ hxs] at hl ⊢; exact h.status s hs hl
    · simp only [hr, Bool.false_eq_true, ↓reduceIte] at hl ⊢; exact h.status s hs hl
  · intro s hs e he
    by_cases hxs : x = s
    · subst hxs
      simp only [Quint.Map.get_setBy_self, List.mem_append]
      rcases h.c13 x hs e he with h1 | h1 | h1
      · exact Or.inl h1
      · exact Or.inr (Or.inl (Or.inl h1))
      · exact Or.inr (Or.inr h1)
    · simp only [Quint.Map.get_setBy_of_ne _ hxs]; exact h.c13 s hs e he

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
    InvA S w { cursor := cp.cursor, events := cp.events, lease := Quint.Map.put cp.lease x v, status := stt }
      E lle' ial idr := by
  constructor
  · exact h.seq
  · exact h.last
  · exact h.result
  · exact h.pre
  · exact h.cursor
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

/-- The supporting invariants of a state. -/
def Inv {SESSIONS : Std.ExtTreeSet Int compare} {MAX_SEQ : Int} {PAYLOADS : Std.ExtTreeSet Int compare}
    {BATCH MAX_INFLIGHT CHAN_CAP DISCONNECTS CRASHES LOSSES LEASE_EVENTS : Int}
    (st : State (FieldAbstractType SESSIONS MAX_SEQ PAYLOADS BATCH MAX_INFLIGHT CHAN_CAP DISCONNECTS CRASHES
      LOSSES LEASE_EVENTS)) : Prop :=
  InvA SESSIONS st.w st.cp st.g.enqueued st.g.leaseLostEver st.g.interruptAfterLoss st.g.interruptDropped ∧
  InvB SESSIONS st.d.conn.phase st.d.conn.cursors st.d.conn.live st.net.toCp st.net.toW st.cp.cursor st.cp.lease
    st.g.enqueued st.g.leaseLostEver

theorem inv_init {SESSIONS : Std.ExtTreeSet Int compare} {MAX_SEQ : Int} {PAYLOADS : Std.ExtTreeSet Int compare}
    {BATCH MAX_INFLIGHT CHAN_CAP DISCONNECTS CRASHES LOSSES LEASE_EVENTS : Int}
    {th : Theory SESSIONS MAX_SEQ PAYLOADS BATCH MAX_INFLIGHT CHAN_CAP DISCONNECTS CRASHES LOSSES LEASE_EVENTS}
    {st} (h : Initial th st) : Inv st := by
  cases h
  refine ⟨?_, InvB.nil (by simp [«model::DOWN»])⟩
  constructor <;> intro s hs <;> simp [hs, SeqOK]

/-- info: 'props.inv_init' depends on axioms: [propext, Classical.choice, Quot.sound] -/
#guard_msgs in
#print axioms inv_init

theorem Grow.lease {S cur lease lle lle'} (x : Int) (v : String)
    (hl : ∀ t ∈ S, Quint.Map.get lle t = true → Quint.Map.get lle' t = true)
    (hx : x ∈ S → Gone lease lle x → Gone (Quint.Map.put lease x v) lle' x) :
    Grow S cur lease lle cur (Quint.Map.put lease x v) lle' := by
  refine ⟨fun _ => Int.le_refl _, hl, fun t ht hg => ?_⟩
  by_cases hxt : x = t
  · subst hxt; exact hx ht hg
  · rcases hg with h1 | h1
    · exact Or.inl (hl t ht h1)
    · exact Or.inr (by rw [Quint.Map.get_put_of_ne _ hxt]; exact h1)

/-- info: 'props.Grow.lease' depends on axioms: [propext, Classical.choice, Quot.sound] -/
#guard_msgs in
#print axioms Grow.lease

theorem Grow.ingest {S cur lease lle} (x n : Int) (hn : 0 ≤ n) (b : Bool) :
    Grow S cur lease lle (Quint.Map.put cur x (Quint.Map.get cur x + n))
      (if b = true then Quint.Map.put lease x "settled" else lease) lle := by
  refine ⟨fun k => ?_, fun _ _ h => h, fun t ht hg => ?_⟩
  · rw [Quint.Map.get_put]
    split
    · rename_i h; subst h; omega
    · exact Int.le_refl _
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

/-- The ghost updates that no invariant reads, the connection that is down and the empty network. -/
macro "norm_ghost" : tactic => `(tactic| simp only [Inv, confirmIf_enqueued, confirmIf_leaseLostEver,
  confirmIf_interruptAfterLoss, confirmIf_interruptDropped, recordLostAcks_enqueued, recordLostAcks_leaseLostEver,
  recordLostAcks_interruptAfterLoss, recordLostAcks_interruptDropped, recordLossInterrupt_enqueued,
  recordLossInterrupt_leaseLostEver, recordLossInterrupt_interruptAfterLoss, recordLossInterrupt_interruptDropped,
  «model::DOWN», «model::NO_NET»])

theorem inv_step {SESSIONS : Std.ExtTreeSet Int compare} {MAX_SEQ : Int} {PAYLOADS : Std.ExtTreeSet Int compare}
    {BATCH MAX_INFLIGHT CHAN_CAP DISCONNECTS CRASHES LOSSES LEASE_EVENTS : Int}
    {th : Theory SESSIONS MAX_SEQ PAYLOADS BATCH MAX_INFLIGHT CHAN_CAP DISCONNECTS CRASHES LOSSES LEASE_EVENTS}
    {s s'} (h : Inv s) (hs : Step th s s') : Inv s' := by
  obtain ⟨hA, hB⟩ := h
  have same := fun (hp : s.d.conn.phase = "sync") => (hB.sync hp).grow Grow.refl
  cases hs with
  | engine_enqueue x hx _ hfin hterm _ p _ =>
    norm_ghost
    exact ⟨hA.enqueue hx hfin hterm _ rfl _ rfl (fun h => by simp at h),
      hB.mono (fun f hf => Or.inl hf) (fun r hr => Or.inl hr) same (fun _ _ he => mem_get_setBy_append he)
        Grow.refl⟩
  | engine_enqueueResult x hx _ hfin hterm _ p _ =>
    norm_ghost
    have hl := hA.last x hx
    exact ⟨hA.enqueue hx hfin hterm _ rfl _ rfl
        (fun _ => show (Quint.Map.get s.w.sess x).lastSeq + 1 ≠ 0 by omega),
      hB.mono (fun f hf => Or.inl hf) (fun r hr => Or.inl hr) same (fun _ _ he => mem_get_setBy_append he)
        Grow.refl⟩
  | engine_syncSession x hx _ hph _ =>
    have hsync := hB.sync hph
    split
    · rename_i hl
      norm_ghost
      have hnf : ¬ («model::ackSess» (Quint.Map.get s.w.sess x) (Quint.Map.get s.d.conn.cursors x)).state =
          "interrupted" := by
        have := hl.1; simp at this; exact this.2
      have hni : (Quint.Map.get s.w.sess x).state ≠ "interrupted" :=
        fun h => hnf ((ackSess_interrupted _ _).mpr h)
      have hlv : x ∉ s.d.conn.live := by have := hl.2; simpa using this
      refine ⟨hA.interrupt x (fun hx => hsync.2 x hx hlv) hni _ (fun hx e he => ?_) _ rfl (by simp) (by simp), hB⟩
      rw [mem_ackOutbox]
      by_cases hk : Quint.Map.get s.d.conn.cursors x ≤ (Quint.Map.get s.w.sess x).ackedSeq ∨
          Quint.Map.get s.d.conn.cursors x < e.seq
      · exact Or.inl ⟨he, hk⟩
      · refine Or.inr ((hA.seq x hx).mem_prefix (hA.pre x hx) (hA.outbox x hx e he) ?_)
        have := hsync.1 x
        rw [hA.cursor x hx] at this
        omega
    · norm_ghost
      exact ⟨hA.ack x _ (fun _ => hsync.1 x), hB⟩
  | engine_send x hx _ _ _ _ _ _ _ k _ =>
    norm_ghost
    refine ⟨hA, hB.mono (fun f hf => ?_) (fun r hr => Or.inl hr) same (fun _ _ he => he) Grow.refl⟩
    rcases mem_snoc_cases hf with hf | rfl
    · exact Or.inl hf
    · refine Or.inr (fun e he => hA.outbox x hx e ?_)
      exact ((Quint.List.mem_select _ _ _).mp (mem_of_mem_slice' he)).1
  | engine_stall => norm_ghost; exact ⟨hA, hB⟩
  | engine_leaseSignal_leaseLost_0 => norm_ghost; exact ⟨hA, hB⟩
  | engine_leaseSignal_leaseLost_interruptWith x hx _ _ hfin _ hterm hlease _ _ =>
    norm_ghost
    simp only [Quint.Map.setBy]
    refine ⟨hA.interrupt x (fun _ => Or.inl ?_) ?_ _ (fun _ e he => Or.inl he) _ rfl rfl rfl, hB⟩
    · by_cases hset : Quint.Map.get s.cp.lease x = "settled"
      · exact absurd hterm (hA.settled x hx hset).2
      · exact hA.lost x hx hlease hset
    · simp at hfin; exact hfin.2
  | engine_leaseSignal_leaseLost_2 => norm_ghost; exact ⟨hA, hB⟩
  | engine_leaseSignal_leaseLost_closeConn => norm_ghost; exact ⟨hA, InvB.nil (by decide)⟩
  | engine_connect =>
    norm_ghost
    refine ⟨hA, hB.mono (fun f hf => Or.inr ?_) (fun r hr => by simp at hr) (fun hp => absurd hp (by decide))
      (fun _ _ he => he) Grow.refl⟩
    rw [List.mem_singleton.mp hf]
    intro e he
    simp at he
  | engine_helloOk _ _ hlen htag =>
    norm_ghost
    have hr := hB.replies _ (head_mem' hlen)
    exact ⟨hA, hB.mono (fun f hf => Or.inl hf) (fun r hr => Or.inl (mem_of_mem_tail' hr)) (fun _ => hr.2.1 htag)
      (fun _ _ he => he) Grow.refl⟩
  | engine_syncDone =>
    norm_ghost
    exact ⟨hA, hB.mono (fun f hf => Or.inl hf) (fun r hr => Or.inl hr) (fun hp => absurd hp (by decide))
      (fun _ _ he => he) Grow.refl⟩
  | engine_ack _ _ hlen htag =>
    norm_ghost
    have hr := hB.replies _ (head_mem' hlen)
    exact ⟨hA.ack _ _ (fun _ => hr.1 htag), hB.sub (fun f hf => hf) (fun r hr => mem_of_mem_tail' hr)⟩
  | engine_nack_leaseLost_0 =>
    norm_ghost; exact ⟨hA, hB.sub (fun f hf => hf) (fun r hr => mem_of_mem_tail' hr)⟩
  | engine_nack_leaseLost_interruptWith _ _ hlen htag hfin _ =>
    norm_ghost
    simp only [Quint.Map.setBy]
    have hr := hB.replies _ (head_mem' hlen)
    refine ⟨hA.interrupt _ (hr.2.2.1 htag) ?_ _ (fun _ e he => Or.inl he) _ rfl rfl rfl,
      hB.sub (fun f hf => hf) (fun r hr => mem_of_mem_tail' hr)⟩
    simp at hfin; exact hfin.2
  | engine_nack_leaseLost_2 =>
    norm_ghost; exact ⟨hA, hB.sub (fun f hf => hf) (fun r hr => mem_of_mem_tail' hr)⟩
  | engine_nack_leaseLost_closeConn => norm_ghost; exact ⟨hA, InvB.nil (by decide)⟩
  | engine_cancel_leaseLost_0 =>
    norm_ghost; exact ⟨hA, hB.sub (fun f hf => hf) (fun r hr => mem_of_mem_tail' hr)⟩
  | engine_cancel_leaseLost_interruptWith _ _ hlen htag hfin _ =>
    norm_ghost
    simp only [Quint.Map.setBy]
    have hr := hB.replies _ (head_mem' hlen)
    refine ⟨hA.interrupt _ (fun hx => Or.inl (hr.2.2.2 htag hx)) ?_ _ (fun _ e he => Or.inl he) _ rfl rfl rfl,
      hB.sub (fun f hf => hf) (fun r hr => mem_of_mem_tail' hr)⟩
    simp at hfin; exact hfin.2
  | engine_cancel_leaseLost_2 =>
    norm_ghost; exact ⟨hA, hB.sub (fun f hf => hf) (fun r hr => mem_of_mem_tail' hr)⟩
  | engine_cancel_leaseLost_closeConn => norm_ghost; exact ⟨hA, InvB.nil (by decide)⟩
  | engine_dropUnready =>
    norm_ghost; exact ⟨hA, hB.sub (fun f hf => hf) (fun r hr => mem_of_mem_tail' hr)⟩
  | engine_restart =>
    norm_ghost
    exact ⟨hA, hB.mono (fun f hf => Or.inl hf) (fun r hr => Or.inl hr) (fun hp => absurd hp (by decide))
      (fun _ _ he => he) Grow.refl⟩
  | engine_connectTimeout_closeConn => norm_ghost; exact ⟨hA, InvB.nil (by decide)⟩
  | engine_ignoreHelloOk =>
    norm_ghost; exact ⟨hA, hB.sub (fun f hf => hf) (fun r hr => mem_of_mem_tail' hr)⟩
  | cp_hello =>
    norm_ghost
    refine ⟨hA, hB.mono (fun f hf => Or.inl (mem_of_mem_tail' hf)) (fun r hr => ?_) same (fun _ _ he => he)
      Grow.refl⟩
    rcases mem_snoc_cases hr with hr | rfl
    · exact Or.inl hr
    · refine Or.inr ⟨fun h => by simp at h, fun _ => ⟨fun k => Int.le_refl _, fun t ht hlv => ?_⟩,
        fun h => by simp at h, fun h => by simp at h⟩
      have hnl : Quint.Map.get s.cp.lease t ≠ "live" := fun hl => hlv (by simp [ht, hl])
      by_cases hset : Quint.Map.get s.cp.lease t = "settled"
      · exact Or.inr hset
      · exact Or.inl (hA.lost t ht hnl hset)
  | cp_ingest_0 =>
    norm_ghost
    refine ⟨hA, hB.mono (fun f hf => Or.inl (mem_of_mem_tail' hf)) (fun r hr => ?_) same (fun _ _ he => he)
      Grow.refl⟩
    rcases mem_snoc_cases hr with hr | rfl
    · exact Or.inl hr
    · exact Or.inr (ReplyOK.ack (Int.le_refl _))
  | cp_ingest_1 _ _ _ hbad =>
    norm_ghost
    refine ⟨hA, hB.mono (fun f hf => Or.inl (mem_of_mem_tail' hf)) (fun r hr => ?_) same (fun _ _ he => he)
      Grow.refl⟩
    rcases mem_snoc_cases hr with hr | rfl
    · exact Or.inl hr
    · refine Or.inr (ReplyOK.nack (fun hx => ?_))
      have hnl : Quint.Map.get s.cp.lease (Quint.List.head s.net.toCp).s ≠ "live" := by
        rcases hbad with hb | hb
        · exact hb
        · intro hl; exact hb (hA.status _ hx (Or.inl hl))
      by_cases hset : Quint.Map.get s.cp.lease (Quint.List.head s.net.toCp).s = "settled"
      · exact Or.inr hset
      · exact Or.inl (hA.lost _ hx hnl hset)
  | cp_ingest_2 hlen _ _ hlive _ =>
    norm_ghost
    have hf := hB.frames _ (head_mem' hlen)
    refine ⟨hA.ingest _ _ (fun hx => ?_) (fun hx => ?_) hlive, ?_⟩
    · rw [hA.cursor _ hx]
      exact (ingest_todo (hA.seq _ hx) (hA.pre _ hx)
        (fun e he => hf e ((Quint.List.mem_select _ _ _).mp he).1)).1
    · rw [hA.cursor _ hx]
      exact (ingest_todo (hA.seq _ hx) (hA.pre _ hx)
        (fun e he => hf e ((Quint.List.mem_select _ _ _).mp he).1)).2
    · refine hB.mono (fun f hf => Or.inl (mem_of_mem_tail' hf)) (fun r hr => ?_)
        (fun hp => (hB.sync hp).grow (Grow.ingest _ _ (Quint.List.length_nonneg _) _))
        (fun _ _ he => he) (Grow.ingest _ _ (Quint.List.length_nonneg _) _)
      rcases mem_snoc_cases hr with hr | rfl
      · exact Or.inl hr
      · exact Or.inr (ReplyOK.ack (by simp))
  | env_disconnect_closeConn => norm_ghost; exact ⟨hA, InvB.nil (by decide)⟩
  | env_crash_closeConn => norm_ghost; exact ⟨hA, InvB.nil (by decide)⟩
  | env_lose_0 => norm_ghost; exact ⟨hA, hB.sub (fun f hf => mem_of_mem_tail' hf) (fun r hr => hr)⟩
  | env_lose_1 => norm_ghost; exact ⟨hA, hB.sub (fun f hf => hf) (fun r hr => mem_of_mem_tail' hr)⟩
  | env_repeat_0 _ hlen =>
    norm_ghost
    refine ⟨hA, hB.sub (fun f hf => ?_) (fun r hr => hr)⟩
    rcases List.mem_append.mp hf with h | h
    · exact (List.mem_singleton.mp h) ▸ head_mem' hlen
    · exact h
  | env_repeat_1 _ hlen =>
    norm_ghost
    refine ⟨hA, hB.sub (fun f hf => hf) (fun r hr => ?_)⟩
    rcases List.mem_append.mp hr with h | h
    · exact (List.mem_singleton.mp h) ▸ head_mem' hlen
    · exact h
  | env_expire x hx _ hlive =>
    norm_ghost
    have G := Grow.lease (S := SESSIONS) (cur := s.cp.cursor) (lease := s.cp.lease) (lle := s.g.leaseLostEver)
      (lle' := Quint.Map.put s.g.leaseLostEver x true)
      x "expired" (fun _ _ h => get_put_true_mono h) (fun _ _ => Or.inl (by simp))
    refine ⟨hA.lease x "expired" _ _ (by decide) (fun _ h => get_put_true_mono h)
      (fun _ _ => by simp) (fun t ht hl' => ?_),
      hB.mono (fun f hf => Or.inl hf) (fun r hr => Or.inl hr) (fun hp => (hB.sync hp).grow G) (fun _ _ he => he) G⟩
    by_cases hxt : x = t
    · subst hxt; exact hA.status x hx (Or.inl hlive)
    · rw [Quint.Map.get_put_of_ne _ hxt] at hl'; exact hA.status t ht hl'
  | env_revive x hx _ hexp =>
    norm_ghost
    have hl : Quint.Map.get s.g.leaseLostEver x = true :=
      hA.lost x hx (by rw [hexp]; decide) (by rw [hexp]; decide)
    have G := Grow.lease (S := SESSIONS) (cur := s.cp.cursor) (lease := s.cp.lease) (lle := s.g.leaseLostEver)
      x "live" (fun _ _ h => h) (fun _ _ => Or.inl hl)
    refine ⟨hA.lease x "live" _ _ (by decide) (fun _ h => h) (fun _ h => absurd rfl h)
      (fun t ht hl' => ?_),
      hB.mono (fun f hf => Or.inl hf) (fun r hr => Or.inl hr) (fun hp => (hB.sync hp).grow G) (fun _ _ he => he) G⟩
    by_cases hxt : x = t
    · subst hxt; exact hA.status x hx (Or.inr hexp)
    · rw [Quint.Map.get_put_of_ne _ hxt] at hl'; exact hA.status t ht hl'
  | env_sweep x hx _ hexp =>
    norm_ghost
    have hl : Quint.Map.get s.g.leaseLostEver x = true :=
      hA.lost x hx (by rw [hexp]; decide) (by rw [hexp]; decide)
    have G := Grow.lease (S := SESSIONS) (cur := s.cp.cursor) (lease := s.cp.lease) (lle := s.g.leaseLostEver)
      x "swept" (fun _ _ h => h) (fun _ _ => Or.inl hl)
    refine ⟨hA.lease x "swept" _ _ (by decide) (fun _ h => h) (fun _ _ => hl)
      (fun t ht hl' => ?_),
      hB.mono (fun f hf => Or.inl hf) (fun r hr => Or.inl hr) (fun hp => (hB.sync hp).grow G) (fun _ _ he => he) G⟩
    by_cases hxt : x = t
    · subst hxt; simp at hl'
    · rw [Quint.Map.get_put_of_ne _ hxt] at hl' ⊢; exact hA.status t ht hl'
  | env_cancel x hx _ _ =>
    norm_ghost
    have G := Grow.lease (S := SESSIONS) (cur := s.cp.cursor) (lease := s.cp.lease) (lle := s.g.leaseLostEver)
      (lle' := Quint.Map.put s.g.leaseLostEver x true)
      x "cancelled" (fun _ _ h => get_put_true_mono h) (fun _ _ => Or.inl (by simp))
    refine ⟨hA.lease x "cancelled" _ _ (by decide) (fun _ h => get_put_true_mono h) (fun _ _ => by simp)
      (fun t ht hl' => ?_), ?_⟩
    · by_cases hxt : x = t
      · subst hxt; simp at hl'
      · rw [Quint.Map.get_put_of_ne _ hxt] at hl' ⊢; exact hA.status t ht hl'
    · split
      · refine hB.mono (fun f hf => Or.inl hf) (fun r hr => ?_) (fun hp => (hB.sync hp).grow G)
          (fun _ _ he => he) G
        rcases mem_snoc_cases hr with hr | rfl
        · exact Or.inl hr
        · exact Or.inr (ReplyOK.cancel (fun _ => by simp))
      · exact hB.mono (fun f hf => Or.inl hf) (fun r hr => Or.inl hr) (fun hp => (hB.sync hp).grow G)
          (fun _ _ he => he) G
  | idle => exact ⟨hA, hB⟩

/-- info: 'props.inv_step' depends on axioms: [propext, Classical.choice, Quot.sound] -/
#guard_msgs in
#print axioms inv_step

theorem C12_StoredPrefix_holds : holds% C12_StoredPrefix := by
  intro SESSIONS MAX_SEQ PAYLOADS BATCH MAX_INFLIGHT CHAN_CAP DISCONNECTS CRASHES LOSSES LEASE_EVENTS th st hr
  have hI := reachable_induction (P := fun _ s => Inv s) (fun _ _ _ hi => inv_init hi)
    (fun _ _ _ _ hP hst => inv_step hP hst) th st hr
  have key : ∀ s ∈ SESSIONS, isPrefix (Quint.Map.get st.cp.events s) (Quint.Map.get st.g.enqueued s) = true :=
    fun s hs => isPrefix_of (hI.1.pre s hs)
  exact key

theorem C13_DeleteOnlyStored_holds : holds% C13_DeleteOnlyStored := by
  intro SESSIONS MAX_SEQ PAYLOADS BATCH MAX_INFLIGHT CHAN_CAP DISCONNECTS CRASHES LOSSES LEASE_EVENTS th st hr
  have hI := reachable_induction (P := fun _ s => Inv s) (fun _ _ _ hi => inv_init hi)
    (fun _ _ _ _ hP hst => inv_step hP hst) th st hr
  have key : ∀ s ∈ SESSIONS, ∀ k ∈ Quint.List.indices (Quint.Map.get st.g.enqueued s),
      (containsItem (Quint.Map.get st.w.outbox s) (Quint.List.nth (Quint.Map.get st.g.enqueued s) k) = true ∨
       containsItem (Quint.Map.get st.cp.events s) (Quint.List.nth (Quint.Map.get st.g.enqueued s) k) = true) ∨
      ((Quint.Map.get st.w.sess s).state = "interrupted" ∧ Quint.Map.get st.g.interruptAfterLoss s = true) ∧
       (Quint.List.nth (Quint.Map.get st.g.enqueued s) k).seq ∈ Quint.Map.get st.g.interruptDropped s := by
    intro s hs k hk
    have hk' := (Quint.List.mem_indices _ _).mp hk
    have hm := Quint.List.nth_mem hk'.1 hk'.2
    rcases hI.1.c13 s hs _ hm with h1 | h1 | h1
    · exact Or.inl (Or.inl (containsItem_of_mem h1))
    · exact Or.inl (Or.inr (containsItem_of_mem h1))
    · exact Or.inr ⟨⟨h1.1, h1.2.1⟩, h1.2.2⟩
  exact key

end props
