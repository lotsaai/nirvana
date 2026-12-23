import Quint
import Local
quint_module "Questions.qnt"
#gen_steps

set_option maxHeartbeats 1200000
def Good (s : Thread) : Prop :=
  (s.replies = 0 ∨ s.replies = 1) ∧
  (s.replies = 0 → s.childId = 0) ∧
  (s.births > 0 → s.replies = 1 ∧ s.link = s.replyId) ∧
  (s.competing ≠ 0 → s.parent.comment = true) ∧
  (s.parent.finalData.branch ≠ 0 → s.competing ≠ 0 → occupied s ≠ true) ∧ Safe s.child

def Post (s t : Thread) (m : Admin) (k : Int) (a : ReplyResult) (ev : String) : Prop :=
  Good t ∧
  (t.replies ≠ s.replies →
    ((((((s.replies = 0 ∧ s.parent.comment = true) ∧ t.replies = 1) ∧ t.births = s.births+1) ∧
     t.link = t.replyId) ∧ t.child.phase = .Queued) ∧ t.childId = a.id) ∧ m = .Reply) ∧
  (((ev = "admin" ∧ m = .Reply) ∧ (k = 0 ∨ k ∉ Quint.Map.keys s.keys)) →
    (t.replies = s.replies+1 ↔ ((s.parent.comment = true ∧ s.replies = 0) ∧
      (s.parent.finalData.branch = 0 ∨ s.competing = 0)))) ∧
  (((ev = "admin" ∧ m = .Again) ∧ (k = 0 ∨ k ∉ Quint.Map.keys s.keys)) →
    (t.births = s.births+1 ↔ (((s.parent.comment = true ∧ s.replies ≠ 0) ∧
      ((s.childId = 0 ∨ s.child.phase = .Ended .Cancelled) ∨ s.child.phase = .Ended .Failed)) ∧
      (s.parent.finalData.branch = 0 ∨ s.competing = 0))))

theorem noOccupant (s : Thread) (h : Good s) :
    (s.replies = 0 ∨ s.childId = 0 ∨ s.child.phase = .Ended .Failed ∨ s.child.phase = .Ended .Cancelled) →
    occupied s = false := by
  rintro (hr | hi | hf | hc)
  · simp [occupied,h.2.1 hr]
  · simp [occupied,hi]
  · simp [occupied,hf,«Protocol::terminal»]
  · simp [occupied,hc,«Protocol::terminal»]

theorem adminPost (s : Thread) (m : Admin) (k text : Int) (h : Good s) :
    Post s (administer s m k text) m k (decideAdmin s m k) "admin" := by
  have vacant := noOccupant s h
  have safeFresh : ∀ src : Int, Safe { «Protocol::fresh» with source := src } := by
    intro src
    simp [Safe, «Protocol::fresh», «Protocol::emptyAttempt»]
  unfold administer
  generalize hx : decideAdmin s m k = a
  simp [decideAdmin] at hx
  repeat' split at hx
  all_goals
    subst a
    simp [Post, response, create, Good, «Protocol::fresh»] at *
    first | grind | (simp [occupied] at *; have hf := safeFresh s.parent.finalData.origin; cases m <;> grind)

theorem apiPost (s : Thread) (r : Request) (n l : Int) (h : Good s) :
    Post s (revise s (!s.parent.comment) r n l) .Reply 0 (response "api" 0) "api" := by
  have hs := transactionSafe s.child r n s.supply (n+l) h.2.2.2.2.2
  have lock := h.2.2.2.2.1
  simp [occupied] at lock
  simp [Post,revise]
  split
  · simp [Good,occupied] at *
    grind
  · split <;> simp [Good,occupied] at * <;> grind

variable {l : Int} {p : Quint.Set Int}
def inv (_ : Theory l p) (s : State (FieldAbstractType l p)) :=
  Post s.old s.thread s.method s.key s.result s.event

theorem inductionQ (th : Theory l p) (s : State (FieldAbstractType l p))
    (hr : (relationalTransitionSystem l p).reachable th s) : inv th s := by
  apply reachable_induction inv _ _ th s hr
  · intro _ _ _ initial
    cases initial
    simp [inv, Post, Good, startThread, Safe, «Protocol::fresh», «Protocol::emptyAttempt»]
  · intro _ _ _ _ h step
    cases step with
    | submit => exact adminPost _ _ _ _ h.1
    | advance => exact apiPost _ _ _ _ h.1

theorem oneReply_holds : holds% oneReply := by
  intro _ _ th s hr
  have h := (inductionQ th s hr).1.1
  change s.thread.replies ≤ 1
  omega

theorem atomicReply_holds : holds% atomicReply := by
  intro _ _ th s hr
  exact (inductionQ th s hr).2.1

theorem firstRule_holds : holds% firstRule := by
  intro _ _ th s hr
  exact (inductionQ th s hr).2.2.1

theorem resumeRule_holds : holds% resumeRule := by
  intro _ _ th s hr
  exact (inductionQ th s hr).2.2.2

theorem replyLink_holds : holds% replyLink := by
  intro _ _ th s hr
  exact (inductionQ th s hr).1.2.2.1

theorem prExclusive_holds : holds% prExclusive := by
  intro _ _ th s hr
  by_cases hb : s.thread.parent.finalData.branch = 0
  · exact Or.inl hb
  · exact Or.inr fun ⟨x,y⟩ => (inductionQ th s hr).1.2.2.2.2.1 hb y x

#print axioms noOccupant
#print axioms adminPost
#print axioms apiPost
#print axioms inductionQ
end Questions
