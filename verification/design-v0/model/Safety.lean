import Quint
import Local
quint_module "Ledger.qnt"
#gen_steps

variable {ws : Quint.Set Int} {l : Int} {rs : Quint.Set Request}
def inv (_ : Theory ws l rs) (s : State (FieldAbstractType ws l rs)) : Prop :=
  Safe s.job ∧ («Protocol::terminal» s.before.phase = true → s.job = s.before)

theorem reachableSafe (th : Theory ws l rs) (s : State (FieldAbstractType ws l rs))
    (hr : (relationalTransitionSystem ws l rs).reachable th s) : inv th s := by
  apply reachable_induction inv _ _ th s hr
  · intro _ _ _ hi
    cases hi
    simp [inv, Safe, «Protocol::fresh», «Protocol::emptyAttempt»]
  · intro _ _ _ _ h step
    cases step with
    | tick => exact ⟨h.1, fun _ => rfl⟩
    | call => exact transactionSafe _ _ _ _ _ h.1

theorem oneUnreleased_holds : holds% oneUnreleased := by
  intro _ _ _ th s hr
  exact atMostOne s.job (fun a => decide (a.release = Release.Live))
    (by simp; exact fun _ h => Or.inl h) (reachableSafe th s hr).1

theorem oneActive_holds : holds% oneActive := by
  intro _ _ _ th s hr
  exact atMostOne s.job (fun a => «Protocol::active» a s.now)
    (by simp [«Protocol::active»]; intros; left; assumption) (reachableSafe th s hr).1

theorem oneSettlement_holds : holds% oneSettlement := by
  intro _ _ _ th s hr
  exact (reachableSafe th s hr).1.2.1

theorem irreversible_holds : holds% irreversible := by
  intro _ _ _ th s hr
  exact (reachableSafe th s hr).2

theorem oneRecorded_holds : holds% oneRecorded := by
  intro _ _ _ th s hr
  exact atMostOne s.job (fun a => a.result) (fun _ h => Or.inr h) (reachableSafe th s hr).1

theorem questionEnds_holds : holds% questionEnds := by
  intro _ _ _ th s hr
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
    «Protocol::transact» j r n t due = «Protocol::view» j r n := by
  have e := keepRefused _ _ _ h
  have no : («Protocol::respond» («Protocol::view» j r n) r n).code ∉
      Quint.Set.ofList ["ok","renewed","cancelling"] := by
    unfold refused at h
    rcases h with (((((h|h)|h)|h)|h)|h) <;> simp [h]
  unfold «Protocol::transact»
  simp [e, «Protocol::touch», no, «Protocol::commit»]

def fence (_ : Theory ws l rs) (s : State (FieldAbstractType ws l rs)) :=
  refused s.answer.code →
    (¬s.job.settlements > s.before.settlements ∧ s.job.recorded = s.before.recorded) ∧
      s.job.latest.deadline = s.before.latest.deadline

theorem refusalFence_holds : holds% refusalFence := by
  intro _ _ _ th s hr
  apply reachable_induction fence _ _ th s hr
  · intro _ _ _ hi
    cases hi
    simp [fence]
  · intro _ _ _ _ _ step
    cases step with
    | tick => simp [fence]
    | call =>
      intro h
      dsimp only at h ⊢
      rw [refusalView _ _ _ _ _ h]
      unfold «Protocol::view» «Protocol::expire»
      repeat' split
      all_goals simp [«Protocol::abortJob»]

#print axioms keepRefused
#print axioms refusalView
#print axioms reachableSafe
end Ledger
