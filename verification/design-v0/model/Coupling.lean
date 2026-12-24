import Quint
import JoinedSteps
quint_module "Joined.qnt"
set_option maxHeartbeats 6000000
variable {d p l w tip r a period : Int} {q : Publication} {opened : Bool}
local notation "S" => State (FieldAbstractType d p l w tip r opened a period q)
local notation "T" => Theory d p l w tip r opened a period q

def connectionSafe (th : T) (s : S) :=
  s.«C::client».clock = s.«D::timer» ∧ «C::linkSafe» th s = true ∧ «D::deadline» th s = true ∧
  s.«C::client».clock.lastTry ≤ s.«C::client».clock.time ∧ s.«C::client».notices.length ≤ 1 ∧ 0 < «D::period» th

theorem links {th : T} {src dst : S} (h : connectionSafe th src) (st : Step th src dst) : connectionSafe th dst := by
  have eq := h.1
  have window (f : Int → Bool) : (src.«C::client».notices.filter f).length ≤ 1 :=
    Nat.le_trans (List.length_filter_le _ _) h.2.2.2.2.1
  let recent := fun x => decide (src.«D::timer».time - x < 1)
  let times := src.«C::client».notices
  let out := if ((times.filter recent).length : Int) < 1 then times.filter recent ++ [src.«D::timer».time] else times
  have size : out.length ≤ 1 := by
    unfold out
    split
    · simp only [List.length_append, List.length_cons, List.length_nil]; omega
    · exact h.2.2.2.2.1
  have kept : ((out.filter recent).length : Int) ≤ 1 := by
    have sub := List.length_filter_le recent out
    omega
  have next := window (fun x => decide (src.«D::timer».time + 1 - x < 1))
  dsimp only [out,times,recent] at size kept
  have zero (xs : Quint.Set Int) (hx : Quint.Set.size xs = 0) : xs = Quint.Set.ofList [] := by
    simp [Quint.Set.size] at hx
    exact (Std.ExtTreeSet.eq_empty_iff_size_eq_zero (t := xs)).mpr hx
  cases st <;> first | exact h | skip
  all_goals simp [eq,connectionSafe,«C::linkSafe»,«D::deadline»,«C::period»,«D::period»,«C::rate»,«C::notifyDelay»,
    «P::w»,«Connection::willing»,«Connection::up»,«Timer::pulse»,Quint.List.length,Quint.List.select,
    FieldRepresentation.get,getFrom] at h ⊢
  all_goals try simp [«C::period»,«D::period»,«P::w»,«Connection::willing»,«Connection::up»,FieldRepresentation.get,getFrom] at *
  all_goals first | (solve | grind (splits := 24) only) | skip
  all_goals repeat' split
  all_goals simp_all
  all_goals try grind only

def restSafe (th : T) (s : S) :=
  let net := s.«T::wire»
  «T::payloadImmutable» th s = true ∧ «T::bounded» th s = true ∧ net.delay > 0 ∧
    (net.phase = "idle" → net.pending = false) ∧ net.kind ≠ Kind.Extend ∧
    (net.phase = "backoff" → net.count < 2)

theorem transport {th : T} {src dst : S} (h : restSafe th src) (st : Step th src dst) : restSafe th dst := by
  cases st <;> first | exact h | skip
  all_goals simp [restSafe,«T::payloadImmutable»,«T::bounded»,«T::firstDelay»,«T::retries»,«Transport::retried»,«Transport::onSecond»,«Transport::failed»,«Transport::offline»,
    FieldRepresentation.get,getFrom,Quint.Set.ofList] at *
  all_goals try grind (splits := 24) only

def resumedOK (th : T) (s : S) :=
  s.attached = true → («R::once» th s = true ∧ «R::sameSession» th s = true ∧ «R::continues» th s = true ∧
    s.«P::sys».worker.id = s.«R::child».latest.eid ∧ s.«P::sys».worker.lease = s.«R::local».token)

theorem sessionStep {th : T} {src dst : S} (h : resumedOK th src) (st : Step th src dst) : resumedOK th dst := by
  cases st <;> first | exact h | skip
  all_goals simp [resumedOK,«P::w»,«P::conn»,«P::g»,«P::f»,«Pipeline::acknowledge»,FieldRepresentation.get,getFrom] at *
  all_goals first | (solve | grind only) | skip
  all_goals try simp [«R::once»,«R::sameSession»,«R::continues»,«R::q»,«R::replyId»,«R::text»,Quint.List.length,FieldRepresentation.get,getFrom] at *
  all_goals repeat' split
  all_goals first | (solve | grind only) | (simp_all; try grind only)

def synchronised (s : S) :=
  let x := s.«P::sys»
  let c := s.«C::client»
  let wire := s.«T::wire»
  (s.attached = false → c.pending = Quint.Set.ofList [] ∧ x.net.pending = false ∧ x.net.wire = "idle") ∧
  (s.attached = true → (x.net.pending = true ↔ x.worker.id ∈ c.pending)) ∧
  (x.net.wire = "request" → «Connection::up» c = true ∧ (wire.phase = "waiting" ∨ wire.phase = "backoff"))

theorem wireStep {th : T} {src dst : S} (safe : restSafe th src) (h : synchronised src) (st : Step th src dst) : synchronised dst := by
  have kind := safe.2.2.2.2.1
  cases st <;> first | exact h | skip
  all_goals simp [synchronised,«P::w»,«P::g»,«P::conn»,«P::cp»,«P::f»,«P::n»,«Connection::up»,
    «Transport::offline»,«Transport::retried»,«Transport::onSecond»,«Transport::failed»,«T::retries»,renewCutoff,renewing,probeDue,finalTimeout,backoffs,FieldRepresentation.get,getFrom] at *
  all_goals first | (solve | grind (splits := 30) only) | skip
  all_goals try simp [«Pipeline::acknowledge»,«P::unavailable»,«P::w»,«P::conn»,FieldRepresentation.get,getFrom,Quint.Set.ofList] at *
  all_goals repeat' split
  all_goals
    have absent (z : Int) (size : Quint.Set.size src.«C::client».due = 0) : z ∉ src.«C::client».due := by
      simp [Quint.Set.size] at size
      simp [(Std.ExtTreeSet.eq_empty_iff_size_eq_zero (t := src.«C::client».due)).mpr size]
    first | (solve | grind only) | (simp_all; try grind only)

theorem coupledNetwork {th : T} {s : S} (hr : (relationalTransitionSystem d p l w tip r opened a period q).reachable th s) :
    (connectionSafe th s ∧ restSafe th s) ∧ resumedOK th s ∧ synchronised s := by
  apply reachable_induction (fun th s => (connectionSafe th s ∧ restSafe th s) ∧ resumedOK th s ∧ synchronised s) _ _ th s hr
  · intro _ _ _ init; cases init
    simp [connectionSafe,«C::linkSafe»,«D::deadline»,«D::period»,«C::rate»,«C::notifyDelay»,«Connection::asleep»,«Timer::zero»,
      restSafe,«T::payloadImmutable»,«T::bounded»,«Transport::empty»,«T::firstDelay»,«T::retries»,resumedOK,synchronised,
      «Pipeline::initial»,«Pipeline::link»,FieldRepresentation.get,getFrom,Quint.List.length,Quint.List.select] at *
    omega
  · intro _ _ _ _ h st
    exact ⟨⟨links h.1.1 st,transport h.1.2 st⟩,sessionStep h.2.1 st,wireStep h.1.2 h.2.2 st⟩
end Joined
