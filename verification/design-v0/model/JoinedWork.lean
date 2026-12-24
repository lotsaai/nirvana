import Quint
import Attached
quint_module "Joined.qnt"
set_option maxHeartbeats 6000000
variable {d p l w tip r a period : Int} {q : Publication} {opened : Bool}
local notation "S" => State (FieldAbstractType d p l w tip r opened a period q)
local notation "T" => Theory d p l w tip r opened a period q

def facts (s : S) :=
  let x := s.«P::sys»
  let y := s.«P::prev»
  let v := s.«P::verb»
  s.attached = true →
    ((v = "resume" ∨ v = "launch") → «Runtime::idle» y.worker.group = true) ∧
    (v = "send" → «Pipeline::connected» y.net = true ∧ x.net.pending = true ∧ messageOK x.worker x.forge x.net.msg) ∧
    (y.net.pending = true → v ≠ "deliver" → v ≠ "obtain" → x.net.pending = true ∧ x.net.msg = y.net.msg)

theorem joinedWork {th : T} {s : S} (hr : (relationalTransitionSystem d p l w tip r opened a period q).reachable th s) :
    journal s ∧ facts s := by
  apply reachable_induction (fun _ s => journal s ∧ facts s) _ _ th s hr
  · intro _ _ _ hi; cases hi; simp [journal,facts,«Pipeline::initial»]
  · intro _ src dst _ h step
    refine ⟨recorded h.1 step,?_⟩
    have state := h.1
    have flow := h.2
    clear h
    cases step <;> first | exact flow | skip
    all_goals simp [facts,journal,«P::w»,«P::conn»,«P::g»,«P::online»,FieldRepresentation.get,getFrom] at *
    all_goals first | (solve | grind only) | skip
    all_goals try simp [runningOK,«Pipeline::link»] at *
    all_goals try grind only
end Joined
