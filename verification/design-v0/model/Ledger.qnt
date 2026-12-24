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
  const sourceExecution: int
  const targetJobPr: int
  val initialJob = { ...fresh, source: sourceExecution, targetPr: targetJobPr }
  var job: Job
  var before: Job
  var now: int
  var asked: Request
  var answer: Decision
  var received: bool
  var objects: Set[int]

  action init = all {
    ttl > 0, targetJobPr >= 0, objects' = Set(), job' = initialJob, before' = initialJob, now' = 0,
    asked' = request(Inspect,0,0), answer' = decision("init",Keep), received' = false
  }
  action call(input: Request, delivered: bool): bool = {
    val r = withStorageFor(job,input,objects)
    val reply = respond(view(job,r,now),r,now)
    all {
      job' = transact(job,r,now,job.latest.token+2,now+ttl),
      before' = job, now' = now, asked' = r,
      answer' = reply, received' = delivered,
      objects' = if (r.op == Upload and reply.code == "ok") objects.union(Set(r.eid)) else objects
    }
  }
  action api = {
    nondet w = workers.oneOf()
    nondet o = Set(Claim,Renew,Start,Publish,Pushed,Published,Finish,Upload,Read,Cancel,Delete,Inspect).oneOf()
    nondet why = Set(Completed,Failed,Cancelled,InputRequired).oneOf()
    nondet r = inputs.union(Set({ ...request(o,w,job.latest.token), outcome: why })).oneOf()
    nondet d = Bool.oneOf()
    call(r,d)
  }
  action tick = all {
    objects' = objects, job' = job, before' = job, now' = now+1,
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
  invariant counted = rows(job).select(a => a.result).length() == job.settlements
  // §5.2: checkpoint existence, not the most recent start or lease, determines the transcript.
  pure def latestStored(attempts: List[Attempt],stored: Set[int]): int =
    attempts.foldl(0,(best,a) => if (a.eid > best and stored.contains(a.eid)) a.eid else best)
  val transcript = latestStored(rows(job),objects)
  invariant latestTranscript = and {
    transcript == 0 or (objects.contains(transcript) and rows(job).select(a => a.eid == transcript).length() > 0),
    rows(job).select(a => objects.contains(a.eid) and a.eid > transcript).length() == 0
  }
  val earlierTranscript = transcript > 0 and transcript != job.latest.eid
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
  invariant holderWrites = ((job.latest.started != before.latest.started or
    job.latest.publishing != before.latest.publishing or job.latest.pushed != before.latest.pushed or
    job.latest.published != before.latest.published or settled) and asked.op != Claim) implies
    (asked.worker == before.latest.owner and asked.eid == before.latest.eid and
     asked.token == before.latest.token and asked.socket and active(before.latest,now))
  invariant replaySafe = (answer.code == "ok" and before.latest.result and report(asked.op)) implies
    (job == before and asked.worker == before.latest.owner and asked.eid == before.latest.eid)
  invariant successRequiresPublication = (settled and success(asked.outcome)) implies
    (before.phase == Publishing and objects.contains(job.finalData.origin) and recorded(before,job.finalData))
  invariant pushRecordOnly = (job.latest.pushed != unpublished and job.latest.pushed != before.latest.pushed) implies
    (asked.op == Pushed and job.phase == Publishing and job.settlements == before.settlements)
  invariant confirmationOnly = (job.latest.published != unpublished and job.latest.published != before.latest.published) implies
    (asked.op == Published and job.phase == Publishing and job.settlements == before.settlements)
  // Independent frame: enumerate the only legal changes to a refused request.
  // An early refusal cannot even materialise expiry. §5.8 still applies after admission.
  pure def refusalState(j: Job,r: Request,n: int,due: int): Job = {
    val a = j.latest
    if (gate(j,r) != "pass" or a.release != Live) j
    else if (a.deadline <= n) {
      if (j.phase == Cancelling) { ...j, phase: Ended(Cancelled), latest: { ...a, release: Aborted } }
      else if (j.phase == Running or j.phase == Leased) { ...j, phase: Queued } else j
    } else if (r.token == a.token and r.op != Claim and not(admin(r.op)) and not(terminal(j.phase)))
      { ...j, latest: { ...a, deadline: due } }
    else j
  }
  invariant refusalFence = (stale or expired or malformed or badTerminal or denied or answer.code == "not_connected") implies
    job == refusalState(before,asked,now,now+ttl)
  invariant noEarlyExpiry = (denied or answer.code == "not_connected" or
    (not(asked.valid) and not(admin(asked.op)))) implies job == before
  invariant renewOnly = (answer.code == "ok" and
    (asked.op == Upload or asked.op == Read or
      (asked.op == Start and before.latest.started and not(before.latest.result)))) implies
    (job == { ...before, latest: { ...before.latest, deadline: now + ttl } })
  invariant cancelExpiry = (before.phase == Cancelling and now >= before.latest.deadline and
    asked.op == Inspect and answer.code == "ok") implies
    (cancelled and job.latest.release == Aborted and not(settled))
  // Quiescent suffix: work and renewals cease, publication is not left
  // unfinished, and an admitted inspection observes time past the last TTL.
  val resting = job.phase == Queued or terminal(job.phase) or job.phase == Removed
  invariant expiryInspect = (asked.op == Inspect and answer.code == "ok" and now >= before.latest.deadline and
    before.phase != Publishing and (before.latest.release == Live or before.phase == Queued or terminal(before.phase))) implies resting
  temporal unconditionalRest = eventually(always(resting))
  temporal rest = eventually(always(admin(asked.op)) and eventually(asked.op == Inspect and
    answer.code == "ok" and now >= before.latest.deadline and before.phase != Publishing and
    (before.latest.release == Live or before.phase == Queued or terminal(before.phase)))) implies unconditionalRest
  // §5.10. Distinguish a fair claim at expiry from a replacement able to
  // finish. The latter needs worker/forge progress outside the control plane.
  val abandoned = job.phase == Publishing and now >= job.latest.deadline
  val takeoverRequested = before.phase == Publishing and now >= before.latest.deadline and
    asked.op == Claim and asked.valid and asked.socket and not(asked.held.contains(before.latest.eid))
  val replacement = job.phase == Publishing and not(job.latest.publishing)
  // Progress obligations are triggered by durable stages, not a promise
  // that the final request will already have a verified publication.
  pure def incoming(j: Job,r: Request,n: int): bool = and {
    j.phase == Publishing, not(j.latest.result), active(j.latest,n),
    r.socket, shaped(r), addresses(j,j.latest,r)
  }
  pure def startInput(j: Job,r: Request,n: int): bool = and {
    incoming(j,r,n), r.op == Start, r.acceptedAgent, not(j.latest.started), j.latest.pushed == unpublished
  }
  pure def publishInput(j: Job,r: Request,n: int): bool = and {
    j.phase == Running, j.latest.started, not(j.latest.publishing), not(j.latest.result), active(j.latest,n),
    r.op == Publish, r.socket, shaped(r), addresses(j,j.latest,r)
  }
  pure def uploadInput(j: Job,r: Request,n: int): bool =
    incoming(j,r,n) and r.op == Upload and j.latest.publishing and j.latest.pushed == unpublished
  pure def pushInput(j: Job,r: Request,n: int): bool = and {
    incoming(j,r,n), r.op == Pushed, r.stored, j.latest.pushed == unpublished, j.latest.published == unpublished
  }
  pure def confirmInput(j: Job,r: Request,n: int): bool = and {
    incoming(j,r,n), r.op == Published, j.latest.pushed != unpublished,
    j.latest.published == unpublished, r.confirmation.branch == j.latest.pushed.branch,
    r.confirmation.commitId == j.latest.pushed.commitId
  }
  val checkpointReady = job.phase == Publishing and objects.contains(handoff(job.latest).origin) and
    job.latest.pushed == unpublished
  val pushed = job.phase == Publishing and job.latest.pushed != unpublished and job.latest.published == unpublished
  val confirmed = job.phase == Publishing and job.latest.published != unpublished
  val startOffered = startInput(before,asked,now)
  val publishOffered = publishInput(before,asked,now)
  val uploadOffered = uploadInput(before,asked,now)
  val pushOffered = pushInput(before,asked,now)
  val confirmOffered = confirmInput(before,asked,now)
  pure def finishInput(j: Job,r: Request,n: int): bool = and {
    not(terminal(j.phase)), j.phase != Removed, r.op == Finish, shaped(r), r.socket,
    addresses(j,j.latest,r), active(j.latest,n), not(j.latest.result),
    (r.outcome == Failed and (not(j.latest.started) or r.data == blank or
      (j.latest.agent == r.data.harness and j.latest.sid == r.data.session))) or
    (success(r.outcome) and j.phase == Publishing and r.stored and
      (j.latest.pushed == unpublished or j.latest.published != unpublished) and
      (not(needsProof(j,r.data)) or j.latest.published != unpublished) and consistent(j,r.data))
  }
  val completionOffered = finishInput(before,asked,now)
  temporal fairTakeover = always(abandoned implies eventually(takeoverRequested or completionOffered))
  // A worker eventually submits the next matching report, possibly after a
  // rerun or another takeover. Failure and unchanged work may skip stages.
  temporal fairRerun = and {
    always((replacement and not(objects.contains(handoff(job.latest).origin))) implies
      eventually(startOffered or completionOffered)),
    always((startOffered and job.phase == Running and job.latest.started) implies
      eventually(publishOffered or completionOffered)),
    always((publishOffered and job.phase == Publishing and job.latest.publishing and handoff(job.latest).origin == job.latest.eid) implies
      eventually(uploadOffered or completionOffered))
  }
  temporal fairCompletion = and {
    fairRerun,
    always(checkpointReady implies eventually(pushOffered or confirmOffered or completionOffered)),
    always(pushed implies eventually(confirmOffered or completionOffered)),
    always(confirmed implies eventually(completionOffered))
  }
  temporal publishedRest = (fairTakeover and fairCompletion) implies
    always(abandoned implies eventually(always(terminal(job.phase))))
  temporal finishes = eventually(terminal(job.phase))
  val safeApi = and { oneUnreleased, oneActive, oneRecorded, oneSettlement, irreversible,
    questionEnds, counted, holderWrites, replaySafe, successRequiresPublication, pushRecordOnly, confirmationOnly, refusalFence, noEarlyExpiry, renewOnly, cancelExpiry }
}
