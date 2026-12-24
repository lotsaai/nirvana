import Quint
quint_module "Ledger.qnt"

def Accounted (j : Job) : Prop :=
  0 ≤ j.latest.token ∧
  (j.latest.release = Release.Live → j.latest.token > 0 ∧ «Protocol::terminal» j.phase ≠ true) ∧
  (j.phase = .Leased ∨ j.phase = .Running ∨ j.phase = .Cancelling → j.latest.release = .Live) ∧
  (j.latest.result = true → j.latest.token > 0 ∧ «Protocol::terminal» j.phase = true) ∧
  j.settlements = (if j.latest.result then 1 else 0)

theorem accountedView (j : Job) (r : Request) (n : Int) (h : Accounted j) :
    Accounted («Protocol::view» j r n) ∧ («Protocol::view» j r n).latest.token = j.latest.token := by
  unfold «Protocol::view» «Protocol::expire»
  repeat' split
  all_goals first | exact ⟨h,rfl⟩ | (simp [Accounted, «Protocol::terminal», «Protocol::abortJob»] at *; grind)

def ordinary (j : Job) (d : Decision) :=
  d.change = .Keep ∨ d.change = .Erase ∨ d.change = .Abort ∨ d.change = .Allocate ∨ j.latest.release = Release.Live

theorem ordinaryIf {c : Prop} [Decidable c] {x y : Decision} (j : Job)
    (hx : ordinary j x) (hy : ordinary j y) : ordinary j (if c then x else y) := by
  split <;> assumption

theorem ordinaryDecision (j : Job) (r : Request) (n : Int) (h : Accounted j) :
    ordinary j («Protocol::respond» j r n) := by
  by_cases live : j.latest.release = Release.Live
  · simp [ordinary, live]
  have hl : j.phase ≠ .Leased := fun e => live (h.2.2.1 (Or.inl e))
  have hr : j.phase ≠ .Running := fun e => live (h.2.2.1 (Or.inr (Or.inl e)))
  simp [«Protocol::respond»,live,hl,hr]
  repeat' apply ordinaryIf
  all_goals simp [ordinary,«Protocol::decision»]

theorem accountedStep (j : Job) (r : Request) (n due : Int) (h : Accounted j) :
    Accounted («Protocol::transact» j r n (j.latest.token+2) due) := by
  let v := «Protocol::view» j r n
  let u := «Protocol::touch» v r n due
  have hv : Accounted v := (accountedView j r n h).1
  have hu : Accounted u ∧ u.latest.release = v.latest.release := by
    unfold u «Protocol::touch»; split <;> exact ⟨hv,rfl⟩
  have he := ordinaryDecision v r n hv
  change Accounted («Protocol::commit» u r («Protocol::respond» v r n).change (j.latest.token+2) due)
  generalize hx : «Protocol::respond» v r n = a at he ⊢
  by_cases ht : «Protocol::terminal» u.phase = true
  · simpa [«Protocol::commit»,ht] using hu.1
  have nr : u.latest.result = false := Bool.eq_false_iff.mpr fun x => ht (hu.1.2.2.2.1 x).2
  have nz := h.1
  have pos := hu.1.2.1
  have count := hu.1.2.2.2.2
  have token := hu.1.1
  have release := hu.2
  clear_value u
  clear_value v
  have past := hu.1.2.2.1
  simp [nr] at count
  unfold ordinary at he
  cases e : a.change <;> simp [e] at he <;>
    simp [Accounted,«Protocol::commit»,«Protocol::grant»,«Protocol::emptyAttempt»,«Protocol::abortJob»,ht,nr,count,token]
  all_goals repeat' split
  all_goals try simp [«Protocol::terminal»] at *
  all_goals grind
