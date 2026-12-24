import Quint
quint_module "Pipeline.qnt"
#gen_steps
set_option maxHeartbeats 3500000
variable {a b : Int} {ids : Quint.Set Int} {t : Target}

def confirmed (j : Job) (f : Forge) :=
  j.latest.published ≠ «Protocol::unpublished» →
  ((f.pr = true ∧ j.latest.published.commitId ∈ f.ancestors) ∧
    j.latest.published.branch ≠ 0) ∧ j.latest.published.pr = 1

def checked (r : Request) (f : Forge) := r.op = .Published →
  f.pr = true ∧ r.confirmation.commitId ∈ f.ancestors ∧ r.confirmation.branch ≠ 0 ∧ r.confirmation.pr = 1

def records (_ : Job) (r : Request) (d : Decision) := d.change = .Confirm → r.op = .Published

theorem recordsIf {c : Prop} [Decidable c] {j : Job} {r : Request} {x y : Decision}
    (hx : records j r x) (hy : records j r y) : records j r (if c then x else y) := by split <;> assumption

theorem recordGuard (j : Job) (r : Request) (n : Int) : records j r («Protocol::respond» j r n) := by
  by_cases op : r.op = .Published
  · simp [records,op]
  simp [«Protocol::respond»,op]
  repeat' apply recordsIf
  all_goals simp [records,«Protocol::decision»]

theorem confirmationTx (j : Job) (f : Forge) (r : Request) (n token due : Int)
    (old : confirmed j f) (sent : checked r f) : confirmed («Protocol::transact» j r n token due) f := by
  let v := «Protocol::view» j r n
  let u := «Protocol::touch» v r n due
  have hv : confirmed v f := by
    unfold v «Protocol::view» «Protocol::expire»
    repeat' split
    all_goals exact old
  have hu : confirmed u f := by
    unfold u «Protocol::touch»
    split <;> exact hv
  have decision := recordGuard v r n
  change confirmed («Protocol::commit» u r («Protocol::respond» v r n).change token due) f
  generalize hd : «Protocol::respond» v r n = d at decision ⊢
  clear_value u
  clear_value v
  unfold «Protocol::commit»
  split
  · exact hu
  cases he : d.change
  case Allocate => simp [confirmed,«Protocol::grant»] at hu ⊢; split <;> simp_all
  case Confirm =>
    obtain ⟨pr,member,branch,address⟩ := sent (decision he)
    intro _
    exact ⟨⟨⟨pr,member⟩,branch⟩,address⟩
  all_goals exact hu

def observed (x : World) :=
  ((x.net.wire = "request" ∨ x.net.wire = "response" ∨ x.net.wire = "download" ∨ x.net.wire = "r2") → x.net.pending = true) ∧
  (x.net.pending = true → checked x.net.msg x.forge) ∧
  (x.worker.stage = "confirm" → x.forge.pr = true ∧ x.worker.data.commitId ∈ x.forge.ancestors ∧ x.worker.data.branch ≠ 0 ∧ x.worker.data.pr = 1)

theorem observeStep {th : Theory a ids b t} {src dst : State (FieldAbstractType a ids b t)}
    (h : observed src.sys) (step : Step th src dst) : observed dst.sys := by
  cases step <;> simp [w,g,f,conn,cp,n,FieldRepresentation.get,getFrom] at *
  all_goals first | exact h | skip
  all_goals simp [observed,checked,link,unassigned] at *
  all_goals first | (solve | grind only) | skip
  all_goals try simp [acknowledge,nextReport,needsStart,w,FieldRepresentation.get,getFrom,forWork,«Protocol::request»,refOf] at *
  all_goals repeat' split
  all_goals (try simp [refOf])
  all_goals grind (splits := 25) only

theorem confirmedStep {th : Theory a ids b t} {src dst : State (FieldAbstractType a ids b t)}
    (h : observed src.sys) (old : confirmed src.sys.cp src.sys.forge) (step : Step th src dst) :
    confirmed dst.sys.cp dst.sys.forge := by
  cases step <;> simp [w,g,f,conn,cp,n,FieldRepresentation.get,getFrom] at *
  all_goals first | exact old | apply confirmationTx _ _ _ _ _ _ old | skip
  all_goals first | (solve | simp [checked,forWork,«Protocol::request»]) | skip
  all_goals simp [observed,confirmed,checked,«Protocol::withStorageFor»] at * <;> grind only

theorem confirmedOnForge_holds : holds% confirmedOnForge := by
  intro a ids b t th s hr
  have inv : observed s.sys ∧ confirmed s.sys.cp s.sys.forge := by
    apply reachable_induction (fun _ (s : State (FieldAbstractType a ids b t)) => observed s.sys ∧ confirmed s.sys.cp s.sys.forge) _ _ th s hr
    · intro _ _ _ hi; cases hi; simp [observed,confirmed,initial,unassigned,link,«Protocol::fresh»,«Protocol::emptyAttempt»]
    · intro _ _ _ _ h step
      exact ⟨observeStep h.1 step, confirmedStep h.1 h.2 step⟩
  exact inv.2
#print axioms confirmedOnForge_holds
end Pipeline
