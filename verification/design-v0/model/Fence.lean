import Quint
import Steps
quint_module "Pipeline.qnt"

variable {a b : Int} {ids : Quint.Set Int} {t : Target}

def fenced (_ : Theory a ids b t) (s : State (FieldAbstractType a ids b t)) :=
  (s.sys.r2 ≠ s.prev.r2 ∨ s.verb = "write") →
    «Protocol::active» s.prev.cp.latest s.prev.now = true ∧ s.prev.cp.latest.token = s.prev.worker.lease

theorem checkpointFence_holds : holds% checkpointFence := by
  intro _ _ _ _ th s hr
  apply reachable_induction fenced _ _ th s hr
  · intro _ _ _ hi; cases hi; simp [fenced]
  · intro _ _ _ _ h step
    cases step <;> simp [fenced,cp,w,n,FieldRepresentation.get,getFrom] at *
    grind only

set_option maxHeartbeats 2000000

theorem admitted (j : Job) (r : Request) (n : Int) (op : r.op = .Upload)
    (ok : («Protocol::respond» («Protocol::view» j r n) r n).code = "ok") :
    «Protocol::active» j.latest n = true ∧ j.latest.token = r.token := by
  let v := «Protocol::view» j r n
  have valid : «Protocol::active» v.latest n = true ∧ v.latest.token = r.token := by
    change («Protocol::respond» v r n).code = "ok" at ok
    have gate : «Protocol::gate» v r ≠ "ok" := by
      unfold «Protocol::gate»; repeat' split
      all_goals decide
    simp [«Protocol::respond»,op,«Protocol::report»,«Protocol::decision»,«Protocol::active»] at ok ⊢
    repeat' split at ok
    all_goals grind
  unfold v «Protocol::view» «Protocol::expire» at valid
  repeat' split at valid
  all_goals first | exact valid | simp [«Protocol::active»,«Protocol::abortJob»] at valid

theorem cancelCannotRenew (j : Job) (n due : Int) :
    let out := «Protocol::transact» j («Protocol::request» .Cancel 0 0) n (j.latest.token+2) due
    «Protocol::active» out.latest n = true →
      «Protocol::active» j.latest n = true ∧ out.latest.token = j.latest.token := by
  simp [«Protocol::transact»,«Protocol::request»,«Protocol::touch»,«Protocol::respond»,«Protocol::view»,
    «Protocol::gate»,«Protocol::admin»,«Protocol::decision»,«Protocol::commit»]
  unfold «Protocol::expire»
  repeat' split
  all_goals simp [«Protocol::active»,«Protocol::abortJob»] at * <;> grind

def interval (_ : Theory a ids b t) (s : State (FieldAbstractType a ids b t)) :=
  ((s.verb = "tx" ∧ s.sys.net.wire = "r2") →
    «Protocol::active» s.prev.cp.latest s.prev.now = true ∧ s.prev.cp.latest.token = s.prev.net.msg.token) ∧
  (((s.prev.net.wire = "r2" ∧ s.sys.net.wire = "r2") ∧
    (s.sys.cp.latest.token = s.sys.worker.lease ∧ «Protocol::active» s.sys.cp.latest s.sys.now = true)) →
    «Protocol::active» s.prev.cp.latest s.prev.now = true ∧ s.prev.cp.latest.token = s.prev.worker.lease)

theorem uploadInterval_holds : holds% uploadInterval := by
  intro a ids b t th s hr
  apply reachable_induction interval _ _ th s hr
  · intro _ _ _ hi; cases hi; simp [interval,initial,link]
  · intro _ src _ _ h step
    have cancel := cancelCannotRenew src.sys.cp src.sys.now (src.sys.now+b)
    have auth := admitted src.sys.cp («Protocol::withStorageFor» src.sys.cp
      {src.sys.net.msg with socket := src.sys.net.socket} (Quint.Map.keys src.sys.r2)) src.sys.now
    cases step <;> simp [interval,cp,w,n,conn,link,FieldRepresentation.get,getFrom] at *
    all_goals first | (solve | grind only) | skip
    all_goals simp [«Protocol::active»,«Protocol::withStorageFor»] at *
    all_goals repeat' split
    all_goals simp_all <;> grind (splits := 20) only

#print axioms uploadInterval_holds
#print axioms checkpointFence_holds
end Pipeline
