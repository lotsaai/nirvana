import Quint
import Coupling
import JoinedWork
quint_module "Joined.qnt"
set_option maxHeartbeats 6000000
variable {d p l w tip r a period : Int} {q : Publication} {opened : Bool}
local notation "S" => State (FieldAbstractType d p l w tip r opened a period q)
local notation "T" => Theory d p l w tip r opened a period q
theorem coherent_holds : holds% coherent := by
  intro d p l w tip r opened a period q th s hr
  obtain ⟨⟨hc,ht⟩,hs,hw⟩ := coupledNetwork hr
  obtain ⟨work,path⟩ := joinedWork hr
  simp [connectionSafe,restSafe,resumedOK] at hc ht hs
  refine ⟨⟨⟨⟨⟨⟨hc.1,?_⟩,hc.2.2.1⟩,ht.1⟩,ht.2.1⟩,?_⟩,?_⟩
  · have link := hc.2.1
    simp [«C::linkSafe»,FieldRepresentation.get,getFrom] at link ⊢
    repeat' apply And.intro
    all_goals try grind (splits := 35) only
  · intro attach
    obtain ⟨once,session,continues,identity,lease⟩ := hs attach
    refine ⟨⟨⟨⟨⟨⟨once,session⟩,continues⟩,?_⟩,identity⟩,lease⟩,?_⟩
    · have localWork := work.2 attach
      have steps := path attach
      simp [runningOK,messageOK,«P::w»,«P::conn»,«P::f»,«P::g»,FieldRepresentation.get,getFrom] at localWork steps ⊢
      repeat' apply And.intro
      all_goals try grind (splits := 34) only
    · have same := hw.2.1 attach
      simp [«P::w»,«P::conn»,FieldRepresentation.get,getFrom]
      exact Bool.eq_iff_iff.mpr (by simpa using same)
  · rintro ⟨request,notWaiting⟩
    have net := hw.2.2 request
    exact ⟨net.1,net.2.resolve_right notWaiting⟩
#print axioms coherent_holds
