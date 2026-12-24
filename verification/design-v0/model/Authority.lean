import Quint
import Push
quint_module "Pipeline.qnt"
set_option maxHeartbeats 1800000
def issued (r : Request) := r.op = Op.Publish ∨ r.op = Op.Read

def liveRow (j : Job) := openRow j ∧ (j.latest.release = .Live → j.latest.publishing = true →
  j.latest.started = true ∧ j.phase = .Publishing)

def authorised (j : Job) (r : Request) (d : Decision) :=
  (j.phase = .Publishing → (r.op ≠ .Start ∨ j.latest.started = true) →
    d.change = .Keep ∨ d.change = .Confirm ∨ d.change = .PushRecord ∨ d.change = .Extend ∨ d.change = .Allocate ∨ d.change = .Settle ∨ d.change = .Record) ∧
  (r.op = .Publish → (d.code = "ok" ∨ d.code = "cancelling") → j.latest.release = .Live →
    j.phase = .Publishing ∨ d.change = .Record)

theorem authIf {p : Prop} [Decidable p] {j : Job} {r : Request} {x y : Decision}
    (hx : authorised j r x) (hy : authorised j r y) : authorised j r (if p then x else y) := by split <;> assumption

theorem classify (j : Job) (r : Request) (n : Int) (o : liveRow j) :
    authorised j r («Protocol::respond» j r n) := by
  have gate : «Protocol::gate» j r = "pass" ∨
        («Protocol::gate» j r ≠ "ok" ∧ «Protocol::gate» j r ≠ "cancelling") := by
    unfold «Protocol::gate»; repeat' split
    all_goals decide
  by_cases phase : j.phase = Status.Publishing
  · by_cases start : r.op = Op.Start
    · by_cases started : j.latest.started = true
      · simp [«Protocol::respond»,phase,start,started]
        repeat' apply authIf
        all_goals simp [authorised,«Protocol::decision»,phase,start]
      · simp [authorised,phase,start,started]
    simp [«Protocol::respond»,phase,start]
    repeat' apply authIf
    all_goals simp [authorised,«Protocol::decision»,phase]
  by_cases pub : r.op = .Publish
  · simp [«Protocol::respond»,phase,pub]
    repeat' split
    all_goals simp [authorised,«Protocol::decision»,phase] <;> unfold liveRow openRow at o <;> grind only
  simp [authorised,phase,pub]

theorem recordStarted (j : Job) (r : Request) (n : Int) :
    («Protocol::respond» j r n).change = .Record → j.latest.started = true := by
  intro recorded
  cases op : r.op <;> simp [«Protocol::respond»,«Protocol::decision»,op] at recorded
  all_goals repeat' split at recorded
  all_goals grind only

theorem phaseEffect (j : Job) (r : Request) (n due : Int) (old : liveRow j) :
    let out := «Protocol::transact» j r n (j.latest.token+2) due
    let d := «Protocol::respond» («Protocol::view» j r n) r n
    liveRow out ∧ j.latest.token ≤ out.latest.token ∧
    (out.latest.token ≠ j.latest.token → out.latest.recovery.origin ≠ 0 → out.phase = .Publishing) ∧
    (out.latest.token = j.latest.token → out.latest.release = .Live → j.latest.release = .Live ∧
      (j.phase = .Publishing → (r.op ≠ .Start ∨ j.latest.started = true) → out.phase = .Publishing) ∧
      (r.op = .Publish → d.code = "ok" ∨ d.code = "cancelling" → out.phase = .Publishing)) := by
  let v := «Protocol::view» j r n
  let u := «Protocol::touch» v r n due
  have hv : liveRow v ∧ v.latest.token = j.latest.token ∧ (j.phase = .Publishing → v.phase = .Publishing) ∧
      (v.latest.release = .Live → j.latest.release = .Live) := by
    unfold v «Protocol::view» «Protocol::expire»
    repeat' split
    all_goals first | exact ⟨old,rfl,id,id⟩ | (simp [liveRow,openRow,«Protocol::abortJob»,«Protocol::terminal»] at * <;> grind)
  have hu : liveRow u ∧ u.latest.token = j.latest.token ∧ u.phase = v.phase ∧ u.latest.release = v.latest.release := by
    unfold u «Protocol::touch»; split <;> exact ⟨hv.1,hv.2.1,rfl,rfl⟩
  have startPreserved : v.latest.started = j.latest.started := by
    unfold v «Protocol::view» «Protocol::expire»; repeat' split
    all_goals rfl
  have same : u.latest.started = v.latest.started := by unfold u «Protocol::touch»; split <;> rfl
  have recorded := recordStarted v r n
  have rule := classify v r n hv.1
  simp only [«Protocol::transact»]
  rw [show «Protocol::view» j r n = v from rfl,show «Protocol::touch» v r n due = u from rfl]
  generalize hd : «Protocol::respond» v r n = d at rule recorded ⊢
  clear_value u
  clear_value v
  unfold «Protocol::commit»
  split
  · simp [liveRow,openRow] at *; grind only
  cases e : d.change <;> simp [e,liveRow,openRow,authorised,«Protocol::grant»,«Protocol::emptyAttempt»,«Protocol::abortJob»] at *
  all_goals repeat' split
  all_goals try simp [«Protocol::terminal»] at *
  all_goals grind only
#print axioms phaseEffect
end Pipeline
