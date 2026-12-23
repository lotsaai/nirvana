import Quint
import Local
quint_module "Dispatch.qnt"
#gen_steps

theorem rowSafe (j : Job) (x : Transaction) (i l : Int) (h : Safe j) :
    Safe (affected j x i l) ∧ («Protocol::terminal» j.phase = true → affected j x i l = j) := by
  unfold affected
  split
  · exact ⟨h, fun _ => rfl⟩
  split
  · exact transactionSafe _ _ _ _ _ h
  split
  · exact viewSafe j («Protocol::request» .Inspect 0 0) x.atTime h
  · exact ⟨h, fun _ => rfl⟩

variable {l : Int} {c : Quint.Map Int Spec} {os : Quint.Set Bid}
def inv (_ : Theory l c os) (s : State (FieldAbstractType l c os)) : Prop :=
  ∀ i ∈ Quint.Map.keys c,
    Safe (Quint.Map.get s.books i) ∧
    («Protocol::terminal» (Quint.Map.get s.previous i).phase = true →
      Quint.Map.get s.books i = Quint.Map.get s.previous i) ∧
    Quint.Map.get s.books i = affected (Quint.Map.get s.previous i) s.tx i l

theorem fleetInd (th : Theory l c os) (s : State (FieldAbstractType l c os))
    (hr : (relationalTransitionSystem l c os).reachable th s) : inv th s := by
  apply reachable_induction inv _ _ th s hr
  · intro _ _ _ initial
    cases initial
    intro i hi
    simp only [Quint.Map.get_mapBy _ hi]
    exact ⟨by simp [Safe, «Protocol::fresh», «Protocol::emptyAttempt»], fun _ => trivial, rfl⟩
  · intro _ _ _ _ h step
    cases step <;> intro i hi <;> simp only [applyAll, Quint.Map.get_mapBy _ hi]
    all_goals
      have hh := (h i hi).1
      exact ⟨(rowSafe _ _ _ _ hh).1,(rowSafe _ _ _ _ hh).2,trivial⟩

theorem fleetBounds_holds : holds% fleetBounds := by
  intro _ _ _ th s hr i hi
  have h := fleetInd th s hr i hi
  exact ⟨⟨⟨atMostOne _ (fun a => decide (a.release = Release.Live))
      (by simp; exact fun _ e => Or.inl e) h.1,
    atMostOne _ (fun a => «Protocol::active» a s.clock)
      (by simp [«Protocol::active»]; intros; left; assumption) h.1⟩, h.1.2.1⟩, h.2.1⟩

theorem frame_holds : holds% frame := by
  intro _ _ _ th s hr i hi
  have e := (fleetInd th s hr i hi).2.2
  refine ⟨⟨?_,?_⟩,?_⟩
  · intro ha
    change ¬ s.tx.admitted = true at ha
    have hf := Bool.eq_false_iff.mpr ha
    simp [affected,hf] at e
    exact e
  · rintro ⟨ha,hn⟩
    change s.tx.admitted = true at ha
    change i ∉ s.tx.targets at hn
    simp [affected,ha,hn] at e
    change Quint.Map.get s.books i = (if decide (s.tx.msg.op = Op.Claim) = true then «Protocol::expire» (Quint.Map.get s.previous i) s.tx.atTime else Quint.Map.get s.previous i)
    by_cases hc : s.tx.msg.op = Op.Claim <;> simp [hc] at e ⊢ <;> exact e
  · rintro ⟨ha,hy⟩
    change s.tx.admitted = true at ha
    change i ∈ s.tx.targets at hy
    simp [affected,ha,hy] at e
    exact e

#print axioms rowSafe
#print axioms fleetInd
end Dispatch
