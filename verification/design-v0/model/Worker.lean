import Quint
import Local
quint_module "Pipeline.qnt"
#gen_steps
set_option maxHeartbeats 3500000
variable {a b : Int} {ids : Quint.Set Int} {t : Target}
def basic (_ : Theory a ids b t) (s : State (FieldAbstractType a ids b t)) :=
  (s.verb = "resume" ∨ s.verb = "launch" → «Runtime::idle» s.prev.worker.group = true) ∧
  (s.sys.worker.group.groupSignal = true → s.sys.worker.group.sameIdentity = true ∧ s.sys.worker.group.leader = false) ∧
  (s.sys.worker.group.resumes ≤ 5 ∧ s.sys.worker.attempts ≤ 3) ∧
  ((s.prev.net.pending = true ∧ s.verb ≠ "deliver") ∧ s.verb ≠ "obtain" →
    s.sys.net.pending = true ∧ s.sys.net.msg = s.prev.net.msg)

theorem supervision (th : Theory a ids b t) (s : State (FieldAbstractType a ids b t))
    (hr : (relationalTransitionSystem a ids b t).reachable th s) : basic th s := by
  apply reachable_induction basic _ _ th s hr
  · intro _ _ _ hi; cases hi
    simp [basic,initial,unassigned,«Runtime::quiet»,link]
  · intro _ _ _ _ h step
    cases step <;> simp [basic, w, g, f, conn, cp, n, unassigned, «Runtime::quiet», «Runtime::resume», «Runtime::spawn»,
      «Runtime::progress», «Runtime::stopGroup», link, FieldRepresentation.get, getFrom] at *
    all_goals first | (solve | grind only) | skip
    all_goals try unfold acknowledge
    all_goals repeat' split
    all_goals simp_all <;> grind only

theorem quietWorkspace_holds : holds% quietWorkspace := by
  intro _ _ _ _ th s hr
  exact (supervision th s hr).1
theorem safeSignals_holds : holds% safeSignals := by
  intro _ _ _ _ th s hr
  exact fun h => ((supervision th s hr).2.1 h).1
theorem attemptLimit_holds : holds% attemptLimit := by
  intro _ _ _ _ th s hr
  exact (supervision th s hr).2.2.1
theorem durable_holds : holds% durable := by
  intro _ _ _ _ th s hr
  exact (supervision th s hr).2.2.2
def unique (_ : Theory a ids b t) (s : State (FieldAbstractType a ids b t)) :=
  Safe s.sys.cp ∧ s.sys.forge.opened ≤ 1 ∧ (s.sys.forge.pr = false → s.sys.forge.opened = 0)

theorem noDuplicate_holds : holds% noDuplicate := by
  intro _ _ _ _ th s hr
  have h : unique th s := by
    apply reachable_induction unique _ _ th s hr
    · intro _ _ _ hi; cases hi
      simp [unique,initial,Safe,«Protocol::fresh»,«Protocol::emptyAttempt»]
    · intro _ _ _ _ h step
      obtain ⟨saved,one,zero⟩ := h
      cases step <;> simp [unique,cp,n,f,w,conn,FieldRepresentation.get,getFrom]
      all_goals first | exact ⟨saved,one,zero⟩ | exact ⟨(transactionSafe _ _ _ _ _ saved).1,one,zero⟩ | grind only
  exact ⟨h.2.1,h.1.2.1⟩

def gated (_ : Theory a ids b t) (s : State (FieldAbstractType a ids b t)) :=
  ((((((((((s.verb = "publisher" ∨ s.verb = "stored") ∨ s.verb = "pr") ∨ s.verb = "verify") ∨
     s.verb = "rebuild") ∨ s.verb = "message") ∨ s.verb = "uploaded") ∨ s.verb = "built") ∨
     s.verb = "push") ∨ s.verb = "prAck") ∨ s.verb = "found") ∨
     ((s.verb = "checkpoint" ∨ s.verb = "destroy") ∧ ¬s.prev.worker.stage = "discard") →
    (connected s.prev.net = true ∧ «Protocol::active» s.prev.cp.latest s.prev.now = true) ∧
    s.prev.cp.latest.token = s.prev.worker.lease

theorem publicationFence_holds : holds% publicationFence := by
  intro _ _ _ _ th s hr
  apply reachable_induction gated _ _ th s hr
  · intro _ _ _ hi; cases hi; simp [gated]
  · intro _ _ _ _ h step
    cases step <;> simp [gated,publishable,online,mine,cp,w,n,conn,FieldRepresentation.get,getFrom] at * <;> grind only

def late (_ : Theory a ids b t) (s : State (FieldAbstractType a ids b t)) :=
  (s.verb = "cancel" ∧ s.prev.worker.agentEnded = true →
    s.sys.worker = s.prev.worker ∧ (s.prev.cp.phase = Status.Publishing → s.sys.cp = s.prev.cp)) ∧
  (s.verb = "halt" ∧ s.prev.worker.agentEnded = true → s.prev.net.lost = true)

theorem lateCancel_holds : holds% lateCancel := by
  intro _ _ _ _ th s hr
  apply reachable_induction late _ _ th s hr
  · intro _ _ _ hi; cases hi; simp [late]
  · intro _ _ _ _ h step
    cases step
    all_goals simp [late,cp,n,w,conn,FieldRepresentation.get,getFrom] at *
    all_goals first | (solve | grind only) | skip
    intro _ phase
    simp [«Protocol::transact»,«Protocol::view»,«Protocol::expire»,«Protocol::touch»,«Protocol::request»,
      «Protocol::admin»,«Protocol::respond»,«Protocol::gate»,«Protocol::decision»,«Protocol::commit»,phase]
#print axioms publicationFence_holds
#print axioms lateCancel_holds
#print axioms noDuplicate_holds
#print axioms supervision
#print axioms quietWorkspace_holds
#print axioms safeSignals_holds
#print axioms attemptLimit_holds
#print axioms durable_holds
end Pipeline
