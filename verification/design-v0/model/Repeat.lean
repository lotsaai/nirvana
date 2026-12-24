import Quint
import Steps
import Push
import Receipt
quint_module "Pipeline.qnt"
set_option maxHeartbeats 5500000
variable {a b : Int} {ids : Quint.Set Int} {t : Target}

def recordedEffect (j : Job) (r : Request) :=
  r.token < j.latest.token ∨ j.latest.token = r.token ∧ (j.latest.release ≠ .Live ∨ j.latest.result = true ∨
  ((r.op = .Start → j.latest.started = true) ∧
   (r.op = .Publish → j.latest.publishing = true) ∧
   (r.op = .Pushed → j.latest.pushed = r.confirmation) ∧
   (r.op = .Published → j.latest.published = r.confirmation) ∧ r.op ≠ .Finish))

def snapshot (j : Job) := (j.settlements,j.latest.publishing,j.latest.pushed,j.latest.published,j.latest.started)

theorem repeated (j : Job) (r : Request) (n due : Int) (seen : recordedEffect j r)
    (report : «Protocol::report» r.op = true) :
    snapshot («Protocol::transact» j r n (j.latest.token+2) due) = snapshot j ∧
    recordedEffect («Protocol::transact» j r n (j.latest.token+2) due) r := by
  let v := «Protocol::view» j r n
  have hv : snapshot v = snapshot j ∧ recordedEffect v r := by
    unfold v «Protocol::view» «Protocol::expire»; repeat' split
    all_goals simp [snapshot,recordedEffect,«Protocol::abortJob»] at * <;> grind only
  rw [← hv.1]
  let u := «Protocol::touch» v r n due
  have hu : snapshot u = snapshot v ∧ recordedEffect u r ∧ u.phase = v.phase ∧ u.latest.token = v.latest.token ∧
      u.latest.release = v.latest.release ∧ u.latest.result = v.latest.result := by
    unfold u «Protocol::touch»; split <;> exact ⟨rfl,hv.2,rfl,rfl,rfl,rfl⟩
  change snapshot («Protocol::commit» u r («Protocol::respond» v r n).change (j.latest.token+2) due) = _ ∧
    recordedEffect («Protocol::commit» u r («Protocol::respond» v r n).change (j.latest.token+2) due) r
  clear_value u
  clear_value v
  clear seen hv
  simp [«Protocol::report»] at report
  rcases report with ((((op|op)|op)|op)|op) <;>
    simp [«Protocol::respond»,op,«Protocol::decision»] <;> repeat' split
  all_goals simp [snapshot,recordedEffect,«Protocol::commit»,«Protocol::report»,op] at * <;> try split
  all_goals try simp at *
  all_goals try grind only

def streams (x : World) :=
  (x.net.wire = "r2" → x.net.msg.op = .Upload) ∧ (x.net.wire = "download" → x.net.msg.op = .Read)

theorem streamsStep {th : Theory a ids b t} {src dst : State (FieldAbstractType a ids b t)}
    (h : streams src.sys) (step : Step th src dst) : streams dst.sys := by
  cases step <;> simp [streams,link,w,conn,FieldRepresentation.get,getFrom] at *
  all_goals grind only

def replayed (x : World) :=
  x.net.wire = "response" → x.net.code = "ok" → «Protocol::report» x.net.msg.op = true → recordedEffect x.cp x.net.msg

theorem applied (j : Job) (r : Request) (n due : Int) (live : j.latest.release = .Live → «Protocol::terminal» j.phase ≠ true)
    (ok : («Protocol::respond» («Protocol::view» j r n) r n).code = "ok") (report : «Protocol::report» r.op = true) :
    recordedEffect («Protocol::transact» j r n (j.latest.token+2) due) r := by
  let v := «Protocol::view» j r n
  let u := «Protocol::touch» v r n due
  have hv : v.latest.release = .Live → «Protocol::terminal» v.phase ≠ true := by
    unfold v «Protocol::view» «Protocol::expire»; repeat' split
    all_goals first | exact live | simp [«Protocol::abortJob»,«Protocol::terminal»]
  have hu : u.phase = v.phase ∧ u.latest.token = v.latest.token ∧ u.latest.release = v.latest.release ∧
      u.latest.result = v.latest.result ∧ u.latest.publishing = v.latest.publishing ∧ u.latest.started = v.latest.started := by
    unfold u «Protocol::touch»; split <;> simp
  change recordedEffect («Protocol::commit» u r («Protocol::respond» v r n).change (j.latest.token+2) due) r
  change («Protocol::respond» v r n).code = "ok" at ok
  have gate : «Protocol::gate» v r ≠ "ok" := by
    unfold «Protocol::gate»; repeat' split
    all_goals decide
  clear_value u
  clear_value v
  simp [«Protocol::report»] at report
  rcases report with ((((op|op)|op)|op)|op) <;> simp [«Protocol::respond»,op,«Protocol::decision»] at ok ⊢
  all_goals repeat' split at ok
  all_goals simp [recordedEffect,«Protocol::commit»,op] at * <;> try grind only

theorem background (j : Job) (r other : Request) (n due : Int) (seen : recordedEffect j r)
    (op : other.op = .Cancel ∨ other.op = .Claim) :
    recordedEffect («Protocol::transact» j other n (j.latest.token+2) due) r := by
  let v := «Protocol::view» j other n
  have hv : recordedEffect v r ∧ v.latest.token = j.latest.token := by
    unfold v «Protocol::view» «Protocol::expire»; repeat' split
    all_goals simp [recordedEffect,«Protocol::abortJob»] at * <;> grind only
  change recordedEffect («Protocol::commit» («Protocol::touch» v other n due) other
    («Protocol::respond» v other n).change (j.latest.token+2) due) r
  clear_value v
  clear seen
  rcases op with op|op <;> simp [«Protocol::respond»,op,«Protocol::touch»,«Protocol::admin»]
  all_goals repeat' split
  all_goals simp [recordedEffect,«Protocol::decision»,«Protocol::commit»,«Protocol::grant»,«Protocol::abortJob»] at *
  all_goals try grind only

def frame (_ : Theory a ids b t) (s : State (FieldAbstractType a ids b t)) :=
  s.verb = "duplicate" ∧ s.prev.net.code = "ok" → snapshot s.sys.cp = snapshot s.prev.cp

theorem receiptEffect {th : Theory a ids b t} {src dst : State (FieldAbstractType a ids b t)}
    (stored : streams src.sys) (openJob : openRow src.sys.cp) (h : replayed src.sys) (step : Step th src dst) : replayed dst.sys ∧ frame th dst := by
  let x := src.sys
  let msg := x.net.msg
  let rpc := «Protocol::withStorageFor» x.cp {msg with socket := x.net.socket} (Quint.Map.keys x.r2)
  have ok := applied x.cp rpc x.now (x.now+b) (fun e => (openJob e).1)
  have stable (hw : x.net.wire = "response") (hc : x.net.code = "ok") (hr : «Protocol::report» msg.op = true) :=
    repeated x.cp («Protocol::withStorageFor» x.cp msg (Quint.Map.keys x.r2)) x.now (x.now+b) (h hw hc hr) hr
  have keep (r : Request) := background x.cp msg r x.now (x.now+b)
  unfold streams at stored
  cases step <;> simp [replayed,frame,w,n,conn,cp,link,FieldRepresentation.get,getFrom] at h ⊢
  all_goals first | exact h | skip
  all_goals simp [x,msg,rpc,«Protocol::withStorageFor»,«Protocol::request»,recordedEffect,conn,cp,w,n,FieldRepresentation.get,getFrom] at *
  all_goals first | (solve | grind (splits := 24) only) | (simp [«Protocol::report»] at *; grind only)

theorem replayEffect_holds : holds% replayEffect := by
  intro a ids b t th s hr
  have h : openRow s.sys.cp ∧ streams s.sys ∧ replayed s.sys ∧ frame th s := by
    apply reachable_induction (fun th s => openRow s.sys.cp ∧ streams s.sys ∧ replayed s.sys ∧ frame th s) _ _ th s hr
    · intro _ _ _ hi; cases hi; simp [streams,openRow,replayed,frame,initial,link,«Protocol::fresh»,«Protocol::emptyAttempt»]
    · intro _ src _ _ h step
      refine ⟨?_,streamsStep h.2.1 step,receiptEffect h.2.1 h.1 h.2.2.1 step⟩
      have tx (r : Request) := (writes src.sys.cp r src.sys.now (src.sys.now+b) h.1).1
      cases step <;> first | exact h.1 | apply tx
  intro given
  have same := h.2.2.2 given
  simp [snapshot] at same
  exact ⟨⟨⟨⟨same.1,same.2.1⟩,same.2.2.1⟩,same.2.2.2.1⟩,same.2.2.2.2⟩
#print axioms replayEffect_holds
#print axioms repeated
#print axioms applied
