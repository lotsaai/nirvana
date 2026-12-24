import Quint
import JoinedSteps
quint_module "Joined.qnt"
set_option maxHeartbeats 6000000
variable {d p l w tip r a period : Int} {q : Publication} {opened : Bool}
local notation "S" => State (FieldAbstractType d p l w tip r opened a period q)
local notation "T" => Theory d p l w tip r opened a period q

def renewSafe (s : S) :=
  let u := s.attempt
  u.count ≤ 2 ∧ (u.phase = "backoff" → u.count < 2 ∧ u.now < u.expiry) ∧
  (u.phase = "waiting" ∨ u.phase = "backoff" →
    s.attached = true ∧ (s.«T::wire».phase = "idle" ∨ s.«T::wire».phase = "down") ∧
    (u.count > 0 → u.now < u.expiry) ∧ u.kind = .Extend ∧ u.payload = s.«P::sys».worker.lease ∧
    (s.«P::sys».net.wire = "renew" ∨ s.«P::sys».net.wire = "renewReply"))

theorem renewBound_holds : holds% renewBound := by
  intro d p l w tip r opened a period q th s hr
  have safe : renewSafe s := by
    apply reachable_induction (fun _ s => renewSafe s) _ _ th s hr
    · intro _ _ _ hi; cases hi; simp [renewSafe,«Transport::empty»]
    · intro _ src _ _ h st
      cases st <;> first | exact h | skip
      all_goals simp [renewSafe,renewing,renewCutoff,backoffs,«Transport::empty»,«Transport::retried»,
        «Transport::onSecond»,«Transport::advanceRequest»,«Transport::failed»,«Transport::offline»,«P::conn»,«P::w»,«P::n»,«P::cp»,«Pipeline::link»,
        FieldRepresentation.get,getFrom] at *
      all_goals try grind (splits := 24) only
  refine ⟨⟨safe.1, ?_⟩, ?_⟩
  · rintro ⟨active,positive⟩
    exact (safe.2.2 active).2.2.1 positive
  · intro active
    obtain ⟨_,_,_,kind,lease,wire⟩ := safe.2.2 active
    exact ⟨⟨kind,lease⟩,wire⟩
#print axioms renewBound_holds
end Joined
