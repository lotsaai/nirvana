// The atomic projection for a single arbitrary job, §§5.2–5.4, 5.8, 5.11.
// Each Attempt joins the 1:1 lease and execution. IDs preserve UUID order.
// Zero denotes absence. No decision depends on the distance between IDs.
module Ledger {
  const workers: Set[int]
  const ttl: int
  import Protocol.* from "./Protocol"
  export Protocol.*
  // Replay inputs supplement generated calls. No constant restricts the proofs to two workers.
  const inputs: Set[Request]
  var job: Job
  var before: Job
  var now: int
  var asked: Request
  var answer: Decision
  var received: bool

  action init = all {
    ttl > 0, job' = fresh, before' = fresh, now' = 0,
    asked' = request(Inspect,0,0), answer' = decision("init",Keep), received' = false
  }
  action call(r: Request, delivered: bool): bool = all {
    job' = transact(job,r,now,job.latest.token+2,now+ttl),
    before' = job, now' = now, asked' = r,
    answer' = respond(view(job,r,now),r,now), received' = delivered
  }
  action api = {
    nondet w = workers.oneOf()
    nondet o = Set(Claim,Renew,Start,Publish,Finish,Upload,Read,Cancel,Delete,Inspect).oneOf()
    nondet why = Set(Completed,Failed,Cancelled,InputRequired).oneOf()
    nondet r = inputs.union(Set({ ...request(o,w,job.latest.token), outcome: why })).oneOf()
    nondet d = Bool.oneOf()
    call(r,d)
  }
  action tick = all {
    job' = job, before' = job, now' = now+1,
    asked' = request(Inspect,0,0), answer' = decision("tick",Keep), received' = false
  }
  action step = any { api, tick }

  invariant oneUnreleased = rows(job).select(a => a.release == Live).length() <= 1
  invariant oneActive = rows(job).select(a => active(a,now)).length() <= 1
  invariant oneSettlement = job.settlements <= 1
  invariant irreversible = terminal(before.phase) implies job == before
  invariant questionEnds = (job.latest.result and job.latest.reason == InputRequired) implies
    (job.phase == Ended(InputRequired) and job.latest.release == Finished and job.comment)
  invariant oneRecorded = rows(job).select(a => a.result).length() <= 1
  val counted = rows(job).select(a => a.result).length() == job.settlements
  val granted = answer.code == "granted"
  val expired = answer.code == "lease_expired"
  val stale = answer.code == "stale_lease"
  val settled = job.settlements > before.settlements
  val askedQuestion = job.comment
  val cancelled = job.phase == Ended(Cancelled)
  val inPublication = job.phase == Publishing
  val lost = settled and not(received)
  val denied = answer.code == "no_such_execution"
  val notConnected = answer.code == "not_connected"
  val malformed = answer.code == "bad_request"
  val badTerminal = answer.code == "bad_terminal"
  // Distinct postconditions over observable effects, not acceptance predicates.
  val holderWrites = ((job.latest.started != before.latest.started or
    job.recorded != before.recorded or settled) and asked.op != Claim) implies
    (asked.worker == before.latest.owner and asked.eid == before.latest.eid and
     asked.token == before.latest.token and asked.socket and active(before.latest,now))
  val replaySafe = (answer.code == "ok" and before.latest.result and report(asked.op)) implies
    (job == before and asked.worker == before.latest.owner and asked.eid == before.latest.eid)
  invariant refusalFence = (stale or expired or malformed or badTerminal or denied or answer.code == "not_connected") implies
    (not(settled) and job.recorded == before.recorded and job.latest.deadline == before.latest.deadline)
  val noEarlyExpiry = (denied or answer.code == "not_connected" or
    (not(asked.valid) and not(admin(asked.op)))) implies job == before
  val renewOnly = (answer.code == "ok" and
    (asked.op == Upload or asked.op == Read or
      (asked.op == Start and before.latest.started and not(before.latest.result)))) implies
    (job == { ...before, latest: { ...before.latest, deadline: now + ttl } })
  val cancelExpiry = (before.phase == Cancelling and now >= before.latest.deadline and
    asked.op == Inspect and answer.code == "ok") implies
    (cancelled and job.latest.release == Aborted and not(settled))
  // Intentionally open temporal goals. No fairness is built into step.
  temporal rest = eventually(always(job.phase == Queued or terminal(job.phase) or job.phase == Removed))
  temporal finishes = eventually(terminal(job.phase))
  val safeApi = and { oneUnreleased, oneActive, oneRecorded, oneSettlement, irreversible,
    questionEnds, counted, holderWrites, replaySafe, refusalFence, noEarlyExpiry, renewOnly, cancelExpiry }
}
