import Quint
import Steps
import Local
quint_module "Pipeline.qnt"
set_option maxHeartbeats 5000000

-- A recorded push survives expiry, renewal and replacement, until settlement.
def evidence (j : Job) := «Protocol::terminal» j.phase = true ∨
  (j.phase = .Publishing ∧ j.latest.pushed.commitId ≠ 0)

theorem preservedPush (j : Job) (r : Request) (n d : Int) (old : evidence j) (op : r.op ≠ .Start) :
    evidence («Protocol::transact» j r n (j.latest.token+2) d) := by
  rcases old with endJob|⟨phase,pushed⟩
  · cases p : j.phase <;> simp [«Protocol::terminal»,p] at endJob
    simp [evidence,«Protocol::transact»,«Protocol::view»,«Protocol::expire»,«Protocol::touch»,«Protocol::commit»,«Protocol::terminal»,p]
  have view : «Protocol::view» j r n = j := by simp [«Protocol::view»,«Protocol::expire»,phase]
  have choice : let c := («Protocol::respond» j r n).change
                c ≠ .Begin ∧ c ≠ .Stop ∧ c ≠ .Erase ∧ (c = .PushRecord → r.confirmation.commitId ≠ 0) := by
    have nonzero : «Protocol::gate» j r = "pass" → r.op = .Pushed → r.confirmation.commitId ≠ 0 := by
      intro gate h
      simp [«Protocol::gate»,«Protocol::admin»,«Protocol::shaped»,h] at gate
      grind only
    simp [«Protocol::respond»,phase,op,«Protocol::decision»]
    grind (splits := 48) only
  simp only [«Protocol::transact»,view]
  generalize («Protocol::respond» j r n).change = c at choice ⊢
  unfold «Protocol::touch»
  split <;> cases c <;> simp [evidence,«Protocol::commit»,«Protocol::grant»,«Protocol::terminal»,
    «Protocol::abortJob»,phase,pushed] at choice ⊢ <;> grind only

theorem sawPush (j : Job) (r : Request) (n d : Int) (op : r.op = .Pushed)
    (valid : Safe j)
    (ok : («Protocol::respond» («Protocol::view» j r n) r n).code = "ok" ∨
      («Protocol::respond» («Protocol::view» j r n) r n).code = "cancelling") :
    evidence («Protocol::transact» j r n (j.latest.token+2) d) := by
  let v := «Protocol::view» j r n
  have gate : «Protocol::gate» v r = "pass" := by
    change («Protocol::respond» v r n).code = "ok" ∨ («Protocol::respond» v r n).code = "cancelling" at ok
    by_contra bad
    simp [«Protocol::respond»,bad,«Protocol::decision»] at ok
    unfold «Protocol::gate» at ok; repeat' split at ok
    all_goals simp_all
  have branch : r.confirmation.commitId ≠ 0 := by
    simp [«Protocol::gate»,«Protocol::shaped»,«Protocol::admin»,op] at gate
    grind only
  by_cases final : «Protocol::terminal» j.phase = true
  · exact preservedPush j r n d (.inl final) (by simp [op])
  have no : v.latest.result = false := by
    have result := unfinished j valid final
    unfold v «Protocol::view» «Protocol::expire»; repeat' split
    all_goals exact result
  change («Protocol::respond» v r n).code = "ok" ∨ («Protocol::respond» v r n).code = "cancelling" at ok
  simp [«Protocol::respond»,gate,op,no,«Protocol::decision»] at ok
  have phase : v.phase = .Publishing := by grind only
  simp only [«Protocol::transact»,show «Protocol::view» j r n = v from rfl]
  have assignment : («Protocol::respond» v r n).change = .PushRecord := by
    simp [«Protocol::respond»,op,no,gate,phase,«Protocol::decision»]; grind only
  rw [assignment]
  unfold «Protocol::touch»
  split <;> simp [evidence,«Protocol::commit»,phase,branch,«Protocol::terminal»]

theorem transfer (j : Job) (r : Request) (n d : Int) (op : r.op = .Claim)
    (answer : («Protocol::respond» («Protocol::view» j r n) r n).code = "granted") :
    let out := «Protocol::transact» j r n (j.latest.token+2) d
    out.latest.token ≠ j.latest.token ∧ (evidence j → out.latest.pushed.commitId ≠ 0) ∧
      (out.latest.pushed.commitId ≠ 0 → evidence out) := by
  let v := «Protocol::view» j r n
  have phase : evidence j → evidence v := by
    unfold v «Protocol::view» «Protocol::expire»; repeat' split
    all_goals simp [evidence,«Protocol::abortJob»,«Protocol::terminal»] at * <;> grind
  change («Protocol::respond» v r n).code = "granted" at answer
  have rule : («Protocol::respond» v r n).change = .Allocate ∧ (v.phase = .Publishing ∨ v.phase = .Queued) := by
    simp [«Protocol::respond»,op,«Protocol::gate»,«Protocol::admin»,«Protocol::available»,«Protocol::decision»] at answer ⊢
    grind only
  simp [«Protocol::transact»,show «Protocol::view» j r n = v from rfl,rule.1,«Protocol::touch»,op,«Protocol::commit»]
  rcases rule.2 with eq | eq <;> simp [«Protocol::grant»,eq,«Protocol::terminal»,evidence,«Protocol::unpublished»] at phase ⊢ <;> grind

end Pipeline
