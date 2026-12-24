import Quint
import Local
import Accounting
quint_module "Ledger.qnt"
#gen_steps

variable {ws : Quint.Set Int} {l : Int} {rs : Quint.Set Request} {source target : Int}
def inv (_ : Theory target source ws l rs) (s : State (FieldAbstractType target source ws l rs)) : Prop :=
  Safe s.job ∧ («Protocol::terminal» s.before.phase = true → s.job = s.before)

theorem reachableSafe (th : Theory target source ws l rs) (s : State (FieldAbstractType target source ws l rs))
    (hr : (relationalTransitionSystem target source ws l rs).reachable th s) : inv th s := by
  apply reachable_induction inv _ _ th s hr
  · intro _ _ _ hi
    cases hi
    simp [inv, Safe, initialJob,«Protocol::fresh», «Protocol::emptyAttempt»]
  · intro _ _ _ _ h step
    cases step with
    | tick => exact ⟨h.1, fun _ => rfl⟩
    | call => exact transactionSafe _ _ _ _ _ h.1

theorem oneUnreleased_holds : holds% oneUnreleased := by
  intro _ _ _ _ _ th s hr
  exact atMostOne s.job (fun a => decide (a.release = Release.Live))
    (by simp; exact fun _ h => Or.inl h) (reachableSafe th s hr).1

theorem oneActive_holds : holds% oneActive := by
  intro _ _ _ _ _ th s hr
  exact atMostOne s.job (fun a => «Protocol::active» a s.now)
    (by simp [«Protocol::active»]; intros; left; assumption) (reachableSafe th s hr).1

theorem oneSettlement_holds : holds% oneSettlement := by
  intro _ _ _ _ _ th s hr
  exact (reachableSafe th s hr).1.2.1

theorem irreversible_holds : holds% irreversible := by
  intro _ _ _ _ _ th s hr
  exact (reachableSafe th s hr).2

theorem oneRecorded_holds : holds% oneRecorded := by
  intro _ _ _ _ _ th s hr
  exact atMostOne s.job (fun a => a.result) (fun _ h => Or.inr h) (reachableSafe th s hr).1

theorem questionEnds_holds : holds% questionEnds := by
  intro _ _ _ _ _ th s hr
  change s.job.latest.result = true ∧ s.job.latest.reason = .InputRequired →
    (s.job.phase = .Ended .InputRequired ∧ s.job.latest.release = .Finished) ∧ s.job.comment = true
  rintro ⟨hr', hq⟩
  obtain ⟨e, f, c⟩ := (reachableSafe th s hr).1.2.2.2 hr'
  exact ⟨⟨by rw [e, hq], f⟩, c hq⟩

set_option maxHeartbeats 1500000
def refused (c : String) :=
  ((((c = "stale_lease" ∨ c = "lease_expired") ∨ c = "bad_request") ∨
      c = "bad_terminal") ∨ c = "no_such_execution") ∨ c = "not_connected"

def keeps (a : Decision) := refused a.code → a.change = .Keep

theorem keepIf {c : Prop} [Decidable c] {x y : Decision}
    (hx : keeps x) (hy : keeps y) : keeps (if c then x else y) := by
  split <;> assumption

theorem keepRefused (j : Job) (r : Request) (n : Int) :
    keeps («Protocol::respond» j r n) := by
  simp [«Protocol::respond»]
  repeat' apply keepIf
  all_goals simp [keeps, refused, «Protocol::decision»]
  all_goals split <;> simp

#print axioms keepIf

theorem refusalView (j : Job) (r : Request) (n t due : Int)
    (h : refused («Protocol::respond» («Protocol::view» j r n) r n).code) :
    «Protocol::transact» j r n t due = refusalState j r n due := by
  have e := keepRefused _ _ _ h
  simp only [«Protocol::transact», e, «Protocol::commit», ite_self]
  by_cases g : «Protocol::gate» j r = "pass"
  · by_cases live : j.latest.release = Release.Live
    · by_cases early : n < j.latest.deadline
      · simp [«Protocol::view», «Protocol::expire», «Protocol::touch», «Protocol::active»,
          refusalState, g, live, early, Int.not_le.mpr early, and_assoc, and_comm, eq_comm (a := r.token)]
      · have late := Int.le_of_not_gt early
        simp [«Protocol::view», «Protocol::expire», refusalState, g, live, early, late]
        repeat' split
        all_goals simp [«Protocol::touch», «Protocol::active», «Protocol::abortJob», early] <;> grind
    · simp [«Protocol::view», «Protocol::expire», «Protocol::touch», «Protocol::active»,
        refusalState, g, live]
  · simp [«Protocol::view», «Protocol::touch», refusalState, g]

def fence (_ : Theory target source ws l rs) (s : State (FieldAbstractType target source ws l rs)) :=
  refused s.answer.code →
    s.job = refusalState s.before s.asked s.now (s.now + l)

theorem refusalFence_holds : holds% refusalFence := by
  intro _ _ _ _ _ th s hr
  apply reachable_induction fence _ _ th s hr
  · intro _ _ _ hi
    cases hi
    simp [fence, refused, «Protocol::decision»]
  · intro _ _ _ _ _ step
    cases step with
    | tick => simp [fence, refused, «Protocol::decision»]
    | call =>
      intro h
      dsimp only at h ⊢
      exact refusalView _ _ _ _ _ h

def notConfirm (d : Decision) := d.change ≠ Change.Confirm

theorem notConfirmIf {c : Prop} [Decidable c] {x y : Decision}
    (hx : notConfirm x) (hy : notConfirm y) : notConfirm (if c then x else y) := by
  split <;> assumption

theorem confirmDecision (j : Job) (r : Request) (n : Int)
    (h : («Protocol::respond» j r n).change = .Confirm) :
    r.op = .Published ∧ j.phase = .Publishing := by
  apply Classical.byContradiction
  intro hn
  suffices hs : notConfirm («Protocol::respond» j r n) from hs h
  by_cases hp : r.op = Op.Published
  · have hj : j.phase ≠ Status.Publishing := fun he => hn ⟨hp,he⟩
    simp [«Protocol::respond», hp, hj]
    repeat' apply notConfirmIf
    all_goals simp [notConfirm, «Protocol::decision»]
  · simp [«Protocol::respond», hp]
    repeat' apply notConfirmIf
    all_goals simp [notConfirm, «Protocol::decision»]

theorem confirmStep (j : Job) (r : Request) (n t due : Int) :
    let out := «Protocol::transact» j r n t due
    out.latest.published ≠ «Protocol::unpublished» ∧ out.latest.published ≠ j.latest.published →
      (r.op = .Published ∧ out.phase = .Publishing) ∧ out.settlements = j.settlements := by
  let v := «Protocol::view» j r n
  let u := «Protocol::touch» v r n due
  have hv : v.latest.published = j.latest.published ∧ v.settlements = j.settlements := by
    unfold v «Protocol::view» «Protocol::expire»
    repeat' split
    all_goals simp [«Protocol::abortJob»]
  have hu : u.latest.published = j.latest.published ∧ u.settlements = j.settlements ∧ u.phase = v.phase := by
    unfold u «Protocol::touch»
    split <;> exact ⟨hv.1,hv.2,rfl⟩
  dsimp only [«Protocol::transact»]
  generalize he : («Protocol::respond» («Protocol::view» j r n) r n).change = e
  change ((«Protocol::commit» u r e t due).latest.published ≠ «Protocol::unpublished» ∧
    («Protocol::commit» u r e t due).latest.published ≠ j.latest.published) → _
  by_cases ht : «Protocol::terminal» u.phase = true
  · simp [«Protocol::commit», ht, hu.1]
  change _ → (r.op = .Published ∧ («Protocol::commit» u r e t due).phase = .Publishing) ∧
    («Protocol::commit» u r e t due).settlements = j.settlements
  cases e <;> simp [«Protocol::commit», ht, hu.1, «Protocol::grant», «Protocol::abortJob», «Protocol::emptyAttempt»]
  case Allocate => grind
  intros
  exact ⟨⟨(confirmDecision _ _ _ he).1, hu.2.2.trans (confirmDecision _ _ _ he).2⟩, hu.2.1⟩

def confirms (_ : Theory target source ws l rs) (s : State (FieldAbstractType target source ws l rs)) :=
  s.job.latest.published ≠ «Protocol::unpublished» ∧ s.job.latest.published ≠ s.before.latest.published →
    (s.asked.op = .Published ∧ s.job.phase = .Publishing) ∧
      s.job.settlements = s.before.settlements

theorem confirmationOnly_holds : holds% confirmationOnly := by
  intro _ _ _ _ _ th s hr
  apply reachable_induction confirms _ _ th s hr
  · intro _ _ _ hi
    cases hi
    simp [confirms]
  · intro _ _ _ _ _ step
    cases step with
    | tick => simp [confirms]
    | call => exact confirmStep _ _ _ _ _

def notPush (d : Decision) := d.change ≠ Change.PushRecord

theorem notPushIf {c : Prop} [Decidable c] {x y : Decision}
    (hx : notPush x) (hy : notPush y) : notPush (if c then x else y) := by
  split <;> assumption

theorem pushDecision (j : Job) (r : Request) (n : Int)
    (h : («Protocol::respond» j r n).change = .PushRecord) :
    r.op = .Pushed ∧ j.phase = .Publishing := by
  apply Classical.byContradiction
  intro hn
  suffices hs : notPush («Protocol::respond» j r n) from hs h
  by_cases hp : r.op = Op.Pushed
  · have hj : j.phase ≠ Status.Publishing := fun he => hn ⟨hp,he⟩
    simp [«Protocol::respond», hp, hj]
    repeat' apply notPushIf
    all_goals simp [notPush, «Protocol::decision»]
  · simp [«Protocol::respond», hp]
    repeat' apply notPushIf
    all_goals simp [notPush, «Protocol::decision»]

theorem pushStep (j : Job) (r : Request) (n t due : Int) :
    let out := «Protocol::transact» j r n t due
    out.latest.pushed ≠ «Protocol::unpublished» ∧ out.latest.pushed ≠ j.latest.pushed →
      (r.op = .Pushed ∧ out.phase = .Publishing) ∧ out.settlements = j.settlements := by
  let v := «Protocol::view» j r n
  let u := «Protocol::touch» v r n due
  have hv : v.latest.pushed = j.latest.pushed ∧ v.settlements = j.settlements := by
    unfold v «Protocol::view» «Protocol::expire»
    repeat' split
    all_goals simp [«Protocol::abortJob»]
  have hu : u.latest.pushed = j.latest.pushed ∧ u.settlements = j.settlements ∧ u.phase = v.phase := by
    unfold u «Protocol::touch»
    split <;> exact ⟨hv.1,hv.2,rfl⟩
  dsimp only [«Protocol::transact»]
  generalize he : («Protocol::respond» («Protocol::view» j r n) r n).change = e
  change ((«Protocol::commit» u r e t due).latest.pushed ≠ «Protocol::unpublished» ∧
    («Protocol::commit» u r e t due).latest.pushed ≠ j.latest.pushed) → _
  by_cases ht : «Protocol::terminal» u.phase = true
  · simp [«Protocol::commit», ht, hu.1]
  change _ → (r.op = .Pushed ∧ («Protocol::commit» u r e t due).phase = .Publishing) ∧
    («Protocol::commit» u r e t due).settlements = j.settlements
  cases e <;> simp [«Protocol::commit», ht, hu.1, «Protocol::grant», «Protocol::abortJob», «Protocol::emptyAttempt»]
  case Allocate => grind
  intros
  exact ⟨⟨(pushDecision _ _ _ he).1, hu.2.2.trans (pushDecision _ _ _ he).2⟩, hu.2.1⟩

def pushs (_ : Theory target source ws l rs) (s : State (FieldAbstractType target source ws l rs)) :=
  s.job.latest.pushed ≠ «Protocol::unpublished» ∧ s.job.latest.pushed ≠ s.before.latest.pushed →
    (s.asked.op = .Pushed ∧ s.job.phase = .Publishing) ∧
      s.job.settlements = s.before.settlements

theorem pushRecordOnly_holds : holds% pushRecordOnly := by
  intro _ _ _ _ _ th s hr
  apply reachable_induction pushs _ _ th s hr
  · intro _ _ _ hi
    cases hi
    simp [pushs]
  · intro _ _ _ _ _ step
    cases step with
    | tick => simp [pushs]
    | call => exact pushStep _ _ _ _ _

def auth (j : Job) (r : Request) : Prop :=
  ((r.worker = j.latest.owner ∧ r.eid = j.latest.eid) ∧ r.token = j.latest.token) ∧ r.socket = true

theorem authorized (j : Job) (r : Request) (g : «Protocol::gate» j r = "pass")
    (t : r.token = j.latest.token) (p : «Protocol::report» r.op = true) : auth j r := by
  simp [«Protocol::report»] at p
  rcases p with ((((h|h)|h)|h)|h) <;>
    simp [auth, «Protocol::gate», «Protocol::admin», «Protocol::owns», «Protocol::addresses», t, h] at g ⊢ <;> grind

def passive (d : Decision) := d.change ≠ Change.Allocate ∧ d.change ≠ Change.Begin ∧
  d.change ≠ Change.Record ∧ d.change ≠ Change.PushRecord ∧ d.change ≠ Change.Confirm ∧ d.change ≠ Change.Settle

theorem passiveIf {c : Prop} [Decidable c] {x y : Decision}
    (hx : passive x) (hy : passive y) : passive (if c then x else y) := by
  split <;> assumption

theorem admission (j : Job) (r : Request) (n : Int) (hc : r.op ≠ Op.Claim)
    (h : ¬ passive («Protocol::respond» j r n)) : auth j r ∧ «Protocol::active» j.latest n = true := by
  have g : «Protocol::gate» j r = "pass" := by
    apply Classical.byContradiction
    intro bad
    exact h (by simp [«Protocol::respond», bad, passive, «Protocol::decision»])
  have p : «Protocol::report» r.op = true := by
    apply Classical.byContradiction
    intro bad
    apply h
    cases he : r.op <;> simp [he, «Protocol::report»] at bad hc
    all_goals (simp [«Protocol::respond», he]; repeat' apply passiveIf)
    all_goals simp [passive, «Protocol::decision»]
  have tm : r.token = j.latest.token ∧ (j.latest.release = Release.Live ∧ n < j.latest.deadline) := by
    apply Classical.byContradiction
    intro bad
    apply h
    simp [«Protocol::report»] at p
    rcases p with ((((hp|hp)|hp)|hp)|hp) <;>
      simp [«Protocol::respond», hp, passive, «Protocol::decision»] <;>
      repeat' split
    all_goals simp <;> grind
  exact ⟨authorized _ _ g tm.1 p, by simp [«Protocol::active», tm.2.1, tm.2.2]⟩

def fields (j : Job) := (j.latest.started,j.latest.publishing,j.latest.pushed,j.latest.published,j.settlements)

theorem holderStep (j : Job) (r : Request) (n t due : Int) (hc : r.op ≠ Op.Claim)
    (changed : fields («Protocol::transact» j r n t due) ≠ fields j) :
    auth j r ∧ «Protocol::active» j.latest n = true := by
  let v := «Protocol::view» j r n
  let u := «Protocol::touch» v r n due
  have same : fields v = fields j ∧ (auth v r → auth j r) ∧
      («Protocol::active» v.latest n = true → «Protocol::active» j.latest n = true) := by
    unfold v «Protocol::view» «Protocol::expire»
    repeat' split
    all_goals simp [fields, auth, «Protocol::active», «Protocol::abortJob»]
  have hu : fields u = fields j := by
    unfold u «Protocol::touch»
    split <;> exact same.1
  have hn : ¬passive («Protocol::respond» v r n) := by
    intro hp
    apply changed
    change fields («Protocol::commit» u r («Protocol::respond» v r n).change t due) = fields j
    generalize hx : «Protocol::respond» v r n = d at *
    unfold passive at hp
    unfold «Protocol::commit»
    split
    · exact hu
    cases he : d.change <;> simp [he] at hp <;> exact hu
  have ha := admission v r n hc hn
  exact ⟨same.2.1 ha.1, same.2.2 ha.2⟩

def holder (_ : Theory target source ws l rs) (s : State (FieldAbstractType target source ws l rs)) :=
  fields s.job ≠ fields s.before → s.asked.op ≠ Op.Claim → auth s.before s.asked ∧ «Protocol::active» s.before.latest s.now = true

theorem holderWrites_holds : holds% holderWrites := by
  intro _ _ _ _ _ th s hr
  have hs : holder th s := by
    apply reachable_induction holder _ _ th s hr
    · intro _ _ _ h; cases h; simp [holder]
    · intro _ _ _ _ _ step
      cases step with
      | tick => simp [holder]
      | call => exact fun h c => holderStep _ _ _ _ _ c h
  rintro ⟨changed,hc⟩
  apply hs _ hc
  change ((((s.job.latest.started ≠ s.before.latest.started ∨
    s.job.latest.publishing ≠ s.before.latest.publishing) ∨
    s.job.latest.pushed ≠ s.before.latest.pushed) ∨
    s.job.latest.published ≠ s.before.latest.published) ∨ s.job.settlements > s.before.settlements) at changed
  simp [fields]
  clear hr hs
  grind

theorem replayAuth (j : Job) (r : Request) (n : Int)
    (ok : («Protocol::respond» j r n).code = "ok") (p : «Protocol::report» r.op = true) : auth j r := by
  have g : «Protocol::gate» j r = "pass" := by
    apply Classical.byContradiction
    intro bad
    simp [«Protocol::respond», bad, «Protocol::decision»] at ok
    unfold «Protocol::gate» at ok
    repeat' split at ok
    all_goals contradiction
  apply authorized j r g _ p
  apply Classical.byContradiction
  intro bad
  simp [«Protocol::report»] at p
  have ne := Ne.symm bad
  rcases p with ((((hp|hp)|hp)|hp)|hp) <;> simp [«Protocol::respond», bad, ne, g, hp, «Protocol::decision»] at ok
  all_goals split at ok <;> contradiction

def replay (_ : Theory target source ws l rs) (s : State (FieldAbstractType target source ws l rs)) :=
  (s.answer.code = "ok" ∧ s.before.latest.result = true) ∧ «Protocol::report» s.asked.op = true →
    (s.job = s.before ∧ s.asked.worker = s.before.latest.owner) ∧ s.asked.eid = s.before.latest.eid

theorem replaySafe_holds : holds% replaySafe := by
  intro _ _ _ _ _ th s hr
  have invBoth : inv th s ∧ replay th s := by
    apply reachable_induction (fun th s => inv th s ∧ replay th s) _ _ th s hr
    · intro _ _ _ h; cases h
      simp [inv, replay, Safe, initialJob,«Protocol::fresh», «Protocol::emptyAttempt»]
    · intro _ x _ _ h step
      cases step with
      | tick => exact ⟨⟨h.1.1,fun _ => rfl⟩,by simp [replay,«Protocol::decision»]⟩
      | call =>
        constructor
        · exact transactionSafe _ _ _ _ _ h.1.1
        rintro ⟨⟨ok,res⟩,p⟩
        have ht : «Protocol::terminal» x.job.phase = true := by rw [(h.1.1.2.2.2 res).1]; rfl
        dsimp only at ok
        rw [(viewSafe _ _ _ h.1.1).2 ht] at ok
        have a := (replayAuth _ _ _ ok p).1.1
        exact ⟨⟨(transactionSafe _ _ _ _ _ h.1.1).2 ht,a.1⟩,a.2⟩
  exact invBoth.2

def accounts (_ : Theory target source ws l rs) (s : State (FieldAbstractType target source ws l rs)) := Accounted s.job

theorem account (th : Theory target source ws l rs) (s : State (FieldAbstractType target source ws l rs))
    (hr : (relationalTransitionSystem target source ws l rs).reachable th s) : accounts th s := by
  apply reachable_induction accounts _ _ th s hr
  · intro _ _ _ hi; cases hi; simp [accounts,Accounted,initialJob,«Protocol::fresh»,«Protocol::emptyAttempt»]
  · intro _ _ _ _ h step
    cases step with
    | tick => exact h
    | call => exact accountedStep _ _ _ _ h

theorem counted_holds : holds% counted := by
  intro _ _ _ _ _ th s hr
  have h := (reachableSafe th s hr).1
  have a : Accounted s.job := account th s hr
  have z : s.job.prior.filter (fun x => x.result) = [] := by
    apply List.filter_eq_nil_iff.mpr
    intro x hx
    simp [(h.1 x hx).2]
  change Quint.List.length (Quint.List.select («Protocol::rows» s.job) (fun x => x.result)) = s.job.settlements
  rw [a.2.2.2.2]
  cases he : s.job.latest.result
  · unfold «Protocol::rows»
    split <;> simp [Quint.List.length, Quint.List.select, z, he]
  · have pos := (a.2.2.2.1 he).1
    have ne : s.job.latest.token ≠ 0 := by omega
    simp [«Protocol::rows»,Quint.List.length, Quint.List.select, z, he, ne]

theorem fixedGate (j : Job) (r : Request) (n : Int) :
    «Protocol::gate» («Protocol::view» j r n) r = «Protocol::gate» j r := by
  have address (a b : Job) (src : a.source = b.source) (ph : (a.phase = .Publishing ↔ b.phase = .Publishing))
      (prior : a.prior = b.prior) (tok : a.latest.token = b.latest.token) (own : a.latest.owner = b.latest.owner)
      (id : a.latest.eid = b.latest.eid) (recov : a.latest.recovery = b.latest.recovery) :
      «Protocol::gate» a r = «Protocol::gate» b r := by
    have old (x : Attempt) : «Protocol::addresses» a x r = «Protocol::addresses» b x r := by
      simp [«Protocol::addresses»,src,ph]
    have latest : «Protocol::addresses» a a.latest r = «Protocol::addresses» b b.latest r := by
      simp [«Protocol::addresses»,src,ph,tok,own,id,recov]
    have ownership : «Protocol::owns» a r = «Protocol::owns» b r := by
      by_cases ht : r.token = a.latest.token
      · simp [«Protocol::owns»,ht,tok,latest]
      have noA : «Protocol::addresses» a a.latest r = false := by simp [«Protocol::addresses»,Ne.symm ht]
      have noB : «Protocol::addresses» b b.latest r = false := latest ▸ noA
      have nb : r.token ≠ b.latest.token := tok ▸ ht
      simp [«Protocol::owns»,«Protocol::rows»,Quint.List.select,nb,prior,tok]
      rw [old] at noA
      split <;> simp [noA,noB,old]
    simp [«Protocol::gate»,ownership]
  unfold «Protocol::view» «Protocol::expire»
  repeat' split
  all_goals first | rfl | (apply address <;> simp [«Protocol::abortJob»] <;> grind)

def admitted (d : Decision) := d.code ≠ "not_connected" ∧ d.code ≠ "no_such_execution"
theorem admittedIf {c : Prop} [Decidable c] {x y : Decision}
    (hx : admitted x) (hy : admitted y) : admitted (if c then x else y) := by split <;> assumption
theorem admittedDecision (j : Job) (r : Request) (n : Int) (g : «Protocol::gate» j r = "pass") :
    admitted («Protocol::respond» j r n) := by
  simp [«Protocol::respond»,g]
  repeat' apply admittedIf
  all_goals simp [admitted,«Protocol::decision»]
  all_goals split <;> simp

def early (_ : Theory target source ws l rs) (s : State (FieldAbstractType target source ws l rs)) :=
  ((s.answer.code = "no_such_execution" ∨ s.answer.code = "not_connected") ∨
   (¬s.asked.valid = true ∧ ¬«Protocol::admin» s.asked.op = true)) → s.job = s.before

theorem earlyStep (j : Job) (r : Request) (n t due : Int) :
    let d := «Protocol::respond» («Protocol::view» j r n) r n
    ((d.code = "no_such_execution" ∨ d.code = "not_connected") ∨
     (¬r.valid = true ∧ ¬«Protocol::admin» r.op = true)) → «Protocol::transact» j r n t due = j := by
  intro d h
  by_cases g : «Protocol::gate» j r = "pass"
  · have a : admitted d := admittedDecision _ _ _ ((fixedGate j r n).trans g)
    rcases h with ((h|h)|⟨invalid,user⟩)
    · exact (a.2 h).elim
    · exact (a.1 h).elim
    · simp [«Protocol::gate»,«Protocol::shaped»,Bool.eq_false_iff.mpr invalid,Bool.eq_false_iff.mpr user] at g
  simp [«Protocol::transact»,«Protocol::view»,g,«Protocol::respond»,«Protocol::decision»,«Protocol::touch»,«Protocol::commit»]

theorem noEarlyExpiry_holds : holds% noEarlyExpiry := by
  intro _ _ _ _ _ th s hr
  apply reachable_induction early _ _ th s hr
  · intro _ _ _ hi; cases hi; simp [early]
  · intro _ _ _ _ _ step; cases step with
    | tick => simp [early]
    | call => exact earlyStep _ _ _ _ _

def cancels (_ : Theory target source ws l rs) (s : State (FieldAbstractType target source ws l rs)) :=
  ((s.before.phase = .Cancelling ∧ s.now ≥ s.before.latest.deadline) ∧ s.asked.op = .Inspect) ∧ s.answer.code = "ok" →
    (s.job.phase = .Ended .Cancelled ∧ s.job.latest.release = .Aborted) ∧ ¬s.job.settlements > s.before.settlements

theorem cancelExpiry_holds : holds% cancelExpiry := by
  intro _ _ _ _ _ th s hr
  have both : accounts th s ∧ cancels th s := by
    apply reachable_induction (fun th s => accounts th s ∧ cancels th s) _ _ th s hr
    · intro _ _ _ hi; cases hi; simp [accounts,Accounted,cancels,initialJob,«Protocol::fresh»,«Protocol::emptyAttempt»]
    · intro _ src _ _ h step
      cases step with
      | tick => exact ⟨h.1,by simp [cancels,«Protocol::decision»]⟩
      | call =>
        refine ⟨accountedStep _ _ _ _ h.1,?_⟩
        rintro ⟨⟨⟨phase,late⟩,op⟩,_⟩
        have live := h.1.2.2.1 (Or.inr (Or.inr phase))
        dsimp only at phase late op ⊢
        simp [«Protocol::transact»,«Protocol::view»,«Protocol::gate»,«Protocol::admin»,op,
          «Protocol::expire»,phase,live,Int.not_lt.mpr late,«Protocol::abortJob»,«Protocol::touch»,
          «Protocol::commit»,«Protocol::terminal»]
  exact both.2

def onlyRefresh (_ : Theory target source ws l rs) (s : State (FieldAbstractType target source ws l rs)) :=
  s.answer.code = "ok" ∧ ((s.asked.op = .Upload ∨ s.asked.op = .Read) ∨
    ((s.asked.op = .Start ∧ s.before.latest.started = true) ∧ ¬s.before.latest.result = true)) →
    s.job = { s.before with latest := { s.before.latest with deadline := s.now+l } }

theorem refresh (j : Job) (r : Request) (n t due : Int) (h : Accounted j)
    (ok : («Protocol::respond» («Protocol::view» j r n) r n).code = "ok")
    (op : (r.op = .Upload ∨ r.op = .Read) ∨ ((r.op = .Start ∧ j.latest.started = true) ∧ ¬j.latest.result = true)) :
    «Protocol::transact» j r n t due = { j with latest := { j.latest with deadline := due } } := by
  have g : «Protocol::gate» j r = "pass" := by
    apply Classical.byContradiction; intro bad
    simp [«Protocol::view»,bad,«Protocol::respond»,«Protocol::decision»] at ok
    unfold «Protocol::gate» at ok
    repeat' split at ok
    all_goals contradiction
  let v := «Protocol::view» j r n
  have hv : «Protocol::gate» v r = "pass" := (fixedGate _ _ _).trans g
  have res : v.latest.result = j.latest.result := by
    unfold v «Protocol::view» «Protocol::expire»; repeat' split
    all_goals rfl
  have legal : v.latest.token = r.token ∧ v.latest.release = Release.Live ∧ n < v.latest.deadline ∧
      («Protocol::respond» v r n).change = .Keep := by
    change («Protocol::respond» v r n).code = "ok" at ok
    have start : v.latest.started = j.latest.started := by
      unfold v «Protocol::view» «Protocol::expire»; repeat' split
      all_goals rfl
    rcases op with ((x|x)|⟨⟨x,b⟩,k⟩) <;>
      simp [«Protocol::respond», «Protocol::decision», «Protocol::report»,x,hv,start,res] at ok ⊢ <;> grind
  have eq : v = j := by
    have active := legal.2.2.1
    unfold v «Protocol::view» «Protocol::expire» at active ⊢
    repeat' split
    all_goals simp_all [«Protocol::abortJob»] <;> grind
  rw [eq] at legal
  have nt := (h.2.1 legal.2.1).2
  have vj : «Protocol::view» j r n = j := eq
  rcases op with ((x|x)|⟨⟨x,_⟩,_⟩) <;>
    simp only [«Protocol::transact»,vj,legal.2.2.2,«Protocol::commit»,ite_self] <;>
    simp [«Protocol::touch»,«Protocol::active»,g,legal.1,legal.2.1,legal.2.2.1,nt,«Protocol::admin»,x] <;> grind

theorem renewOnly_holds : holds% renewOnly := by
  intro _ _ _ _ _ th s hr
  have both : accounts th s ∧ onlyRefresh th s := by
    apply reachable_induction (fun th s => accounts th s ∧ onlyRefresh th s) _ _ th s hr
    · intro _ _ _ hi; cases hi; simp [accounts,Accounted,onlyRefresh,«Protocol::decision»,initialJob,«Protocol::fresh»,«Protocol::emptyAttempt»]
    · intro _ _ _ _ h step; cases step with
      | tick => exact ⟨h.1,by simp [onlyRefresh,«Protocol::decision»]⟩
      | call => exact ⟨accountedStep _ _ _ _ h.1,fun p => refresh _ _ _ _ _ h.1 p.1 p.2⟩
  exact both.2

theorem noWinIf {p : Prop} [Decidable p] {x y : Decision}
    (hx : x.change ≠ .Settle) (hy : y.change ≠ .Settle) : (if p then x else y).change ≠ .Settle := by split <;> assumption

theorem winDecision (j : Job) (r : Request) (n : Int)
    (h : («Protocol::respond» j r n).change = .Settle) (ok : «Protocol::success» r.outcome = true) :
    j.phase = .Publishing ∧ r.stored = true ∧ r.op = .Finish ∧ r.data.origin = («Protocol::handoff» j.latest).origin ∧
    «Protocol::recorded» j r.data = true := by
  by_cases op : r.op = Op.Finish
  · simp [«Protocol::respond»,op,ok,«Protocol::decision»,«Protocol::consistent»] at h
    grind
  · have no : («Protocol::respond» j r n).change ≠ .Settle := by
      simp [«Protocol::respond»,op,«Protocol::decision»]
      repeat' apply noWinIf
      all_goals simp
    contradiction

theorem won (j : Job) (r : Request) (n t due : Int)
    (increase : («Protocol::transact» j r n t due).settlements > j.settlements)
    (ok : «Protocol::success» r.outcome = true) :
    j.phase = .Publishing ∧ r.stored = true ∧ r.op = .Finish ∧
    («Protocol::transact» j r n t due).finalData = r.data ∧ r.data.origin = («Protocol::handoff» j.latest).origin ∧
    «Protocol::recorded» j r.data = true := by
  let v := «Protocol::view» j r n
  let u := «Protocol::touch» v r n due
  have hv : v.settlements = j.settlements ∧ (v.phase = .Publishing → j.phase = .Publishing) := by
    unfold v «Protocol::view» «Protocol::expire»
    repeat' split
    all_goals simp [«Protocol::abortJob»]
  have hu : u.settlements = j.settlements := by unfold u «Protocol::touch»; split <;> exact hv.1
  change («Protocol::commit» u r («Protocol::respond» v r n).change t due).settlements > j.settlements at increase
  change _ ∧ _ ∧ _ ∧ («Protocol::commit» u r («Protocol::respond» v r n).change t due).finalData = _ ∧ _
  have rule := winDecision v r n
  generalize he : («Protocol::respond» v r n).change = d at increase rule ⊢
  by_cases ht : «Protocol::terminal» u.phase = true
  · simp [«Protocol::commit»,ht,hu] at increase
  cases d <;> simp [«Protocol::commit»,ht,«Protocol::grant»,«Protocol::abortJob»,hu] at increase ⊢
  have ready := rule rfl ok
  have phase := hv.2 ready.1
  have eq : v = j := by
    simp [v,«Protocol::view»,«Protocol::expire»,phase]
  exact ⟨phase,ready.2.1,ready.2.2.1,by simpa [eq] using ready.2.2.2⟩

def successful (_ : Theory target source ws l rs) (s : State (FieldAbstractType target source ws l rs)) :=
  s.job.settlements > s.before.settlements ∧ «Protocol::success» s.asked.outcome = true →
    (s.before.phase = Status.Publishing ∧ s.job.finalData.origin ∈ s.objects) ∧ «Protocol::recorded» s.before s.job.finalData = true

theorem successRequiresPublication_holds : holds% successRequiresPublication := by
  intro _ _ _ _ _ th s hr
  apply reachable_induction successful _ _ th s hr
  · intro _ _ _ hi; cases hi; simp [successful]
  · intro _ _ _ _ _ step
    cases step with
    | tick => simp [successful]
    | call =>
      rintro ⟨increase,ok⟩
      dsimp only at increase ok ⊢
      obtain ⟨phase,stored,op,data,origin,started⟩ := won _ _ _ _ _ increase ok
      rw [data]
      simp [op]
      rw [origin]
      exact ⟨⟨phase,stored⟩,started⟩
#print axioms successRequiresPublication_holds
#print axioms holderWrites_holds
#print axioms replaySafe_holds
#print axioms confirmationOnly_holds
#print axioms pushRecordOnly_holds

#print axioms keepRefused
#print axioms refusalView
#print axioms reachableSafe
#print axioms oneUnreleased_holds
#print axioms oneActive_holds
#print axioms oneSettlement_holds
#print axioms irreversible_holds
#print axioms questionEnds_holds
#print axioms oneRecorded_holds
#print axioms refusalFence_holds
#print axioms counted_holds
#print axioms noEarlyExpiry_holds
#print axioms renewOnly_holds
#print axioms cancelExpiry_holds
end Ledger
