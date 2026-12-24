import Quint
quint_module "Pipeline.qnt"
#gen_steps
set_option maxHeartbeats 3200000
variable {a b : Int} {ids : Quint.Set Int} {t : Target}

def queued (c : Link) := (c.wire = "request" ∨ c.wire = "response" ∨ c.wire = "download" ∨ c.wire = "r2") → c.pending = true

def readReady (x : Work) (c : Link) :=
  ((x.stage = "fetch" ∨ x.stage = "check" ∨ x.stage = "read") → x.io.ran = false ∧ x.ws = false) ∧
  ((c.pending = true ∧ c.msg.op = .Read) → c.msg.eid = x.origin ∧ x.io.ran = false ∧ x.ws = false ∧
    x.stage ≠ "ready" ∧ x.stage ≠ "check" ∧ x.stage ≠ "fetch" ∧ x.stage ≠ "message")

def readyState (_ : Theory a ids b t) (s : State (FieldAbstractType a ids b t)) :=
  queued s.sys.net ∧ readReady s.sys.worker s.sys.net

def received (_ : Theory a ids b t) (s : State (FieldAbstractType a ids b t)) :=
  (((s.verb = "obtain" → s.sys.worker.origin = s.prev.net.award.recovery.origin) ∧
    (((s.verb = "deliver" ∧ s.prev.net.msg.op = Op.Read) ∧ s.prev.net.code = "ok") ∧ s.sys.worker.origin ≠ 0 →
       (((¬(s.sys.worker.io.ran = true ∨ s.sys.worker.ws = true) ∧
       s.prev.net.msg.eid = s.sys.worker.origin) ∧ s.sys.worker.data.origin = s.sys.worker.origin) ∧
       s.prev.net.file.outcome = s.sys.worker.outcome) ∧ s.prev.net.file.session = s.sys.worker.data.session)) ∧
    (s.verb = "prepare" → s.sys.worker.origin = 0)) ∧ (s.verb = "fetch" → ¬s.prev.forge.flight = true)

theorem readiness (th : Theory a ids b t) (s : State (FieldAbstractType a ids b t))
    (hr : (relationalTransitionSystem a ids b t).reachable th s) : readyState th s ∧ received th s := by
  apply reachable_induction (fun th s => readyState th s ∧ received th s) _ _ th s hr
  · intro _ _ _ hi; cases hi
    simp [received,refOf,readyState,queued,readReady,initial,unassigned,link]
  · intro _ _ _ _ h step
    replace h := h.1
    cases step <;> simp [received,refOf,readyState,queued,readReady,unavailable,canFetch,w,conn,n,g,f,cp,FieldRepresentation.get,getFrom,
      unassigned,link,«Transfer::initialIO»,«Transfer::applyIO»] at *
    all_goals first | (solve | grind only) | skip
    all_goals try simp [nextReport,needsStart,w,conn,FieldRepresentation.get,getFrom,forWork,«Protocol::request»,acknowledge]
    all_goals repeat' split
    all_goals (try simp [«Transfer::applyIO»])
    all_goals grind only

theorem takeoverData_holds : holds% takeoverData := by
  intro _ _ _ _ th s hr
  exact (readiness th s hr).2

def absence (x : World) :=
  (x.worker.origin ≠ 0 → x.worker.io.ran = false) ∧
  (x.worker.stage = "ready" → x.worker.origin = 0) ∧
  (x.net.wire = "response" → x.net.code = "missing" → x.net.msg.eid ∉ Quint.Map.keys x.r2) ∧
  (x.net.wire = "r2" ∨ x.net.wire = "download" → x.net.code = "ok")

def rerun (_ : Theory a ids b t) (s : State (FieldAbstractType a ids b t)) :=
  ((s.prev.worker.origin ≠ 0 ∧ s.sys.worker.origin = 0) ∧ s.verb ≠ "obtain" →
    ((s.verb = "deliver" ∧ s.prev.net.msg.op = Op.Read) ∧ s.prev.worker.remote = 0) ∧
      ((s.prev.net.code = "missing" ∧ s.prev.worker.origin ∉ Quint.Map.keys s.prev.r2) ∨
       (s.prev.net.code = "ok" ∧ s.prev.net.file.diff = -1)))

-- Only the object read can report absence; protocol refusals never do.
theorem presentIf {p : Prop} [Decidable p] {x y : Decision}
    (hx : x.code ≠ "missing") (hy : y.code ≠ "missing") : (if p then x else y).code ≠ "missing" := by split <;> assumption

theorem noMissing (j : Job) (r : Request) (n : Int) : («Protocol::respond» j r n).code ≠ "missing" := by
  have gate : «Protocol::gate» j r ≠ "missing" := by
    unfold «Protocol::gate»; repeat' split
    all_goals decide
  simp [«Protocol::respond»]
  repeat' apply presentIf
  all_goals simp [«Protocol::decision»,gate]
  all_goals split <;> simp

theorem rerunOnlyIfUnavailable_holds : holds% rerunOnlyIfUnavailable := by
  intro a ids b t th s hr
  have h : readyState th s ∧ absence s.sys ∧ rerun th s := by
    apply reachable_induction (fun th s => readyState th s ∧ absence s.sys ∧ rerun th s) _ _ th s hr
    · intro _ _ _ hi; cases hi
      simp [readyState,queued,readReady,initial,unassigned,link,absence,rerun]
    · intro _ _ _ _ h step
      cases step <;> simp [readyState,queued,readReady,absence,rerun,unavailable,noMissing,w,conn,n,g,f,cp,FieldRepresentation.get,getFrom,
        unassigned,link,«Transfer::initialIO»,«Transfer::applyIO»] at *
      all_goals first | (solve | grind only) | skip
      all_goals try simp [nextReport,needsStart,w,conn,FieldRepresentation.get,getFrom,forWork,«Protocol::request»,acknowledge]
      all_goals repeat' split
      all_goals try simp [«Transfer::applyIO»]
      all_goals grind only
  exact ⟨fun ne => by have no := h.2.1.1 ne; simp [w,FieldRepresentation.get,getFrom,no],h.2.2⟩
#print axioms rerunOnlyIfUnavailable_holds
#print axioms takeoverData_holds
end Pipeline
