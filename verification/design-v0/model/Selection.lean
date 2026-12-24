import Quint
quint_module "Dispatch.qnt" (temporalProps := [heavyProgress, releasedSlotsProgress])
#gen_steps
set_option maxHeartbeats 2000000

abbrev Catalog := Quint.Map Int Spec
abbrev Books := Quint.Map Int Job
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
abbrev Jobs := Quint.Set Int
abbrev Roles := Quint.Set String
variable {c : Catalog} {r : Roles} {e x : Jobs} {s : Int}

def Before (c : Catalog) (r : Roles) (i j : Int) := ahead c r i j = true

theorem compareIds (c : Catalog) (r : Roles) (i j : Int) :
    Before c r i j ↔
      ((Quint.Map.get c i).priority > (Quint.Map.get c j).priority ∨
       ((Quint.Map.get c i).priority = (Quint.Map.get c j).priority ∧
         (let rank := fun k => if "heavy" ∈ r then -(Quint.Map.get c k).weight
           else if "light" ∈ r then (Quint.Map.get c k).weight else 0
          rank i < rank j ∨ (rank i = rank j ∧ i < j)))) := by
  simp [Before,ahead]
  repeat' split
  all_goals omega

theorem transitive (a b k : Int) (h : Before c r a b) (g : Before c r b k) : Before c r a k := by
  rw [compareIds] at h g ⊢
  omega

theorem totalOrder (a b : Int) : Before c r a b ∨ a = b ∨ Before c r b a := by
  rw [compareIds,compareIds]
  omega

theorem notBefore (a b : Int) (h : Before c r a b) : ¬ Before c r b a := by
  rw [compareIds] at h ⊢
  omega

def MinOf (c : Catalog) (r : Roles) (p : Int → Prop) (i : Int) :=
  p i ∧ ∀ k, p k → ¬Before c r k i

theorem pickMin (c : Catalog) (r : Roles) (xs : List Int) (i : Int)
    (pos : ∀ k ∈ xs, k ≠ 0) (nonempty : xs ≠ [] ∨ i ≠ 0) :
    MinOf c r (fun k => k ∈ xs ∨ (i ≠ 0 ∧ k = i))
      (xs.foldl (fun best k => if decide (best = 0) then k else if ahead c r k best then k else best) i) := by
  induction xs generalizing i with
  | nil =>
    have nz := nonempty.resolve_left (by simp)
    simp [MinOf,nz,Before,ahead]
  | cons k xs ih =>
    have nk := pos k (by simp)
    have tail : ∀ a ∈ xs, a ≠ 0 := fun a ha => pos a (by simp [ha])
    let best := if decide (i = 0) then k else if ahead c r k i then k else i
    have nz : best ≠ 0 := by unfold best; split <;> simp_all; split <;> assumption
    have sub := ih best tail (Or.inr nz)
    simp only [List.foldl_cons]
    change MinOf _ _ _ (xs.foldl _ best)
    generalize xs.foldl _ best = z at sub ⊢
    simp [MinOf, nz] at sub ⊢
    by_cases zero : i = 0
    · simp [best,zero] at sub ⊢; grind
    by_cases less : Before c r k i
    · have ki := notBefore _ _ less
      have hh : best = k := by simp [best,zero,show ahead c r k i = true from less]
      rw [hh] at sub
      have tr := transitive (c:=c) (r:=r) k i z
      grind
    · have hh : best = i := by simp [best,zero,show ahead c r k i ≠ true from less]
      rw [hh] at sub
      have tr := transitive (c:=c) (r:=r) i k z
      have tot := totalOrder (c:=c) (r:=r) k i
      grind

theorem frontMin (c : Catalog) (r : Roles) (pool : Jobs) (pos : ∀ k ∈ pool, k ≠ 0)
    (nonempty : pool ≠ Quint.Set.ofList []) : MinOf c r (fun k => k ∈ pool) (front c r pool) := by
  have ne : pool.toList ≠ [] := by
    intro eq
    have size := congrArg List.length eq
    simp [Quint.Set.toList] at size
    exact nonempty (Std.ExtTreeSet.eq_empty_iff_size_eq_zero.mpr size)
  have best := pickMin c r pool.toList 0 (by simpa using pos) (Or.inl ne)
  simpa [front,Quint.Set.fold] using best

theorem mass (c : Catalog) (pool : Jobs) : weightOf c pool =
    (pool.toList.map fun i => (Quint.Map.get c i).weight).sum := by
  unfold weightOf Quint.Set.fold
  suffices h : ∀ (items : List Int) (n : Int),
      items.foldl (fun a i => a+(Quint.Map.get c i).weight) n = n+(items.map fun i => (Quint.Map.get c i).weight).sum by
    rw [h]; simp
  intro items
  induction items with
  | nil => simp
  | cons i is ih => intro n; simp [ih,Int.add_assoc]

theorem massInsert (c : Catalog) (pool : Jobs) (i : Int) (newId : i ∉ pool) :
    weightOf c (Quint.Set.union pool (Quint.Set.ofList [i])) = weightOf c pool + (Quint.Map.get c i).weight := by
  let enlarged := Quint.Set.union pool (Quint.Set.ofList [i])
  have perm : enlarged.toList.Perm (i :: pool.toList) := by
    have nd (a : Jobs) : a.toList.Nodup := by
      apply (Std.ExtTreeSet.ordered_toList (t := a)).imp
      intro u v order eq
      subst v
      simp at order
    have other : (i :: pool.toList).Nodup := by simp [newId,nd]
    apply List.perm_iff_count.mpr
    intro x
    have n := once x _ (nd enlarged)
    have k := once x _ other
    have poss : 0 < enlarged.toList.count x ↔ 0 < (i :: pool.toList).count x := by
      simp only [List.count_pos_iff]; simp [enlarged,or_comm]
    omega
  rw [mass,mass]
  simpa [enlarged,Int.add_comm] using sumPerm (perm.map (fun k => (Quint.Map.get c k).weight))

def Prefix (c : Catalog) (r : Roles) (e : Jobs) (s : Int) (p : Plan) :=
  (∀ i ∈ p.chosen, i ∈ e ∧ i ∉ p.todo) ∧ (∀ i ∈ p.todo, i ∈ e) ∧
  (∀ i ∈ e, i ∉ p.todo → ∀ k ∈ p.todo, Before c r i k) ∧
  (p.left = s - weightOf c p.chosen ∧ 0 ≤ p.left) ∧
  (∀ i ∈ e, i ∉ p.todo → (i ∈ p.chosen ↔ fitsPrefix c r e p.chosen s i = true)) ∧
  (∀ i ∈ e, i ∉ p.todo → i ∉ p.chosen → "light" ∈ r ∨ p.blocked = true) ∧
  (p.blocked = true → "light" ∉ r ∧ ∃ i ∈ e, i ∉ p.todo ∧ i ∉ p.chosen)

theorem insertEarlier (p : Plan) (h : Prefix c r e s p) (i : Int) (hi : i ∈ p.todo) :
    rankedBefore c r p.chosen i = p.chosen := by
  apply Std.ExtTreeSet.ext_mem
  intro k
  simp [rankedBefore,Quint.Set.filter]
  intro hk
  exact h.2.2.1 k (h.1 k hk).1 (h.1 k hk).2 i hi

theorem unchangedHigher (p : Plan) (h : Prefix c r e s p) (i k : Int) (hi : i ∈ p.todo)
    (hk : k ∈ e) (done : k ∉ p.todo) :
    fitsPrefix c r e (Quint.Set.union p.chosen (Quint.Set.ofList [i])) s k = fitsPrefix c r e p.chosen s k := by
  have no := notBefore _ _ (h.2.2.1 k hk done i hi)
  unfold Before at no
  have eq : rankedBefore c r (Quint.Set.union p.chosen (Quint.Set.ofList [i])) k = rankedBefore c r p.chosen k := by
    apply Std.ExtTreeSet.ext_mem; intro j
    simp [rankedBefore,Quint.Set.filter]; grind
  simp [fitsPrefix,eq]
  grind

theorem atFront (p : Plan) (h : Prefix c r e s p) (i : Int)
    (hi : MinOf c r (fun x => x ∈ p.todo) i) (hb : p.blocked = false) :
    fitsPrefix c r e p.chosen s i = true ↔ (Quint.Map.get c i).weight ≤ p.left := by
  have earlier : "light" ∈ r ∨ ∀ k ∈ e, ahead c r k i = true → k ∈ p.chosen := by
    by_cases l : "light" ∈ r
    · exact Or.inl l
    right
    intro k hk before
    have done : k ∉ p.todo := fun t => hi.2 k t before
    exact Classical.byContradiction fun no => (h.2.2.2.2.2.1 k hk done no).elim l (by simp [hb])
  simp [fitsPrefix, insertEarlier p h i hi.1, h.2.2.2.1.1]
  grind

theorem alsoFront (p : Plan) (i : Int) :
    fitsPrefix c r e (Quint.Set.union p.chosen (Quint.Set.ofList [i])) s i = fitsPrefix c r e p.chosen s i := by
  have no : ahead c r i i ≠ true := by simp [ahead]
  have eq : rankedBefore c r (Quint.Set.union p.chosen (Quint.Set.ofList [i])) i = rankedBefore c r p.chosen i := by
    apply Std.ExtTreeSet.ext_mem; intro j
    simp [rankedBefore,Quint.Set.filter]; grind
  simp [fitsPrefix,eq]
  grind

theorem advancePrefix (p : Plan) (h : Prefix c r e s p) (pos : ∀ k ∈ e, k > 0) : Prefix c r e s (chooseNext c r p) := by
  by_cases empty : p.todo = Quint.Set.ofList []
  · have eq : front c r p.todo = 0 := by rw [empty]; rfl
    simpa [chooseNext,eq] using h
  by_cases blocked : p.blocked = true
  · simpa [chooseNext,blocked] using h
  let i := front c r p.todo
  have hi : MinOf c r (fun k => k ∈ p.todo) i := frontMin _ _ _ (fun k hk => Int.ne_of_gt (pos k (h.2.1 k hk))) empty
  have mem := hi.1
  have member := h.2.1 i mem
  have nz := Int.ne_of_gt (pos i member)
  have no : i ∉ p.chosen := fun hc => (h.1 i hc).2 mem
  have lower : ∀ k ∈ p.todo, k ≠ i → Before c r i k := by
    intro k hk ne
    exact (totalOrder k i).resolve_left (hi.2 k hk) |>.resolve_left ne
  have atHead := atFront p h i hi (Bool.eq_false_iff.mpr blocked)
  have change := unchangedHigher p h i
  have atI := alsoFront (c:=c) (r:=r) (e:=e) (s:=s) p i
  have cost := massInsert c p.chosen i no
  simp only [chooseNext]
  change Prefix c r e s (if _ then _ else _)
  have nn : front c r p.todo ≠ 0 := nz
  simp [nn,blocked]
  split
  · simp [Prefix] at h ⊢
    grind
  · simp [Prefix] at h ⊢
    grind

theorem runPlan (c : Catalog) (r : Roles) (e : Jobs) (slots : Int) (pos : ∀ k ∈ e, k > 0) (capacity : slots ≥ 0)
    (steps : List Int) (p : Plan) (h : Prefix c r e slots p) (size : p.todo.toList.length ≤ steps.length) :
    let t := steps.foldl (fun q _ => chooseNext c r q) p
    Prefix c r e slots t ∧ (t.todo = Quint.Set.ofList [] ∨ t.blocked = true) := by
  induction steps generalizing p with
  | nil => simp [Quint.Set.toList] at size; exact ⟨h,Or.inl (Std.ExtTreeSet.eq_empty_iff_size_eq_zero.mpr size)⟩
  | cons x xs ih =>
    by_cases empty : p.todo = Quint.Set.ofList [] ∨ p.blocked = true
    · have eq : chooseNext c r p = p := by
        rcases empty with he|he
        · have eq : front c r p.todo = 0 := by rw [he]; rfl
          simp [chooseNext,eq]
        · simp [chooseNext,he]
      have same (l : List Int) : l.foldl (fun q _ => chooseNext c r q) p = p := by
        induction l with
        | nil => rfl
        | cons a b h => simp [eq,h]
      simp only [same]; exact ⟨h,empty⟩
    apply ih _ (advancePrefix p h pos)
    have min := frontMin c r p.todo (fun k hk => Int.ne_of_gt (pos k (h.2.1 k hk))) (fun q => empty (Or.inl q))
    have nz := Int.ne_of_gt (pos _ (h.2.1 _ min.1))
    have clear : ¬ p.blocked = true := fun q => empty (Or.inr q)
    have erased : Quint.Set.exclude p.todo (Quint.Set.ofList [front c r p.todo]) = p.todo.erase (front c r p.todo) := by
      apply Std.ExtTreeSet.ext_mem; intro k; simp; grind
    simp [chooseNext,nz,clear,erased]
    split <;> simp [Std.ExtTreeSet.size_erase,min.1] <;> simp at size <;> omega

theorem selected (c : Catalog) (m : Books) (b : Bid) (n : Int)
    (pos : ∀ i ∈ Quint.Map.keys c, i > 0) (capacity : b.slots > 0) :
    let e := eligible c m b n
    let won := selectJobs c m b n
    (∀ k ∈ won, k ∈ e) ∧ weightOf c won ≤ b.slots ∧
      (∀ i ∈ e, (i ∈ won ↔ fitsPrefix c (tag b.tags "role") e won b.slots i = true)) := by
  let e := eligible c m b n
  let role := tag b.tags "role"
  let start : Plan := { todo := e, left := b.slots, chosen := Quint.Set.ofList [], blocked := false }
  have initial : Prefix c role e b.slots start := by
    have z : weightOf c (Quint.Set.ofList []) = 0 := rfl
    simp [Prefix,start,z]
    grind
  have nz : ∀ k ∈ e, k > 0 := by
    intro k hk
    simp [e,eligible,Quint.Set.filter] at hk
    exact pos k (by simpa using hk.2.1)
  let p := e.toList.foldl (fun a _ => chooseNext c role a) start
  have h := runPlan c role e b.slots nz (by omega) e.toList start initial (Nat.le_refl _)
  have pre : Prefix c role e b.slots p := h.1
  change (∀ k ∈ p.chosen, k ∈ e) ∧ weightOf c p.chosen ≤ b.slots ∧
      (∀ i ∈ e, (i ∈ p.chosen ↔ fitsPrefix c role e p.chosen b.slots i = true))
  have budget := pre.2.2.2.1
  refine ⟨fun k hk => (pre.1 k hk).1,by omega,?_⟩
  intro i hi
  by_cases done : i ∉ p.todo
  · exact pre.2.2.2.2.1 i hi done
  have todo : i ∈ p.todo := Classical.byContradiction done
  have blocked : p.blocked = true := h.2.resolve_left (by change p.todo ≠ _; intro eq; simp [eq] at todo)
  obtain ⟨dark,k,hk,past,skipped⟩ := pre.2.2.2.2.2.2 blocked
  have outranks : ahead c role k i = true := pre.2.2.1 k hk past i todo
  have no : i ∉ p.chosen := fun q => (pre.1 i q).2 todo
  simp [fitsPrefix,no,dark]; grind

variable {focus : Watch} {l : Int} {os : Quint.Set Bid}
def checked (_ : Theory l focus c os) (s : State (FieldAbstractType l focus c os)) :=
  (∀ i ∈ Quint.Map.keys c, i > 0) ∧
  (s.tx.msg.op = .Claim → s.tx = batch c s.previous s.bid s.clock s.tx.first ∧
    s.books = applyAll (Quint.Map.keys c) s.previous s.tx l)

theorem claimed (th : Theory l focus c os) (s : State (FieldAbstractType l focus c os))
    (hr : (relationalTransitionSystem l focus c os).reachable th s) : checked th s := by
  apply reachable_induction checked _ _ th s hr
  · intro _ _ _ hi; cases hi; simp [checked,idle,«Protocol::request»] at *; grind
  · intro _ _ _ _ h step
    have pos := h.1
    cases step
    case stutter => exact h
    all_goals simp [checked,pos,batch,single,«Protocol::request»] at * <;> grind

theorem ordered_holds : holds% ordered := by
  intro l focus c os th s hr h
  have d := claimed th s hr
  have eq := (d.2 h.1).1
  have ready : wellFormed s.bid = true ∧ s.bid.socket = true ∧ ownsHeld s.previous s.bid = true := by
    have a := h.2
    change s.tx.admitted = true at a
    rw [eq] at a; simpa [batch] using a
  have targets : s.tx.targets = selectJobs c s.previous s.bid s.clock := by
    rw [eq]; simp [batch,ready]
  have valid := ready.1
  simp [wellFormed] at valid
  have pos : s.bid.slots > 0 := by grind
  have result := (selected c s.previous s.bid s.clock d.1 pos).2.2
  rw [← targets] at result
  exact result

theorem leaseEffect (c : Catalog) (m : Books) (j : Job) (b : Bid) (n t due : Int) (hf : wellFormed b = true) (hs : b.socket = true)
    (av : «Protocol::available» («Protocol::expire» j n) n = true)
    (free : («Protocol::expire» j n).latest.token = 0 ∨ («Protocol::expire» j n).latest.eid ∉ b.held) :
    let r := (batch c m b n t).msg
    let a := («Protocol::transact» j r n t due).latest
    a.owner = b.worker ∧ a.deadline = due ∧ a.release = .Live := by
  let v := «Protocol::expire» j n
  have nt : «Protocol::terminal» v.phase = false ∧ v.phase ≠ Status.Removed := by
    change «Protocol::available» v n = true at av
    simp [«Protocol::available»] at av
    rcases av with h|⟨h,_⟩ <;> simp [h,«Protocol::terminal»]
  have a : «Protocol::available» v n = true := av
  have f : v.latest.token = 0 ∨ v.latest.eid ∉ b.held := free
  simp [batch, «Protocol::request», «Protocol::transact», «Protocol::view», «Protocol::gate»,
    «Protocol::shaped», «Protocol::admin», «Protocol::touch», hf, hs, «Protocol::respond»,
    «Protocol::decision»,«Protocol::commit»,«Protocol::grant»,← show v = «Protocol::expire» j n from rfl,nt,a,f]

theorem awards_holds : holds% awards := by
  intro l focus c os th s hr hc
  have h := claimed th s hr
  obtain ⟨eq,out⟩ := h.2 hc
  have admission : s.tx.admitted = true ↔ wellFormed s.bid = true ∧ s.bid.socket = true ∧ ownsHeld s.previous s.bid = true := by rw [eq]; simp [batch]
  by_cases ok : s.tx.admitted = true
  · obtain ⟨formed,socket,owned⟩ := admission.mp ok
    have pos : s.bid.slots > 0 := by have hf := formed; simp [wellFormed] at hf; grind
    have targets : s.tx.targets = selectJobs c s.previous s.bid s.clock := by rw [eq]; simp [batch,formed,socket,owned]
    have selection := selected c s.previous s.bid s.clock h.1 pos
    refine ⟨⟨⟨admission,fun bad => (bad ok).elim⟩, fun _ => targets ▸ selection.2.1⟩,?_⟩
    intro i mem
    change i ∈ s.tx.targets at mem
    have e := selection.1 i (targets ▸ mem)
    simp [eligible,Quint.Set.filter] at e
    obtain ⟨⟨⟨av,tags⟩,fit⟩,key,free⟩ := e
    have key : i ∈ Quint.Map.keys c := by simpa using key
    have avail := leaseEffect c s.previous (Quint.Map.get s.previous i) s.bid s.clock (tokenFor s.tx i) (s.clock+l) formed socket av free
    have same := free
    unfold «Protocol::expire» at same
    have old : (Quint.Map.get s.previous i).latest.token = 0 ∨ (Quint.Map.get s.previous i).latest.eid ∉ s.bid.held := by
      repeat' split at same
      all_goals exact same
    have msg : s.tx.msg = (batch c s.previous s.bid s.clock (tokenFor s.tx i)).msg := by rw [eq]; rfl
    have clock : s.tx.atTime = s.clock := by rw [eq]; rfl
    have row : Quint.Map.get s.books i = «Protocol::transact» (Quint.Map.get s.previous i) s.tx.msg s.clock (tokenFor s.tx i) (s.clock+l) := by
      rw [out,applyAll,Quint.Map.get_mapBy _ key]; simp [affected,ok,mem,clock]
    rw [← msg] at avail
    exact ⟨⟨⟨⟨⟨⟨key,fit⟩,tags⟩,old⟩,row ▸ avail.1⟩,row ▸ avail.2.1⟩,row ▸ avail.2.2⟩
  · have empty : s.tx.targets = Quint.Set.ofList [] := by rw [eq]; simp [batch,not_congr admission |>.mp ok]
    refine ⟨⟨⟨admission,fun _ => empty⟩,fun h => (ok h).elim⟩,?_⟩
    intro i mem
    change i ∈ s.tx.targets at mem
    simp [empty] at mem

theorem headAward_holds : holds% headAward := by
  intro l focus c os th s hr h
  obtain ⟨⟨claim,_⟩,i,mem,good⟩ := h
  have award := ordered_holds l focus c os th s hr claim i mem
  refine ⟨claim.1,i,mem,good,award.mpr ?_⟩
  change opportunityFor c s.previous s.bid s.clock i = true at good
  simp [opportunityFor] at good
  have no (k : Int) (hk : k ∈ eligible c s.previous s.bid s.clock) : ahead c (tag s.bid.tags "role") k i ≠ true := by
    intro earlier
    have inSet : k ∈ rankedBefore c (tag s.bid.tags "role") (eligible c s.previous s.bid s.clock) i := by
      simp [rankedBefore,Quint.Set.filter,hk,earlier]
    simp [good.2] at inSet
  have sub := claimed th s hr
  have eq := (sub.2 claim.1).1
  have ad := claim.2
  change s.tx.admitted = true at ad
  rw [eq] at ad
  simp [batch] at ad
  have targets : s.tx.targets = selectJobs c s.previous s.bid s.clock := by rw [eq]; simp [batch,ad]
  have pos : s.bid.slots > 0 := by have hf := ad.1; simp [wellFormed] at hf; grind
  have none : rankedBefore c (tag s.bid.tags "role") s.tx.targets i = Quint.Set.ofList [] := by
    apply Std.ExtTreeSet.ext_mem; intro k
    simp [rankedBefore,Quint.Set.filter,targets]
    exact fun hk => Bool.eq_false_iff.mpr (no k ((selected _ _ _ _ sub.1 pos).1 _ hk))
  change fitsPrefix c (tag s.bid.tags "role") (eligible c s.previous s.bid s.clock) s.tx.targets s.bid.slots i = true
  have z : weightOf c (Quint.Set.ofList []) = 0 := rfl
  simp [fitsPrefix,none,z,good.1]; grind

#print axioms headAward_holds

theorem headDecision_holds : holds% headDecision := by
  intro l focus c os th s hr i hi h
  simp [headClaim,atHead] at h
  obtain ⟨⟨⟨⟨⟨hc,ad⟩,_⟩,role⟩,mem⟩,first⟩ := h
  let p := eligible c s.previous s.bid s.clock
  let r := tag s.bid.tags "role"
  change i ∈ p at mem
  change s.tx.msg.op = .Claim at hc
  change s.tx.admitted = true at ad
  change "light" ∉ r at role
  have notEarlier (k : Int) (hk : k ∈ p) : ¬ Before c r k i := by
    intro earlier
    have inSet : k ∈ rankedBefore c r p i := by
      unfold Before at earlier
      simp [rankedBefore,Quint.Set.filter,hk,earlier]
    change rankedBefore c r p i = Quint.Set.ofList [] at first
    simp [first] at inSet
  have sub := claimed th s hr
  have eq := (sub.2 hc).1
  have admitted := ad
  rw [eq] at admitted
  simp [batch] at admitted
  have targets : s.tx.targets = selectJobs c s.previous s.bid s.clock := by rw [eq]; simp [batch,admitted]
  have positive : s.bid.slots > 0 := by have hf := admitted.1; simp [wellFormed] at hf; grind
  have subset (k : Int) (hk : k ∈ s.tx.targets) : k ∈ p :=
    (selected _ _ _ _ sub.1 positive).1 k (targets ▸ hk)
  have orders := ordered_holds l focus c os th s hr ⟨hc,ad⟩
  have none : rankedBefore c r s.tx.targets i = Quint.Set.ofList [] := by
    apply Std.ExtTreeSet.ext_mem; intro k
    simp [rankedBefore,Quint.Set.filter]
    exact fun hk => Bool.eq_false_iff.mpr (notEarlier k (subset k hk))
  have fitting : fitsPrefix c r p s.tx.targets s.bid.slots i = true ↔
      (Quint.Map.get c i).weight ≤ s.bid.slots := by
    have z : weightOf c (Quint.Set.ofList []) = 0 := rfl
    simp [fitsPrefix,none,z,Before] at notEarlier ⊢
    grind
  refine ⟨fun room => (orders i mem).mpr (fitting.mpr room),?_⟩
  intro room
  have lost : i ∉ s.tx.targets := fun won => room (fitting.mp ((orders i mem).mp won))
  have empty : s.tx.targets = Quint.Set.ofList [] := by
    apply Std.ExtTreeSet.ext_mem
    intro k
    simp
    intro hk
    have kp := subset k hk
    have before := (totalOrder (c:=c) (r:=r) k i).resolve_left (notEarlier k kp) |>.resolve_left
      (fun eq => lost (eq ▸ hk))
    have winner : fitsPrefix c r p s.tx.targets s.bid.slots k = true := (orders k kp).mp hk
    simp [fitsPrefix,role] at winner
    exact lost ((winner.1 i mem).resolve_left (by unfold Before at before; simp [before]))
  exact empty

theorem releasedSlotsProgress_holds : holds_temporal% releasedSlotsProgress := by
  intro l focus c os th ha e hi hn fair start watching
  obtain ⟨k,head,room⟩ := fair start watching
  have reach := Quint.Obligation.reachable_of_behavior (sys := relationalTransitionSystem l focus c os)
    (th := th) (e := e) ha hi hn (0+start+k)
  have worker := head.2
  simp [headClaim,atHead,-Nat.zero_add] at worker
  have who : (e (0+start+k)).bid.worker = focus.worker := worker.1.1.1.2
  have decision := headDecision_holds l focus c os th _ reach focus.job head.1 (by
    change headClaim _ (e (0+start+k)).bid.worker th (e (0+start+k)) = true
    rw [who]; exact head.2)
  exact ⟨k,head,decision.1 room⟩

theorem heavyProgress_holds : holds_temporal% heavyProgress := by
  intro l focus c os th ha e hi hn fair i blocked
  obtain ⟨j,win⟩ := releasedSlotsProgress_holds l focus c os th ha e hi hn fair i blocked.1
  have hr := Quint.Obligation.reachable_of_behavior (sys := relationalTransitionSystem l focus c os)
    (th := th) (e := e) ha hi hn (0+i+j)
  refine ⟨j,?_⟩
  have head := win.1.2
  simp [headClaim,atHead,-Nat.zero_add] at head
  have grant := (awards_holds l focus c os th _ hr head.1.1.1.1.1).2 focus.job win.2
  exact ⟨⟨win,grant.1.1.2.trans head.1.1.1.2⟩,grant.2⟩
#print axioms heavyProgress_holds
#print axioms selected
#print axioms ordered_holds
#print axioms awards_holds
#print axioms headDecision_holds
#print axioms releasedSlotsProgress_holds
end Dispatch
