import Quint
quint_module "Resume.qnt"
#gen_steps
set_option maxHeartbeats 1500000

theorem once_holds : holds% once := by
  intro a b c d f g h th s hr
  let safe := fun (_ : Theory a b c d f g h) (x : State (FieldAbstractType a b c d f g h)) =>
    (x.local.entries = [] ∨ x.local.entries = [(f,g)]) ∧ (x.local.recorded = true → x.local.entries = [(f,g)])
  have fact : safe th s := by
    apply reachable_induction safe _ _ th s hr
    · intro _ _ _ hi; cases hi; simp [safe,initial]
    · intro _ _ _ _ h step
      obtain ⟨old,history⟩ := h
      cases step <;> rcases old with old|old <;> simp [safe,initial,Quint.List.select,Quint.List.length,old] at history ⊢
      all_goals repeat' split
      all_goals simp_all <;> grind
  change Quint.List.length s.local.entries ≤ 1 ∧ (s.local.recorded = true → s.local.entries = [(f,g)])
  obtain ⟨empty|same,hist⟩ := fact
  · exact ⟨by simp [empty,Quint.List.length],hist⟩
  · exact ⟨by simp [same,Quint.List.length],hist⟩

variable {files : Quint.Map Int Int} {agents : Quint.Set Int} {life who rid txt : Int} {q : Publication}
def increasing (j : Job) (rid : Int) :=
  let trail := j.prior.foldl nextId (rid,true)
  trail.2 = true ∧
    ((j.latest.token = 0 ∧ j.prior = []) ∨
      (j.latest.token ≠ 0 ∧ j.latest.eid = j.latest.token+1 ∧ j.latest.token > trail.1 ∧ j.latest.token > rid))

theorem extendLog (j : Job) (rid who t due : Int) (h : increasing j rid)
    (later : t > rid ∧ (j.latest.token ≠ 0 → t > j.latest.token+1)) (positive : rid > 0) :
    increasing («Protocol::grant» j who t due) rid := by
  simp [increasing,«Protocol::grant»,nextId] at h ⊢
  split
  · have nil : j.prior = [] := by grind
    simp [nil]; omega
  · simp [nextId]; grind

theorem notAllocIf {c : Prop} [Decidable c] {x y : Decision}
    (hx : x.change ≠ .Allocate) (hy : y.change ≠ .Allocate) : (if c then x else y).change ≠ .Allocate := by
  split <;> assumption

theorem notAlloc (j : Job) (r : Request) (n : Int) (other : r.op ≠ .Claim) :
    («Protocol::respond» j r n).change ≠ .Allocate := by
  simp [«Protocol::respond»,other,«Protocol::decision»]
  repeat' apply notAllocIf
  all_goals simp

theorem idEffect (j : Job) (rid n t due : Int) (r : Request) (h : increasing j rid)
    (pos : rid > 0) (valid : r.op = .Claim → t > rid ∧ (j.latest.token ≠ 0 → t > j.latest.token+1)) :
    increasing («Protocol::transact» j r n t due) rid := by
  let v := «Protocol::view» j r n
  let u := «Protocol::touch» v r n due
  have view : increasing v rid ∧ v.latest.token = j.latest.token := by
    unfold v «Protocol::view» «Protocol::expire»
    repeat' split
    all_goals exact ⟨h,rfl⟩
  have touch : increasing u rid ∧ u.latest.token = j.latest.token := by
    unfold u «Protocol::touch»; split <;> exact view
  change increasing («Protocol::commit» u r («Protocol::respond» v r n).change t due) rid
  have alloc : («Protocol::respond» v r n).change = .Allocate → r.op = .Claim :=
    fun eq => Classical.byContradiction fun bad => notAlloc v r n bad eq
  generalize he : («Protocol::respond» v r n).change = e at alloc ⊢
  unfold «Protocol::commit»
  split
  · exact touch.1
  cases e
  case Allocate => apply extendLog _ _ _ _ _ touch.1 _ pos; rw [touch.2]; exact valid (alloc rfl)
  all_goals exact touch.1

def idsOK (_ : Theory files agents life who rid txt q) (s : State (FieldAbstractType files agents life who rid txt q)) :=
  0 < rid ∧ increasing s.child rid

theorem freshAttempts_holds : holds% freshAttempts := by
  intro files agents life who rid txt q th s hr
  have h : idsOK th s := by
    apply reachable_induction idsOK _ _ th s hr
    · intro _ _ _ hi; cases hi; simp [idsOK,increasing,«Protocol::fresh»,«Protocol::emptyAttempt»]; assumption
    · intro _ src _ _ h step
      cases step
      all_goals first | exact h | refine ⟨h.1,idEffect _ _ _ _ _ _ h.2 h.1 ?_⟩
      all_goals simp [«Protocol::request»]
      all_goals have ord : increasing src.child rid := h.2
      all_goals simp [increasing] at ord
      all_goals first | omega | (split <;> grind)
  change ((«Protocol::rows» s.child).foldl nextId (rid,true)).2 = true
  have ord := h.2
  simp [increasing] at ord
  unfold «Protocol::rows»
  split <;> (try simp [nextId]) <;> grind
def Server (j : Job) (who token : Int) (q : Publication) (recorded : Bool) :=
  j.source = q.origin ∧ j.phase ≠ .Publishing ∧ token ≤ j.latest.token ∧
  (token = j.latest.token → token ≠ 0 → j.latest.owner = who) ∧
  (j.phase = .Running → j.latest.started = true) ∧
  (j.latest.started = true → recorded = true ∧ j.latest.agent = q.harness ∧ j.latest.sid = q.session)

theorem preserve (j : Job) (who token : Int) (q : Publication) (recorded : Bool) (r : Request) (n due : Int)
    (server : Server j who token q recorded)
    (kind : r.op ≠ Op.Claim ∧ r.op ≠ Op.Publish)
    (start : r.op = .Start → recorded = true ∧ r.agent = q.harness ∧ r.sid = q.session) :
    Server («Protocol::transact» j r n 0 due) who token q recorded := by
  let v := «Protocol::view» j r n
  let u := «Protocol::touch» v r n due
  have hv : Server v who token q recorded := by
    unfold v «Protocol::view» «Protocol::expire»
    repeat' split
    all_goals simp [Server,«Protocol::abortJob»] at * <;> grind
  have hu : Server u who token q recorded := by
    unfold u «Protocol::touch»; split <;> exact hv
  let decision := «Protocol::respond» v r n
  have passive : decision.change ≠ .Record ∧ (decision.change = .Begin → r.op = .Start) := by
    have separate {condition : Prop} [Decidable condition] {x y : Decision}
        (hx : x.change ≠ .Record ∧ (x.change = .Begin → r.op = .Start))
        (hy : y.change ≠ .Record ∧ (y.change = .Begin → r.op = .Start)) :
        (if condition then x else y).change ≠ .Record ∧ ((if condition then x else y).change = .Begin → r.op = .Start) := by
      split <;> assumption
    by_cases hs : r.op = .Start
    · simp [decision,«Protocol::respond»,hs,«Protocol::decision»]
      repeat' split
      all_goals simp
    · simp only [decision,«Protocol::respond»]
      simp only [show decide (r.op = Op.Start) = false by simp [hs],
        show decide (r.op = Op.Publish) = false by simp [kind.2], Bool.false_and, Bool.false_eq_true, ite_false]
      repeat' apply separate
      all_goals simp [«Protocol::decision»]
  have other : decision.change ≠ .Allocate := notAlloc _ _ _ kind.1
  change Server («Protocol::commit» u r decision.change 0 due) who token q recorded
  unfold «Protocol::commit»
  split
  · exact hu
  cases hc : decision.change <;> simp [hc] at other passive
  all_goals simp [Server,«Protocol::abortJob»] at hu ⊢ <;> grind

theorem acquireGrant (j : Job) (w t n due : Int) (queued : j.phase = .Queued) :
    «Protocol::transact» j («Protocol::request» .Claim w 0) n t due = «Protocol::grant» j w t due := by
  have e : «Protocol::expire» j n = j := by simp [«Protocol::expire»,queued]
  simp [«Protocol::transact»,«Protocol::touch»,«Protocol::view»,«Protocol::respond»,«Protocol::available»,
    «Protocol::admin»,«Protocol::request», «Protocol::gate», «Protocol::shaped», «Protocol::decision»,
    «Protocol::commit», «Protocol::terminal»,queued,e]

theorem takeoverGrant (j : Job) (w t n due : Int)
    (changed : («Protocol::transact» j («Protocol::request» .Claim w 0) n t due).latest.token ≠ j.latest.token) :
    «Protocol::transact» j («Protocol::request» .Claim w 0) n t due = «Protocol::grant» («Protocol::expire» j n) w t due := by
  have e : («Protocol::expire» j n).latest.token = j.latest.token := by
    unfold «Protocol::expire»
    repeat' split
    all_goals rfl
  simp [«Protocol::transact»,«Protocol::touch»,«Protocol::view»,«Protocol::respond», «Protocol::admin»,
    «Protocol::request», «Protocol::gate», «Protocol::shaped», «Protocol::decision»,«Protocol::commit»] at changed ⊢
  repeat' split at changed
  all_goals simp_all [«Protocol::abortJob»]

theorem allowedRead (j : Job) (who token : Int) (q : Publication) (recorded : Bool)
    (r : Request) (n due : Int) (h : Server j who token q recorded)
    (op : r.op = .Read) (localToken : r.token = token) (later : due > n)
    (ok : («Protocol::respond» («Protocol::view» j r n) r n).code = "ok") :
    let row := («Protocol::transact» j r n 0 due).latest
    (((r.worker = who ∧ r.eid = q.origin) ∧ r.token = row.token) ∧ row.owner = who) ∧ «Protocol::active» row n = true := by
  let v := «Protocol::view» j r n
  change («Protocol::respond» v r n).code = "ok" at ok
  have g : «Protocol::gate» v r = "pass" := by
    apply Classical.byContradiction; intro bad
    simp [«Protocol::respond»,«Protocol::decision»,bad] at ok
    unfold «Protocol::gate» at ok
    repeat' split at ok
    all_goals contradiction
  have yes : v.latest.token = r.token ∧ v.latest.release = Release.Live ∧ n < v.latest.deadline ∧
      («Protocol::respond» v r n).change = .Keep := by
    simp [«Protocol::respond», «Protocol::decision»,«Protocol::report»,g,op] at ok ⊢
    grind
  have hv : v.latest.token = j.latest.token ∧ v.latest.owner = j.latest.owner ∧ v.phase ≠ .Publishing ∧ v.source = q.origin := by
    unfold v «Protocol::view» «Protocol::expire»
    repeat' split
    all_goals simp [«Protocol::abortJob»,Server] at * <;> grind
  have same : r.token = v.latest.token := yes.1.symm
  have valid : v.latest.owner = r.worker ∧ v.latest.token ≠ 0 ∧ r.eid = q.origin := by
    simp [«Protocol::gate», «Protocol::admin»,op,«Protocol::owns»,«Protocol::addresses»,same,hv.2.2.1,hv.2.2.2] at g
    grind
  have ow : v.latest.owner = who := hv.2.1.trans (h.2.2.2.1 (by grind) (by grind))
  simp only [«Protocol::transact»]
  have eq : «Protocol::view» j r n = v := rfl
  rw [eq]
  simp [«Protocol::commit»,yes.2.2.2,«Protocol::active»,«Protocol::touch»,«Protocol::admin»,op,same,yes.2.1,yes.2.2.1,g]
  repeat' split
  all_goals simp [yes.2.1,yes.2.2.1,ow,valid.1,valid.2.2,«Protocol::active»] <;> grind only

theorem noFile (j : Job) (r : Request) (n : Int) : («Protocol::respond» j r n).code ≠ "file" := by
  have branch {p : Prop} [Decidable p] {x y : Decision}
      (hx : x.code ≠ "file") (hy : y.code ≠ "file") : (if p then x else y).code ≠ "file" := by
    split <;> assumption
  have gate : «Protocol::gate» j r ≠ "file" := by
    unfold «Protocol::gate»
    repeat' split
    all_goals decide
  simp [«Protocol::respond»]
  repeat' apply branch
  all_goals simp [«Protocol::decision»,gate]
  all_goals split <;> simp

def ClientOK (q : Publication) (x : Local) :=
  (x.base ≠ 0 → x.base = q.commitId) ∧ (x.file ≠ 0 → x.file = q.origin ∧ x.base = q.commitId) ∧
  (x.session ≠ 0 → ((x.base = q.commitId ∧ x.file = q.origin) ∧ x.session = q.session) ∧ x.harness = q.harness) ∧
  (x.recorded = true ∨ x.entries ≠ [] → x.session ≠ 0)

def replyState (_ : Theory files agents life who rid txt q) (s : State (FieldAbstractType files agents life who rid txt q)) :=
  life > 0 ∧ rid > 0 ∧ q.session > 0 ∧
  Server s.child who s.local.token q s.local.recorded ∧ ClientOK q s.local ∧
  (s.code = "file" → (((s.input.worker = who ∧ s.input.eid = q.origin) ∧ s.input.token = s.child.latest.token) ∧
    s.child.latest.owner = who) ∧ «Protocol::active» s.child.latest s.clock = true)

theorem replyInd (th : Theory files agents life who rid txt q) (s : State (FieldAbstractType files agents life who rid txt q))
    (hr : (relationalTransitionSystem files agents life who rid txt q).reachable th s) : replyState th s := by
  apply reachable_induction replyState _ _ th s hr
  · intro _ _ _ hi; cases hi
    simp [replyState,ClientOK,Server,initial,«Protocol::fresh»,«Protocol::emptyAttempt»] at *; grind
  · intro _ src _ _ h step
    obtain ⟨hl,hrid,hq,server,client,_⟩ := h
    cases step
    case acquire =>
      have queued : src.child.phase = .Queued := by assumption
      simp [replyState,hl,hrid,hq,acquireGrant _ _ _ _ _ queued,initial,ClientOK,Server,«Protocol::grant»,«Protocol::emptyAttempt»]
      simp [server.1,queued]
    case takeover =>
      rename_i _ _ changed
      rw [takeoverGrant _ _ _ _ _ changed]
      simp [replyState,hl,hrid,hq,client,Server,«Protocol::grant»,«Protocol::emptyAttempt»]
      have old := server.2.2.1
      unfold «Protocol::expire»
      repeat' split
      all_goals simp [«Protocol::abortJob»,server.1,server.2.1] <;> grind
    case cancel =>
      simp [replyState,hl,hrid,hq,client]
      exact preserve _ _ _ _ _ _ _ _ server (by simp [«Protocol::request»]) (by simp [«Protocol::request»])
    case confirm =>
      simp [replyState,hl,hrid,hq]
      have same := preserve _ _ _ _ _ («Protocol::request» .Renew who src.local.token) src.clock (src.clock+life) server
        (by simp [«Protocol::request»]) (by simp [«Protocol::request»])
      exact ⟨same,client,fun bad => (noFile _ _ _ bad).elim⟩
    case reportStart =>
      simp [replyState,hl,hrid,hq,client]
      apply preserve _ _ _ _ _ _ _ _ server
      · simp [«Protocol::request»]
      · simp [ClientOK] at client
        simp [«Protocol::request»]; grind
    case download_read =>
      rename_i w _ eid _ _ _ base
      let r := { («Protocol::request» .Read w src.local.token) with eid := eid }
      let d := «Protocol::respond» («Protocol::view» src.child r src.clock) r src.clock
      have frame := preserve _ _ _ _ _ r src.clock (src.clock+life) server (by simp [r,«Protocol::request»]) (by simp [r,«Protocol::request»])
      by_cases ok : d.code = "ok" ∧ eid ∈ Quint.Map.keys files
      · have granted := allowedRead _ _ _ _ _ r src.clock (src.clock+life) server rfl rfl (by omega) ok.1
        have same : eid = q.origin := granted.1.1.1.2
        have valid : ClientOK q { src.local with file := eid } := by simp [ClientOK,same] at client ⊢; grind
        simp [d,r] at ok
        simp [replyState,hl,hrid,hq,ok.1,ok.2]
        exact ⟨frame,valid,granted⟩
      · simp [d,r] at ok
        simp [replyState,hl,hrid,hq,ok,noFile]
        repeat' split
        all_goals simp_all [noFile] <;> first | exact frame | exact ⟨frame,client⟩
    all_goals simp [replyState,hl,hrid,hq,Server,ClientOK,Quint.List.length] at * <;> grind

theorem readAuth_holds : holds% readAuth := by
  intro _ _ _ _ _ _ _ th s hr
  exact (replyInd th s hr).2.2.2.2.2
theorem sameSession_holds : holds% sameSession := by
  intro _ _ _ _ _ _ _ th s hr
  exact (replyInd th s hr).2.2.2.2.1.2.2.1
theorem continues_holds : holds% continues := by
  intro a b c d f g h th s hr running
  have server := (replyInd th s hr).2.2.2.1
  obtain ⟨marker,agent,sid⟩ := server.2.2.2.2.2 (server.2.2.2.2.1 running)
  exact ⟨⟨⟨marker,agent⟩,sid⟩,(once_holds a b c d f g h th s hr).2 marker⟩
#print axioms replyInd
#print axioms freshAttempts_holds
#print axioms once_holds
#print axioms readAuth_holds
#print axioms sameSession_holds
#print axioms continues_holds
end Resume
