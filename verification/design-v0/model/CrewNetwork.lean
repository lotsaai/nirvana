import Quint
import CrewSteps
quint_module "Crew.qnt"
variable {l cap : Int} {sock tools : Quint.Set Int} {w : Quint.Map Int Int}
local notation "T" => Theory l sock w cap tools
local notation "S" => State (FieldAbstractType l sock w cap tools)
set_option maxHeartbeats 5000000

def linked (th : T) (s : S) := «C::linkSafe» th s = true ∧
  s.«C::client».clock.lastTry ≤ s.«C::client».clock.time ∧ s.«C::client».notices.length ≤ 1

theorem links {th : T} {src dst : S} (h : linked th src) (st : Step th src dst) : linked th dst := by
  have zero (xs : Quint.Set Int) (hx : Quint.Set.size xs = 0) : xs = Quint.Set.ofList [] := by
    simp [Quint.Set.size] at hx
    exact (Std.ExtTreeSet.eq_empty_iff_size_eq_zero (t := xs)).mpr hx
  have window (f : Int → Bool) : (src.«C::client».notices.filter f).length ≤ 1 :=
    Nat.le_trans (List.length_filter_le _ _) h.2.2
  let recent := fun x => decide (src.«C::client».clock.time - x < 5)
  let times := src.«C::client».notices
  let out := if ((times.filter recent).length : Int) < 1 then times.filter recent ++ [src.«C::client».clock.time] else times
  have size : out.length ≤ 1 := by
    unfold out
    split
    · simp only [List.length_append, List.length_cons, List.length_nil]; omega
    · exact h.2.2
  have kept : ((out.filter recent).length : Int) ≤ 1 := by
    have sub := List.length_filter_le recent out
    omega
  have next := window (fun x => decide (src.«C::client».clock.time + 1 - x < 5))
  dsimp only [out,times,recent] at size kept
  cases st <;> simp [linked,«C::linkSafe»,«C::period»,«C::rate»,«C::notifyDelay»,
    «Connection::willing»,«Connection::up»,«Timer::pulse»,Quint.List.length,Quint.List.select,
    FieldRepresentation.get,getFrom] at *
  all_goals try grind (splits := 26) only
  all_goals repeat' split
  all_goals simp_all
  all_goals try grind only

def socketSafe (th : T) (s : S) :=
  (∀ i ∈ s.«C::client».due, i ∈ s.«C::client».held) ∧ 0 < l ∧ «P::newestOnly» th s = true ∧ «P::retryBound» th s = true ∧
  s.«C::client».socket = «P::active» th s ∧
  (s.«P::delivered» = true → s.«C::client».due = s.«C::old».held) ∧
  (s.«P::event» = "message" ∧ s.«P::delivered» ≠ true → s.«C::client» = s.«C::old»)

theorem presence {th : T} {src dst : S} (h : socketSafe th src) (st : Step th src dst) : socketSafe th dst := by
  have zero (xs : Quint.Set Int) (hx : Quint.Set.size xs = 0) : xs = Quint.Set.ofList [] := by
    simp [Quint.Set.size] at hx
    exact (Std.ExtTreeSet.eq_empty_iff_size_eq_zero (t := xs)).mpr hx
  cases st <;> simp [«Connection::up»,socketSafe,«P::newestOnly»,«P::retryBound»,«P::active»,«P::lifetime»,
    FieldRepresentation.get,getFrom,Quint.Set.ofList,Quint.Set.size] at *
  all_goals try grind
  have dueEmpty : src.«C::client».held.size = 0 → src.«C::client».due = ∅ := by
    intro z
    apply Std.ExtTreeSet.ext_mem; intro i; simp
    have none := zero _ z
    grind
  all_goals try grind

theorem connectedCrew {th : T} {s : S} (hr : (relationalTransitionSystem l sock w cap tools).reachable th s) :
    linked th s ∧ socketSafe th s := by
  apply reachable_induction (fun th s => linked th s ∧ socketSafe th s) _ _ th s hr
  · intro _ _ _ hi; cases hi
    simp [linked,«C::linkSafe»,«C::rate»,«C::notifyDelay»,«Connection::asleep»,«Timer::zero»,Quint.List.length,
      Quint.List.select,socketSafe,«P::newestOnly»,«P::retryBound»,«P::active»,«P::lifetime»,«Presence::offline»,
      FieldRepresentation.get,getFrom,Quint.Set.ofList,Quint.Set.size] at *
    omega
  · intro _ _ _ _ h st; exact ⟨links h.1 st,presence h.2 st⟩
end Crew
