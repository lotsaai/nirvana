import Quint
import Results
import Receipt
quint_module "Pipeline.qnt"
set_option maxHeartbeats 6000000
variable {a b : Int} {ids : Quint.Set Int} {t : Target}

def win (j : Job) := j.phase = Status.Ended .Completed ∨ j.phase = Status.Ended .InputRequired

def finishGuard (j : Job) (r : Request) (d : Decision) :=
  d.change = .Settle → r.op = .Finish ∧ r.token = j.latest.token ∧ j.latest.release = .Live

theorem finishIf {p : Prop} [Decidable p] {j : Job} {r : Request} {x y : Decision}
    (hx : finishGuard j r x) (hy : finishGuard j r y) : finishGuard j r (if p then x else y) := by split <;> assumption

theorem finishRule (j : Job) (r : Request) (n : Int) : finishGuard j r («Protocol::respond» j r n) := by
  by_cases op : r.op = Op.Finish
  · simp [«Protocol::respond»,op]
    repeat' split
    all_goals simp [finishGuard,«Protocol::decision»,op] <;> grind only
  · simp [«Protocol::respond»,op]
    repeat' apply finishIf
    all_goals simp [finishGuard,«Protocol::decision»]

theorem settlement (j : Job) (r : Request) (n due : Int) :
    let u := «Protocol::transact» j r n (j.latest.token+2) due
    (win j → u = j) ∧
    (win u → win j ∨
      (r.op = .Finish ∧ r.token = j.latest.token ∧ j.latest.release = .Live ∧ success r.outcome ∧
        u.phase = .Ended r.outcome ∧ u.latest.published = j.latest.published ∧ u.finalData = r.data ∧ u.latest.reason = r.outcome)) := by
  let v := «Protocol::view» j r n
  let x := «Protocol::touch» v r n due
  have hv : (win v → win j) ∧ (win j → v = j) ∧ v.latest.token = j.latest.token ∧
      v.latest.published = j.latest.published ∧ (v.latest.release = .Live → j.latest.release = .Live) := by
    unfold v «Protocol::view» «Protocol::expire»
    repeat' split
    all_goals simp [win,«Protocol::abortJob»] <;> grind only
  have hx : (win x → win j) ∧ (win j → x = j) ∧ x.latest.published = j.latest.published := by
    unfold x «Protocol::touch»
    split
    · refine ⟨hv.1,?_,hv.2.2.2.1⟩
      intro h
      have eq := hv.2.1 h
      rcases h with (hh|hh) <;> simp [eq,hh,«Protocol::terminal»] at *
    · exact ⟨hv.1,hv.2.1,hv.2.2.2.1⟩
  have effect := finishRule v r n
  simp only [«Protocol::transact»]
  rw [show «Protocol::view» j r n = v from rfl, show «Protocol::touch» v r n due = x from rfl]
  generalize hd : «Protocol::respond» v r n = d at effect ⊢
  clear_value x
  clear_value v
  constructor
  · intro h
    rw [hx.2.1 h]
    rcases h with (hh|hh) <;> simp [«Protocol::commit»,hh,«Protocol::terminal»]
  · unfold «Protocol::commit»
    split
    · exact fun h => Or.inl (hx.1 h)
    cases e : d.change <;> simp [e,finishGuard,win,success,«Protocol::grant»,«Protocol::abortJob»] at effect hx ⊢
    all_goals repeat' split
    all_goals grind only

def locked (w : World) :=
  (w.net.wire = "request" ∨ w.net.wire = "response" → w.net.pending = true) ∧
  (w.net.pending = true → w.net.msg.token = w.worker.lease) ∧
  (win w.cp → w.worker.agentEnded = true ∧ w.worker.stage ≠ "work" ∧ w.worker.stage ≠ "read" ∧
    w.worker.stage ≠ "ready" ∧ (w.net.pending = true → w.net.msg.op ≠ .Read) ∧
    (w.net.wire = "grant" → w.net.code ≠ "granted"))

def good (p : Target) (w : World) := win w.cp →
  posted p w.forge w.cp.latest.reason w.worker.changed w.worker.verified w.cp.finalData.commitId ∧
  w.cp.phase = .Ended w.cp.latest.reason ∧
  (w.worker.changed = true → w.cp.latest.published.commitId = w.worker.verified)

def frozen (p : Target) (w : World) := locked w ∧ good p w

theorem frozenStep {th : Theory a ids b t} {src dst : State (FieldAbstractType a ids b t)}
    (summary : summaryOK t src.sys) (m : receipt src.sys) (old : frozen t src.sys)
    (step : Step th src dst) : frozen t dst.sys := by
  have effects (r : Request) := settlement src.sys.cp r src.sys.now (src.sys.now+b)
  have refusal (online : Bool) (final : win src.sys.cp) :
      let r := { («Protocol::request» Op.Claim src.sys.net.requesting 0) with socket := online }
      («Protocol::respond» («Protocol::view» src.sys.cp r src.sys.now) r src.sys.now).code ≠ "granted" := by
    rcases final with eq|eq <;> cases online <;> simp [«Protocol::request»,«Protocol::respond»,«Protocol::view»,
      «Protocol::expire»,«Protocol::available»,«Protocol::gate»,«Protocol::admin»,«Protocol::shaped»,«Protocol::decision»,eq]
  have yes := refusal true
  have no := refusal false
  have asleep : win src.sys.cp → src.sys.cp.latest.release ≠ Release.Live := by
    intro ended active
    have nt := (m.1 active).1
    rcases ended with x|x <;> simp [x,«Protocol::terminal»] at nt
  have content := summary.2.2
  have accepted := m.2.2.2.2
  clear summary m
  cases step <;> simp [w,g,f,n,conn,cp,«Protocol::withStorageFor»,FieldRepresentation.get,getFrom,«Protocol::active»] at *
  all_goals first | exact old | skip
  all_goals simp [frozen,locked,good,unassigned,link,validJournal,passiveStage,lateStage,finishedWork] at old content ⊢
  all_goals first | (solve | grind (splits := 32) only) | skip
  all_goals try simp [acknowledge,«Protocol::request»,forWork,nextReport,needsStart,w,FieldRepresentation.get,getFrom,refOf,
    posted,draftOK,doneOK,success,«Protocol::success»] at *
  all_goals repeat' split
  all_goals first | (solve | grind (splits := 42) only) | skip

theorem storedPublication_holds : holds% storedPublication := by
  intro a ids b t th s hr
  have h : summaryOK t s.sys ∧ shape s.sys ∧ receipt s.sys ∧ frozen t s.sys := by
    apply reachable_induction (fun _ (s : State (FieldAbstractType a ids b t)) =>
      summaryOK t s.sys ∧ shape s.sys ∧ receipt s.sys ∧ frozen t s.sys) _ _ th s hr
    · intro _ _ _ hi; cases hi
      simp [summaryOK,layout,prepared,validJournal,initial,unassigned,link,finishedWork,shape,receipt,openRow,noAward,
        frozen,locked,good,win,«Protocol::fresh»,«Protocol::emptyAttempt»] <;> grind
    · intro _ _ _ _ h step
      exact ⟨summaryStep h.1 step,shapeStep h.2.1 step,receiptStep h.2.1 h.2.2.1 step,
        frozenStep h.1 h.2.2.1 h.2.2.2 step⟩
  intro final
  have quality := h.2.2.2.2 final
  have constraints := h.1.1
  simp [posted,draftOK,layout,cp,f,w,FieldRepresentation.get,getFrom] at quality constraints ⊢
  grind only
#print axioms storedPublication_holds
end Pipeline
