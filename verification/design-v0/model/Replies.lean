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
  (t.replies > s.replies →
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
    Post s (administer s m k text) m k (decideAdmin s m k text) "admin" := by
  have vacant := noOccupant s h
  have safeFresh : ∀ src pr : Int, Safe { «Protocol::fresh» with source := src, targetPr := pr } := by
    intro src pr
    simp [Safe, «Protocol::fresh», «Protocol::emptyAttempt»]
  unfold administer
  generalize hx : decideAdmin s m k text = a
  simp [decideAdmin] at hx
  repeat' split at hx
  all_goals
    subst a
    simp [Post, response, create, Good, «Protocol::fresh»] at *
    first | grind | (simp [occupied] at *; have hf := safeFresh s.parent.finalData.origin s.parent.finalData.pr; cases m <;> grind)

theorem apiPost (s : Thread) (r : Request) (n l : Int) (h : Good s) :
    Post s (handle s (!s.parent.comment) r n l) .Reply 0 (response "api" 0) "api" := by
  unfold handle; split
  · simp [Post,h,response]
  have hs := transactionSafe s.child («Protocol::withStorageFor» s.child {r with acceptedAgent := r.acceptedAgent && decide (r.agent ∈ s.childAgents)} s.objects) n s.supply (n+l) h.2.2.2.2.2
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
    | followUp =>
      simp [inv,Post,Good,startThread,Safe,«Protocol::fresh»,«Protocol::emptyAttempt»,occupied] at *
      grind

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

def Keyed (_ : Theory l p) (s : State (FieldAbstractType l p)) :=
  (s.result.code = "repeat" → s.thread = s.old) ∧
    bound s.old s.thread s.method s.key s.submittedText s.result = true

theorem boundAdmin (s : Thread) (m : Admin) (k text : Int) :
    bound s (administer s m k text) m k text (decideAdmin s m k text) = true := by
  by_cases hk : k = 0
  · simp [bound,hk]
  by_cases hc : m = .Clear
  · simp [bound,hc]
  by_cases hm : k ∈ Quint.Map.keys s.keys
  · simp [bound,administer,decideAdmin,hk,hc,hm,response]
    split <;> grind
  · simp [bound,hm]

theorem keyed_holds : holds% keyed := by
  intro _ _ th s hr
  apply reachable_induction Keyed _ _ th s hr
  · intro _ _ _ hi; cases hi; simp [Keyed,response,bound]
  · intro _ _ _ _ _ step
    cases step with
    | submit =>
      refine ⟨?_, boundAdmin _ _ _ _⟩
      simp [administer]
      intro same; simp [same]
    | advance | followUp => simp [Keyed,response,bound]

def Family (t : Thread) :=
  (t.parent.comment = true → t.parent.phase = .Ended .InputRequired) ∧
  (t.childId ≠ 0 → t.parent.comment = true ∧
    (((((((t.parent.phase = .Ended .InputRequired ∧ t.childSettings = t.settings) ∧
      t.child.source = t.parent.finalData.origin) ∧ t.child.targetPr = t.parent.finalData.pr) ∧
      t.base = t.parent.finalData.commitId) ∧
      t.branch = t.parent.finalData.branch) ∧ t.harness = t.parent.finalData.harness) ∧
      t.session = t.parent.finalData.session) ∧ t.childAgents = Quint.Set.ofList [t.parent.finalData.harness])

theorem metadata (j : Job) (r : Request) (n t due : Int)
    (h : j.comment = true → j.phase = .Ended .InputRequired) :
    let out := «Protocol::transact» j r n t due
    out.source = j.source ∧ (out.comment = true → out.phase = .Ended .InputRequired) := by
  let v := «Protocol::view» j r n
  let u := «Protocol::touch» v r n due
  have hv : v.source = j.source ∧ v.comment = j.comment ∧
      (j.comment = true → v.phase = .Ended .InputRequired) := by
    unfold v «Protocol::view» «Protocol::expire»
    repeat' split
    all_goals simp [«Protocol::abortJob»] <;> grind
  have hu : u.source = j.source ∧ u.comment = j.comment ∧
      (j.comment = true → u.phase = .Ended .InputRequired) := by
    unfold u «Protocol::touch»; split <;> exact hv
  suffices x : ∀ ch, («Protocol::commit» u r ch t due).source = j.source ∧
      ((«Protocol::commit» u r ch t due).comment = true → («Protocol::commit» u r ch t due).phase = .Ended .InputRequired) from x _
  intro ch
  by_cases hc : j.comment = true
  · have ht : «Protocol::terminal» u.phase = true := by rw [hu.2.2 hc]; rfl
    simp only [«Protocol::commit», ht, if_true]
    exact ⟨hu.1,fun _ => hu.2.2 hc⟩
  cases ch <;> simp [«Protocol::commit», «Protocol::grant», «Protocol::abortJob», hu.1, hu.2.1, hc] <;>
    split <;> simp_all

theorem sameInputs (j : Job) (r : Request) (n t due : Int) :
    let out := «Protocol::transact» j r n t due
    out.source = j.source ∧ out.targetPr = j.targetPr := by
  have commitInputs (a : Job) (c : Change) :
      let out := «Protocol::commit» a r c t due
      out.source = a.source ∧ out.targetPr = a.targetPr := by
    cases c <;> unfold «Protocol::commit» <;> split <;> exact ⟨rfl,rfl⟩
  unfold «Protocol::transact»
  have touchInputs (a : Job) :
      let out := «Protocol::touch» a r n due
      out.source = a.source ∧ out.targetPr = a.targetPr := by
    unfold «Protocol::touch»; split <;> exact ⟨rfl,rfl⟩
  simp only [commitInputs, touchInputs]
  unfold «Protocol::view» «Protocol::expire»
  repeat' split
  all_goals exact ⟨rfl,rfl⟩

theorem familyAdmin (s : Thread) (m : Admin) (k text : Int) (h : Family s) :
    Family (administer s m k text) := by
  simp only [administer]
  generalize hx : decideAdmin s m k text = a
  split
  · exact h
  split
  · exact h
  split
  · have asked : s.parent.comment = true := by
      by_cases ht : s.parent.comment = true
      · exact ht
      simp [decideAdmin,ht] at hx
      repeat' split at hx
      all_goals subst a; simp [response] at * <;> contradiction
    simp [Family,create,asked,h.1 asked]
  · exact h

theorem familyApi (s : Thread) (r : Request) (t life : Int) (h : Family s) :
    Family (handle s (!s.parent.comment) r t life) := by
  unfold handle; split
  · exact h
  by_cases hp : s.parent.comment = true
  · simp [revise,hp]
    split
    · simp [Family,h.1 hp]
    · simpa [Family,sameInputs] using h
  · have z : s.childId = 0 := by exact Classical.byContradiction fun hn => hp (h.2 hn).1
    simp [revise,hp,z,Family]
    exact (metadata _ _ _ _ _ h.1).2

def family (_ : Theory l p) (s : State (FieldAbstractType l p)) := Family s.thread
theorem inherited_holds : holds% inherited := by
  intro _ _ th s hr
  have h : family th s := by
    apply reachable_induction family _ _ th s hr
    · intro _ _ _ hi; cases hi; simp [family,Family,startThread,«Protocol::fresh»]
    · intro _ src _ _ h step
      cases step with
      | followUp => simp [family,Family,startThread] at *; grind
      | submit => exact familyAdmin _ _ _ _ h
      | advance => exact familyApi _ _ _ _ h
  intro child
  exact (h.2 child).2

#print axioms noOccupant
#print axioms adminPost
#print axioms apiPost
#print axioms inductionQ
#print axioms oneReply_holds
#print axioms atomicReply_holds
#print axioms resumeRule_holds
#print axioms replyLink_holds
#print axioms firstRule_holds
#print axioms prExclusive_holds
#print axioms inherited_holds
#print axioms keyed_holds
end Questions
