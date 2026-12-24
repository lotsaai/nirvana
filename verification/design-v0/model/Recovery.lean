import Quint
quint_module "Pipeline.qnt" (temporalProps := [noStall, sixFailures])
#gen_steps
set_option maxHeartbeats 2400000
variable {a b : Int} {ids : Quint.Set Int} {t : Target}

def reaped (v : String) := (v = "kill" ∨ v = "crash") ∨ v = "obtain"
def stoppedRun (v : String) := ((v = "abort" ∨ v = "ended") ∨ v = "built") ∨ v = "halt"
def freshOutput (v : String) := v = "output" ∨ v = "otherOutput"
def effects (_ : Theory a ids b t) (s : State (FieldAbstractType a ids b t)) :=
  a > 0 ∧ ((reaped s.verb → ¬s.sys.worker.group.leader = true) ∧
    (stoppedRun s.verb → s.sys.worker.group.stop ≠ "")) ∧
    (freshOutput s.verb → s.sys.now-s.sys.worker.group.lastOutput < a)

theorem recoveryEffects_holds : holds% recoveryEffects := by
  intro _ _ _ _ th s hr
  have h : effects th s := by
    apply reachable_induction effects _ _ th s hr
    · intro _ _ _ hi; cases hi; simp [effects,reaped,stoppedRun,freshOutput]; assumption
    · intro _ _ _ _ h step
      have pos := h.1
      cases step
      case stutter => exact h
      all_goals simp [effects,reaped,stoppedRun,freshOutput,g,w,n,unassigned,«Runtime::quiet»,
        «Runtime::progress»,«Runtime::stopGroup»,FieldRepresentation.get,getFrom,pos] <;> grind only
  exact h.2

theorem distinctWorld {x y : World} (h : x ≠ y) : Quint.Set.ofList [x] ≠ Quint.Set.ofList [y] := by
  intro eq
  have mem : x ∈ Quint.Set.ofList [x] := by simp
  rw [eq] at mem
  exact h (by simpa using mem)

theorem noStall_holds : holds_temporal% noStall := by
  intro a ids b t th ha e hi hn
  let alive := fun (i : Nat) => (e i).sys.worker.group.leader = true
  let stopping := fun (i : Nat) => (e i).sys.worker.group.stop ≠ ""
  let recent := fun (i : Nat) => (e i).sys.now - (e i).sys.worker.group.lastOutput < a
  have facts (i : Nat) : ((reaped (e i).verb → ¬alive i) ∧ (stoppedRun (e i).verb → stopping i)) ∧
      (freshOutput (e i).verb → recent i) := by
    have hr := Quint.Obligation.reachable_of_behavior (sys := relationalTransitionSystem a ids b t) (th := th) (e := e) ha hi hn i
    exact recoveryEffects_holds a ids b t th _ hr
  rintro ⟨⟨detection,control⟩,reap⟩ i stalled
  change ∃ k, ¬alive (0+i+k) ∨ recent (0+i+k)
  by_contra never
  have stuck (j : Nat) : alive (0+i+j) ∧ ¬recent (0+i+j) := by
    constructor
    · exact Classical.byContradiction fun dead => never ⟨j,Or.inl dead⟩
    · exact fun fresh => never ⟨j,Or.inr fresh⟩
  have running (j : Nat) : (e (0+i+j)).sys.worker.group.stop = "" := by
    by_contra stopped
    have leader := (stuck j).1
    rw [Nat.add_assoc] at stopped leader
    obtain ⟨k,gone⟩ := reap (i+j) ⟨leader,stopped⟩
    exact (facts _).1.1 gone (by simpa [Nat.add_assoc] using (stuck (j+k)).1)
  have ready : ∃ b : Nat, ∀ j : Nat, continueWork th (e (0+i+b+j)) = true := by
    by_cases h : ∀ j : Nat, continueWork th (e (0+i+j)) = true
    · exact ⟨0,h⟩
    have missed : ∃ j : Nat, continueWork th (e (0+i+j)) ≠ true := by
      apply Classical.byContradiction
      intro none
      exact h fun j => Classical.byContradiction fun no => none ⟨j,no⟩
    obtain ⟨b,hb⟩ := missed
    have leader := (stuck b).1
    have working := running b
    rw [Nat.add_assoc] at hb leader working
    obtain ⟨k,(gone|stop)|back⟩ := control (i+b) ⟨⟨leader,working⟩,by simpa [Lentil.state_pred,continueWork,conn,w,FieldRepresentation.get,getFrom,Nat.add_assoc] using hb⟩
    · exact False.elim ((facts _).1.1 gone (by simpa [Nat.add_assoc] using (stuck (b+k)).1))
    · exact False.elim ((facts _).1.2 stop (by simpa [Nat.add_assoc] using running (b+k)))
    · exact ⟨b+k,fun j => by simpa [Lentil.state_pred,continueWork,conn,w,FieldRepresentation.get,getFrom,Nat.add_assoc] using back j⟩
  obtain ⟨b,ready⟩ := ready
  let base := 0+i+b
  obtain ⟨j,hd⟩ := detection (by
    refine ⟨base,?_⟩; intro m
    unfold Lentil.tl_enabled Lentil.state_pred Lentil.enabled
    refine ⟨_,?_,?_,?_,?_,?_,?_,?_,rfl⟩
    all_goals rw [Nat.zero_add]
    all_goals have env := ready m
    all_goals have live := stuck (b+m)
    all_goals have clear := running (b+m)
    all_goals rw [← Nat.add_assoc (0+i) b m] at live clear
    all_goals try apply distinctWorld
    all_goals simp [base,alive,recent,continueWork,«Runtime::stalled»,g,w,n,conn,FieldRepresentation.get,getFrom] at *
    all_goals try grind only) base
  simp [Lentil.action_pred] at hd
  obtain ⟨_,_,_,_,_,_,_,hd⟩ := hd
  have changed := congrArg (fun z => z.sys.worker.group.stop) hd
  have clear := running (b+j+1)
  simp [base,g,w,FieldRepresentation.get,getFrom,Nat.add_assoc] at changed clear
  rw [clear] at changed
  change (if _ then "tool" else "hang") = "" at changed
  split at changed <;> contradiction

theorem actualStep (th : Theory a ids b t) (s u : State (FieldAbstractType a ids b t))
    (hs : (relationalTransitionSystem a ids b t).next th s u) : Step th s u := by
  simp [relationalTransitionSystem,RelationalTransitionSystem.next,Next] at hs
  obtain ⟨label,tr⟩ := hs
  cases label <;> simp [NextAct] at tr
  all_goals simp only [
    pick__claiming_issueClaim_channel_change.ext.derived_eq, pick__claiming_decideClaim_change.ext.derived_eq, pick__claiming_receiveClaim_channel_change.ext.derived_eq,
    pick__claiming_receiveClaim_change.ext.derived_eq, performWork_fetch_save_change.ext.derived_eq, performWork_prepare_save_change.ext.derived_eq,
    performWork_beginRecovery_save_change.ext.derived_eq, performWork_rebuild_save_change.ext.derived_eq, performWork_recoverMessage_save_change.ext.derived_eq,
    performWork_launch_save_change.ext.derived_eq, performWork_session_save_change.ext.derived_eq, performWork_stopped_save_change.ext.derived_eq,
    performWork_uploaded_save_change.ext.derived_eq, performWork_publisher_save_change.ext.derived_eq, performWork_built_save_change.ext.derived_eq,
    performWork_checkpoint_save_change.ext.derived_eq, performWork_push_change.ext.derived_eq, performWork_pushed_change.ext.derived_eq,
    performWork_findPush_save_change.ext.derived_eq, performWork_ensurePR_change.ext.derived_eq, performWork_prAnswered_save_change.ext.derived_eq,
    performWork_verifyPR_save_change.ext.derived_eq, performWork_destroy_save_change.ext.derived_eq, performWork_storeResult_save_change.ext.derived_eq,
    reports_enqueue_channel_change.ext.derived_eq, reports_send_channel_change.ext.derived_eq, reports_transaction_change.ext.derived_eq,
    reports_writeR2_change.ext.derived_eq, reports_readR2_channel_change_28.ext.derived_eq, reports_readR2_channel_change_29.ext.derived_eq,
    reports_deliver_change.ext.derived_eq, reports_missing_change.ext.derived_eq, supervise_detect_save_change.ext.derived_eq,
    supervise_kill_save_change.ext.derived_eq, supervise_sweep_save_change.ext.derived_eq, supervise_restartRun_save_change.ext.derived_eq,
    supervise_exhausted_save_change.ext.derived_eq, supervise_honourStop_save_change.ext.derived_eq, supervise_cancelledRun_save_change.ext.derived_eq,
    supervise_renewing_issueRenew_channel_change.ext.derived_eq, supervise_renewing_decideRenew_change.ext.derived_eq, supervise_renewing_receiveRenew_channel_change.ext.derived_eq,
    supervise_reopen_channel_change.ext.derived_eq, faults_retryClaim_channel_change.ext.derived_eq, faults_abandonClaim_channel_change.ext.derived_eq,
    faults_decideClaim_change.ext.derived_eq, faults_decideRenew_change.ext.derived_eq, faults_duplicate_change.ext.derived_eq,
    faults_undoCreate_save_change.ext.derived_eq, faults_childCrash_save_change.ext.derived_eq, faults_failedSetup_save_change.ext.derived_eq,
    faults_retryableFailure_change.ext.derived_eq, faults_disconnect_change_52.ext.derived_eq, faults_disconnect_change_53.ext.derived_eq,
    faults_requestCancel_change.ext.derived_eq, faults_conflict_change.ext.derived_eq, faults_forgeError_change_56.ext.derived_eq,
    faults_forgeError_change_57.ext.derived_eq,
    faults_replace_supersede_change.ext.derived_eq, agentEnd_endWith_save_change.ext.derived_eq, output_save_change_60.ext.derived_eq,
    output_save_change_61.ext.derived_eq, otherOutput_save_change.ext.derived_eq, status_change.ext.derived_eq,
    clockPulse_elapse_change.ext.derived_eq, remoteAdvance_change.ext.derived_eq, publisherSession_save_change.ext.derived_eq, stutter.ext.derived_eq,
    clockPulse_changes.ext.derived_eq, detect_changes.ext.derived_eq, detect_changes1.ext.derived_eq, kill_changes.ext.derived_eq,
    sweep_changes.ext.derived_eq, restartRun_changes.ext.derived_eq, exhausted_changes.ext.derived_eq] at tr
  all_goals repeat' obtain ⟨_,tr⟩ := tr
  all_goals try subst u
  all_goals constructor <;> assumption

def running (x : Work) := x.stage = "work" ∨ x.stage = "publisher"
def watch (x : Work) := x.group.leader = true ∧ x.group.stop = ""
def suspended (x : Work) := x.retryHang = true ∧ (x.group.stop = "tool" ∨ x.group.stop = "hang")
def managed (x : Work) := running x ∧ (watch x ∨ suspended x)
def stoppedFailed (x : Work) := ((x.agentEnded = true ∧ x.outcome = .Failed) ∧ x.stage = "stopping") ∧ x.group.stop = "failed"
def waitFor (limit : Int) (x : World) : Nat := (x.worker.group.lastOutput + limit - x.now).toNat
def budget (limit : Int) (x : World) : Nat :=
  (5-x.worker.group.resumes).toNat * (limit.toNat+4) +
    (if x.worker.group.stop = "" then 3 + waitFor limit x else if x.worker.group.leader then 2 else if x.worker.group.tools then 1 else 0)

def interference (v : String) := v = "output" ∨ v = "otherOutput" ∨ v = "crash" ∨ v = "ended" ∨ v = "built" ∨
    v = "halt" ∨ v = "obtain" ∨ v = "launch" ∨ v = "publisher" ∨ v = "stored" ∨ v = "deliver"

def advances (a : Int) (x y : World) :=
  managed y.worker ∧ (budget a y < budget a x ∨ (budget a y = budget a x ∧ y.worker.group = x.worker.group ∧
      (x.worker.group.leader ≠ true → y.worker.hasSession = x.worker.hasSession)))

theorem advanceStep {th : Theory a ids b t} {s u : State (FieldAbstractType a ids b t)}
    (h : managed s.sys.worker) (step : Step th s u) (steady : ¬interference u.verb) :
    stoppedFailed u.sys.worker ∨ advances a s.sys u.sys := by
  cases step <;> simp [w,g,conn,n,f,cp,FieldRepresentation.get,getFrom,interference] at *
  all_goals first | (solve | exact Or.inr ⟨h,Or.inr ⟨rfl,rfl,fun _ => rfl⟩⟩) | skip
  all_goals have notPush : s.sys.worker.stage ≠ "push" := by have st := h.1; unfold running at st; grind
  all_goals try simp [notPush]
  all_goals simp [advances,managed,running,watch,suspended,stoppedFailed,«Runtime::resume»,«Runtime::spawn»,«Runtime::stopGroup»,«Runtime::quiet»,«Runtime::idle»,recovering,g,w,FieldRepresentation.get,getFrom] at *
  all_goals first | (solve | grind only) | skip
  all_goals try simp [budget,waitFor,«Runtime::resume»,«Runtime::spawn»,«Runtime::stopGroup»,«Runtime::quiet»]
  all_goals try grind only
  all_goals
    refine ⟨h.1,Or.inl ?_⟩
    rw [show (5-s.sys.worker.group.resumes).toNat = (5-(s.sys.worker.group.resumes+1)).toNat+1 by omega, Nat.add_mul, Nat.one_mul]
    omega

theorem eventuallyFlat (r : Nat → Nat) (drop : ∀ n, r (n+1) ≤ r n) :
    ∃ i, ∀ n, r (i+n) = r i := by
  suffices aux : ∀ bound i, r i = bound → ∃ k, ∀ n, r (k+n) = r k from aux _ 0 rfl
  intro bound
  induction bound using Nat.strongRecOn with
  | ind bound ih =>
    intro i eq
    by_cases smaller : ∃ j, r j < bound
    · obtain ⟨j,h⟩ := smaller
      exact ih _ h j rfl
    refine ⟨i,?_⟩
    intro n
    induction n with
    | zero => rfl
    | succ n step =>
      have low : ¬ r (i+n+1) < bound := fun h => smaller ⟨_,h⟩
      have le := drop (i+n)
      rw [← Nat.add_assoc]; omega

def serviceable (x : World) :=
  ((x.net.daemon = true ∧ x.net.lost ≠ true) ∧ (x.net.cancel ≠ true ∨ x.worker.agentEnded = true)) ∧
    (x.worker.stage ≠ "publisher" ∨ ((connected x.net = true ∧ (x.cp.latest.token = x.worker.lease ∧
      «Protocol::active» x.cp.latest x.now = true)) ∧ x.net.lost ≠ true))

theorem sixFailures_holds : holds_temporal% sixFailures := by
  intro a ids b t th ha e hi hn h i start
  obtain ⟨⟨⟨⟨⟨ticks,detection⟩,kill⟩,sweep⟩,resume⟩,exhaust⟩ := h
  have ready (j : Nat) : serviceable (e (i+j)).sys ∧ ¬interference (e (i+j)).verb := by
    have env := start.2 j
    simp [Lentil.state_pred,FieldRepresentation.get,getFrom,silent,continueWork,publishable,mine,online,
      g,w,cp,n,conn,Quint.Set.ofList,serviceable,interference] at env ⊢
    grind only
  change ∃ j : Nat, stoppedFailed (e (0+i+j)).sys.worker
  rw [Nat.zero_add]
  by_contra never
  have next (j : Nat) (active : managed (e (i+j)).sys.worker) :=
    (advanceStep active (actualStep th _ _ (hn (i+j))) (ready (j+1)).2).resolve_left (fun bad => never ⟨j+1,bad⟩)
  have allRun (j : Nat) : managed (e (i+j)).sys.worker := by
    induction j with
    | zero =>
      have launch := start.1
      rw [Nat.zero_add] at launch
      exact ⟨launch.2,Or.inl launch.1⟩
    | succ j ih => exact (next j ih).1
  obtain ⟨k,flat⟩ := eventuallyFlat (fun j => budget a (e (i+j)).sys) (by
    intro j; have move := (next j (allRun j)).2
    rw [← Nat.add_assoc]; omega)
  let base := i+k
  have frozen (j : Nat) : (e (base+j)).sys.worker.group = (e base).sys.worker.group := by
    induction j with
    | zero => rfl
    | succ j ih =>
      have eq := (flat (j+1)).trans (flat j).symm
      rw [← Nat.add_assoc k j,← Nat.add_assoc i (k+j)] at eq
      have same := ((next (k+j) (allRun _)).2.resolve_left (by omega)).2.1
      dsimp [base] at *
      rw [← Nat.add_assoc (i+k) j, Nat.add_assoc i k j]
      exact same.trans (by simpa [Nat.add_assoc] using ih)
  have conditions (j : Nat) : serviceable (e (base+j)).sys ∧ managed (e (base+j)).sys.worker := by
    dsimp [base]; rw [Nat.add_assoc]; exact ⟨(ready _).1,allRun _⟩
  have fixed (j : Nat) : budget a (e (base+j)).sys = budget a (e base).sys := by
    dsimp [base]; rw [Nat.add_assoc]; exact flat j
  rcases (allRun k).2 with active | paused
  · have clk := ticks (by
      refine ⟨base,?_⟩; intro j
      unfold Lentil.tl_enabled Lentil.state_pred Lentil.enabled
      refine ⟨_,?_,?_,rfl⟩
      · decide
      · apply distinctWorld; intro eq; have same := congrArg World.now eq; simp [n,getFrom,FieldRepresentation.get] at same; omega) base
    obtain ⟨j,hc⟩ := clk
    simp [Lentil.action_pred] at hc
    obtain ⟨_,_,hc⟩ := hc
    have advanced := congrArg (fun z => z.sys.now) hc
    change (e (base+j)).sys.now + 1 = (e (base+j+1)).sys.now at advanced
    have stale (m : Nat) : «Runtime::stalled» (e (base+m)).sys.worker.group (e (base+m)).sys.now a = true := by
      have x := fixed j
      have y := fixed (j+1)
      have z := fixed m
      change watch (e base).sys.worker at active
      simp only [budget,waitFor,frozen,active.2,if_true] at x y z
      rw [← Nat.add_assoc base j 1] at y
      simp [«Runtime::stalled»,frozen]
      omega
    have det := detection (by
      refine ⟨base,?_⟩; intro m
      unfold Lentil.tl_enabled Lentil.state_pred Lentil.enabled
      refine ⟨_,?_,?_,?_,?_,?_,?_,?_,rfl⟩
      all_goals rw [Nat.zero_add]
      all_goals have avail := (conditions m).1
      all_goals have leader := (frozen m)
      all_goals change watch (e base).sys.worker at active
      all_goals first | exact stale m | apply distinctWorld | skip
      all_goals simp [serviceable,watch,g,w,conn,FieldRepresentation.get,getFrom] at *
      all_goals try grind only) base
    obtain ⟨m,hd⟩ := det
    simp [Lentil.action_pred] at hd
    obtain ⟨_,_,_,_,_,_,_,hd⟩ := hd
    have changed := congrArg (fun z => z.sys.worker.group.stop) hd
    change watch (e base).sys.worker at active
    simp [g,w,FieldRepresentation.get,getFrom] at changed
    have eq := frozen (m+1)
    rw [← Nat.add_assoc] at eq
    rw [eq,active.2] at changed
    change (if _ then "tool" else "hang") = "" at changed
    split at changed <;> contradiction
  · change suspended (e base).sys.worker at paused
    have reason := paused.2
    have cap : (e base).sys.worker.group.resumes ≤ 5 := by
      have reach := Quint.Obligation.reachable_of_behavior (sys := relationalTransitionSystem a ids b t)
        (th := th) (e := e) ha hi hn base
      apply reachable_induction (fun _ s => s.sys.worker.group.resumes ≤ 5) _ _ th (e base) reach
      · intro _ _ _ init; cases init; simp [initial,unassigned,«Runtime::quiet»]
      · intro _ _ _ _ old step
        cases step <;> simp [w,g,conn,cp,f,FieldRepresentation.get,getFrom,unassigned,«Runtime::resume»,«Runtime::spawn»,
          «Runtime::stopGroup»,«Runtime::quiet»,«Runtime::progress»] at *
        all_goals first | (solve | grind only) | skip
        all_goals try unfold acknowledge
        all_goals repeat' split
        all_goals simp_all <;> grind only
    by_cases lead : (e base).sys.worker.group.leader = true
    · obtain ⟨j,hj⟩ := kill (by
        refine ⟨base,?_⟩; intro m
        unfold Lentil.tl_enabled Lentil.state_pred Lentil.enabled
        refine ⟨_,?_,?_,?_,?_,rfl⟩
        all_goals rw [Nat.zero_add]
        all_goals have env := conditions m
        all_goals have eq := frozen m
        all_goals try apply distinctWorld
        all_goals simp [serviceable,managed,watch,suspended,running,recovering,«Runtime::idle»,«Runtime::resume»,
          «Runtime::spawn»,«Runtime::quiet»,«Runtime::stopGroup»,g,w,n,conn,cp,publishable,mine,online,
          Quint.Set.ofList,FieldRepresentation.get,getFrom] at *
        all_goals try grind only) base
      simp [Lentil.action_pred] at hj
      obtain ⟨_,_,_,_,hj⟩ := hj
      have change := congrArg (fun z => z.sys.worker.group.leader) hj
      change false = (e (base+j+1)).sys.worker.group.leader at change
      have same := frozen (j+1)
      rw [← Nat.add_assoc] at same
      rw [same] at change
      grind only
    by_cases tools : (e base).sys.worker.group.tools = true
    · obtain ⟨j,hj⟩ := sweep (by
        refine ⟨base,?_⟩; intro m
        unfold Lentil.tl_enabled Lentil.state_pred Lentil.enabled
        refine ⟨_,?_,?_,?_,?_,?_,rfl⟩
        all_goals rw [Nat.zero_add]
        all_goals have env := conditions m
        all_goals have eq := frozen m
        all_goals try apply distinctWorld
        all_goals simp [serviceable,managed,watch,suspended,running,recovering,«Runtime::idle»,«Runtime::resume»,
          «Runtime::spawn»,«Runtime::quiet»,«Runtime::stopGroup»,g,w,n,conn,cp,publishable,mine,online,
          Quint.Set.ofList,FieldRepresentation.get,getFrom] at *
        all_goals try grind only) base
      simp [Lentil.action_pred] at hj
      obtain ⟨_,_,_,_,_,hj⟩ := hj
      have change := congrArg (fun z => z.sys.worker.group.tools) hj
      change false = (e (base+j+1)).sys.worker.group.tools at change
      have same := frozen (j+1)
      rw [← Nat.add_assoc] at same
      rw [same] at change
      grind only
    have session (j : Nat) : (e (base+j)).sys.worker.hasSession = (e base).sys.worker.hasSession := by
      induction j with
      | zero => rfl
      | succ j ih =>
        have eq := (flat (j+1)).trans (flat j).symm
        rw [← Nat.add_assoc k j,← Nat.add_assoc i (k+j)] at eq
        have same := ((next (k+j) (allRun _)).2.resolve_left (by omega)).2.2
        have off := frozen j
        have idle : (e (i+(k+j))).sys.worker.group.leader ≠ true := by
          rw [← Nat.add_assoc,off]; exact lead
        dsimp [base] at ih ⊢
        rw [← Nat.add_assoc (i+k) j, Nat.add_assoc i k j]
        exact (same idle).trans (by simpa [Nat.add_assoc] using ih)
    by_cases limit : (e base).sys.worker.group.resumes = 5 ∨ (e base).sys.worker.hasSession ≠ true
    · obtain ⟨j,hj⟩ := exhaust (by
        refine ⟨base,?_⟩; intro m
        unfold Lentil.tl_enabled Lentil.state_pred Lentil.enabled
        refine ⟨_,?_,?_,?_,?_,?_,?_,?_,?_,?_,rfl⟩
        all_goals rw [Nat.zero_add]
        all_goals have env := conditions m
        all_goals have eq := frozen m
        all_goals have sameSession := session m
        all_goals try apply distinctWorld
        all_goals simp [serviceable,managed,watch,suspended,running,recovering,«Runtime::idle»,«Runtime::resume»,
          «Runtime::spawn»,«Runtime::quiet»,«Runtime::stopGroup»,g,w,n,conn,cp,publishable,mine,online,
          Quint.Set.ofList,FieldRepresentation.get,getFrom] at *
        all_goals try grind only) base
      simp [Lentil.action_pred] at hj
      obtain ⟨_,_,_,_,_,_,_,_,_,hj⟩ := hj
      have change := congrArg (fun z => z.sys.worker.group.stop) hj
      change "failed" = (e (base+j+1)).sys.worker.group.stop at change
      have same := frozen (j+1)
      rw [← Nat.add_assoc] at same
      rw [same] at change
      rcases reason with why|why <;> rw [why] at change <;> contradiction
    · obtain ⟨j,hj⟩ := resume (by
        refine ⟨base,?_⟩; intro m
        unfold Lentil.tl_enabled Lentil.state_pred Lentil.enabled
        refine ⟨_,?_,?_,?_,?_,?_,?_,?_,?_,?_,?_,?_,rfl⟩
        all_goals rw [Nat.zero_add]
        all_goals have env := conditions m
        all_goals have eq := frozen m
        all_goals have sameSession := session m
        all_goals try apply distinctWorld
        all_goals simp [serviceable,managed,watch,suspended,running,recovering,«Runtime::idle»,«Runtime::resume»,
          «Runtime::spawn»,«Runtime::quiet»,«Runtime::stopGroup»,g,w,n,conn,cp,publishable,mine,online,
          Quint.Set.ofList,FieldRepresentation.get,getFrom] at *
        all_goals try grind only) base
      simp [Lentil.action_pred] at hj
      obtain ⟨_,_,_,_,_,_,_,_,_,_,_,hj⟩ := hj
      have change := congrArg (fun z => z.sys.worker.group.leader) hj
      change true = (e (base+j+1)).sys.worker.group.leader at change
      have same := frozen (j+1)
      rw [← Nat.add_assoc] at same
      rw [same] at change
      grind only
#print axioms recoveryEffects_holds
#print axioms noStall_holds
#print axioms sixFailures_holds
end Pipeline
