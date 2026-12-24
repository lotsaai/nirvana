import Quint
import Steps
quint_module "Pipeline.qnt"
set_option maxHeartbeats 6000000
variable {a b : Int} {ids : Quint.Set Int} {t : Target}

theorem tokenGrowth (j : Job) (r : Request) (n due : Int) :
    let out := «Protocol::transact» j r n (j.latest.token+2) due
    j.latest.token ≤ out.latest.token ∧
    (out.latest.token ≠ j.latest.token → out.latest.eid = out.latest.token+1) := by
  let v := «Protocol::view» j r n
  let u := «Protocol::touch» v r n due
  have hv : v.latest.token = j.latest.token := by
    unfold v «Protocol::view» «Protocol::expire»; repeat' split
    all_goals rfl
  have hu : u.latest.token = j.latest.token := by unfold u «Protocol::touch»; split <;> exact hv
  simp only [«Protocol::transact»]
  generalize «Protocol::respond» («Protocol::view» j r n) r n = d
  rw [show «Protocol::touch» («Protocol::view» j r n) r n due = u from rfl]
  cases d.change <;> simp [«Protocol::commit»,«Protocol::grant»,«Protocol::abortJob»,hu] <;> split <;> simp [hu] <;> omega

def objectsOK (x : World) :=
  x.worker.id ≤ x.cp.latest.token+1 ∧
  (∀ i ∈ Quint.Map.keys x.r2, i ≤ x.cp.latest.token+1) ∧
  (x.net.wire = "grant" → x.net.code = "granted" → x.net.award.eid ≤ x.cp.latest.token+1 ∧ x.net.award.eid ∉ Quint.Map.keys x.r2) ∧
  (x.worker.io.object = true ↔ x.worker.id ∈ Quint.Map.keys x.r2) ∧
  (x.worker.io.ack = true → x.worker.io.object = true) ∧
  (x.net.wire = "response" → x.net.msg.op = .Upload → x.net.code = "ok" ∨ x.net.code = "cancelling" → x.worker.io.object = true) ∧
  (x.net.wire = "download" → x.net.msg.op = .Read) ∧
  (x.net.wire = "r2" → x.net.msg.op = .Upload)

theorem objectsStep {th : Theory a ids b t} {src dst : State (FieldAbstractType a ids b t)}
    (h : objectsOK src.sys) (step : Step th src dst) : objectsOK dst.sys := by
  have grow (r : Request) := tokenGrowth src.sys.cp r src.sys.now (src.sys.now+b)
  have granted (r : Request) (op : r.op = .Claim) (ans : («Protocol::respond» («Protocol::view» src.sys.cp r src.sys.now) r src.sys.now).code = "granted") :
      («Protocol::transact» src.sys.cp r src.sys.now (src.sys.cp.latest.token+2) (src.sys.now+b)).latest.token ≠ src.sys.cp.latest.token := by
    let v := «Protocol::view» src.sys.cp r src.sys.now
    change («Protocol::respond» v r src.sys.now).code = "granted" at ans
    have dec : («Protocol::respond» v r src.sys.now).change = .Allocate ∧ «Protocol::terminal» v.phase = false := by
      unfold «Protocol::respond» at *
      simp [op,«Protocol::gate»,«Protocol::admin»,«Protocol::available»,«Protocol::decision»] at ans ⊢
      repeat' split at ans
      all_goals simp_all [«Protocol::terminal»] <;> grind
    simp [«Protocol::transact»,show «Protocol::view» src.sys.cp r src.sys.now = v from rfl,dec.1,«Protocol::touch»,op,«Protocol::commit»,dec.2,«Protocol::grant»]; omega
  have grantTrue := granted { («Protocol::request» .Claim src.sys.net.requesting 0) with socket := true } rfl
  have grantFalse := granted { («Protocol::request» .Claim src.sys.net.requesting 0) with socket := false } rfl
  clear granted
  have notCancel (j : Job) (r : Request) (op : r.op = .Upload) : («Protocol::respond» j r src.sys.now).code ≠ "cancelling" := by
    simp [«Protocol::respond»,op,«Protocol::decision»]
    unfold «Protocol::gate»; repeat' split
    all_goals simp_all [«Protocol::admin»,«Protocol::decision»]
  cases step <;> simp [w,g,f,n,conn,cp,FieldRepresentation.get,getFrom] at *
  all_goals first | exact h | skip
  all_goals simp [objectsOK,initial,link,unassigned,«Transfer::initialIO»,«Transfer::applyIO»] at h ⊢
  all_goals first | (solve | grind (splits := 32) only) | skip
  all_goals try simp [acknowledge,«Protocol::withStorageFor»,«Protocol::request»] at *
  all_goals repeat' split
  all_goals try simp [«Transfer::applyIO»]
  all_goals try grind (splits := 36) only

theorem uploadConsistent_holds : holds% uploadConsistent := by
  intro a ids b t th s hr
  have h : objectsOK s.sys ∧ ∀ i ∈ Quint.Map.keys s.prev.r2, i ∈ Quint.Map.keys s.sys.r2 := by
    apply reachable_induction (fun _ (s : State (FieldAbstractType a ids b t)) => objectsOK s.sys ∧ ∀ i ∈ Quint.Map.keys s.prev.r2, i ∈ Quint.Map.keys s.sys.r2) _ _ th s hr
    · intro _ _ _ hi; cases hi
      simp [objectsOK,initial,link,unassigned,«Transfer::initialIO»,«Protocol::fresh»,«Protocol::emptyAttempt»,Quint.Map.ofList,Quint.Map.empty]
    · intro _ _ _ _ h step
      refine ⟨objectsStep h.1 step,?_⟩
      cases step <;> simp <;> grind
  exact ⟨⟨h.1.2.2.2.1,h.1.2.2.2.2.1⟩,h.2⟩
#print axioms uploadConsistent_holds
