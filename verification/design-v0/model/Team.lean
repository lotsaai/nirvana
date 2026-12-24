import Quint
import Slots
import CrewNetwork
import CrewJournal
quint_module "Crew.qnt"

theorem crewSafe_holds : holds% crewSafe := by
  intro l sock w cap tools th s hr
  obtain ⟨h,p⟩ := connectedCrew hr
  have j := journal hr
  have a := accounted_holds l sock w cap tools th s hr
  simp [linked,socketSafe] at h p
  obtain ⟨_,_,newest,bound,socket,delivered,ignored⟩ := p
  refine ⟨⟨⟨⟨⟨⟨⟨?_,?_⟩,newest⟩,bound⟩,a⟩,socket⟩,delivered⟩,?_⟩
  · have link := h.1
    simp [«C::linkSafe»,FieldRepresentation.get,getFrom] at link ⊢
    repeat' apply And.intro
    all_goals grind (splits := 35) only
  · simp [«J::safeJournal»,FieldRepresentation.get,getFrom] at j ⊢
    repeat' apply And.intro
    all_goals grind (splits := 35) only
  · simpa [FieldRepresentation.get,getFrom] using ignored
#print axioms crewSafe_holds
end Crew
