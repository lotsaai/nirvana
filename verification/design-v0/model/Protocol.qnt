module Protocol {
  type Reason = Completed | Failed | Cancelled | InputRequired
  type Status = Queued | Leased | Running | Publishing | Cancelling | Ended(Reason) | Removed
  type Release = Live | Reassigned | Finished | Aborted
  // Opaque body identifies the summary, usage and question text. A nonzero
  // commit distinguishes a pre-push record from a stage-one announcement.
  type Publication = { branch: int, commitId: int, body: int, reason: Reason,
                       origin: int, harness: int, session: int }
  type Attempt = {
    token: int, eid: int, owner: int, deadline: int, release: Release,
    started: bool, agent: int, sid: int, announced: bool, publication: Publication,
    result: bool, reason: Reason
  }
  type Job = {
    phase: Status, prior: List[Attempt], latest: Attempt, settlements: int,
    comment: bool, finalData: Publication, recorded: Publication, source: int
  }
  type Op = Claim | Renew | Start | Publish | Finish | Upload | Read | Cancel | Delete | Inspect
  type Request = {
    op: Op, worker: int, token: int, eid: int, outcome: Reason, valid: bool, socket: bool,
    acceptedAgent: bool, agent: int, sid: int, data: Publication, held: Set[int]
  }
  type Change = Keep | Allocate | Extend | Begin | Announce | Record | Settle | Stop | Abort | Erase
  type Decision = { code: str, change: Change }
  pure val blank: Publication = {
    branch: 0, commitId: 0, body: 0, reason: Failed, origin: 0, harness: 0, session: 0
  }
  pure val emptyAttempt: Attempt = {
    token: 0, eid: 0, owner: 0, deadline: 0, release: Aborted, started: false, agent: 0, sid: 0,
    announced: false, publication: blank, result: false, reason: Failed
  }
  pure val fresh: Job = { phase: Queued, prior: List(), latest: emptyAttempt, settlements: 0,
                          comment: false, finalData: blank, recorded: blank, source: 0 }
  pure def request(o: Op, w: int, t: int): Request =
    { op: o, worker: w, token: t, eid: t+1, outcome: Failed, valid: true, socket: true,
      acceptedAgent: true, agent: 1, sid: 99, data: blank, held: Set() }
  pure def decision(c: str, e: Change): Decision = { code: c, change: e }
  pure def terminal(p: Status): bool = match p {
    | Ended(_) => true
    | _ => false
  }
  pure def rows(j: Job): List[Attempt] =
    if (j.latest.token == 0) j.prior else j.prior.append(j.latest)
  pure def active(a: Attempt, n: int): bool = a.release == Live and n < a.deadline
  pure def grant(j: Job, w: int, t: int, due: int): Job = {
    val history = if (j.latest.token == 0) j.prior
                  else j.prior.append({ ...j.latest, release: Reassigned })
    { ...j, phase: if (j.phase == Publishing) Publishing else Leased,
      prior: history, latest: { ...emptyAttempt, token: t, eid: t+1, owner: w,
                                deadline: due, release: Live } }
  }
  pure def admin(o: Op): bool = o == Inspect or o == Cancel or o == Delete
  pure def owns(j: Job, r: Request): bool =
    rows(j).select(a => a.owner == r.worker and a.token == r.token and
      (r.op == Renew or (if (r.op == Read) j.source != 0 and j.source == r.eid
                         else r.eid == a.eid))).length() > 0
  pure def gate(j: Job, r: Request): str =
    if (admin(r.op)) "pass"
    else if (not(r.valid)) "bad_request"
    else if (not(r.socket)) "not_connected"
    else if (r.op != Claim and not(owns(j,r))) "no_such_execution"
    else "pass"

  // Time passes without a transaction. An admitted request materialises expiry.
  pure def abortJob(j: Job): Job =
    { ...j, phase: Ended(Cancelled), latest: { ...j.latest, release: Aborted } }
  pure def expire(j: Job, n: int): Job =
    if (j.latest.release != Live or n < j.latest.deadline) j
    else if (j.phase == Cancelling) abortJob(j)
    else if (j.phase == Leased or j.phase == Running) { ...j, phase: Queued }
    else j
  pure def view(j: Job,r: Request,n: int): Job =
    if (gate(j,r) == "pass") expire(j,n) else j
  pure def available(j: Job,n: int): bool =
    j.phase == Queued or (j.phase == Publishing and n >= j.latest.deadline)
  pure def report(o: Op): bool = o == Start or o == Publish or o == Finish
  pure def respond(j: Job, r: Request, n: int): Decision = {
    val a = j.latest
    val cancelling = j.phase == Cancelling
    if (gate(j,r) != "pass") decision(gate(j,r),Keep)
    else if (j.phase == Removed) decision("absent",Keep)
    else if (r.op == Inspect) decision("ok",Keep)
    else if (r.op == Delete)
      if (a.token == 0 and j.phase == Queued) decision("deleted",Erase) else decision("denied",Keep)
    else if (r.op == Cancel)
      if (j.phase == Queued) decision("cancelled",Abort)
      else if (j.phase == Leased or j.phase == Running) decision("cancelling",Stop)
      else decision("unchanged",Keep)
    else if (r.op == Claim)
      if (available(j,n) and (a.token == 0 or not(r.held.contains(a.eid))))
        decision("granted",Allocate) else decision("empty",Keep)
    else if (r.token == a.token and a.result and report(r.op)) decision("ok",Keep)
    else if (a.token != r.token or a.release != Live) decision("stale_lease",Keep)
    else if (r.op == Renew) decision(if (cancelling) "cancelling" else "renewed",Extend)
    else if (n >= a.deadline) decision("lease_expired",Keep)
    else if (r.op == Start and not(r.acceptedAgent)) decision("bad_request",Keep)
    else if (r.op == Start)
      if (cancelling) decision("cancelling",Keep)
      else if (a.started or a.announced) decision("ok",Keep)
      else decision("ok",Begin)
    else if (r.op == Publish)
      if (j.phase == Leased) decision("bad_terminal",Keep)
      else if (j.phase != Publishing and r.data.commitId != 0) decision("bad_request",Keep)
      else if (j.phase != Publishing) decision("ok",Announce)
      else if (r.data.commitId != 0) decision("ok",Record)
      else decision("ok",Keep)
    else if (r.op == Finish)
      if (r.outcome == Cancelled and not(cancelling)) decision("bad_terminal",Keep)
      else decision("ok",Settle)
    else decision("ok",Keep) // Read/Upload authorisation, R2 is separate
  }
  // Every accepted call carrying an active lease renews it, even a report
  // repeat. This projection contains neither the R2 write nor its answer.
  pure def touch(j: Job,r: Request,n: int,due: int): Job =
    if (not(admin(r.op)) and r.op != Claim and gate(j,r) == "pass" and
        j.latest.token == r.token and active(j.latest,n) and not(terminal(j.phase)) and
        Set("ok","renewed","cancelling").contains(respond(j,r,n).code))
      { ...j, latest: { ...j.latest, deadline: due } } else j
  pure def commit(j: Job, r: Request, e: Change, t: int, due: int): Job = {
    val a = j.latest
    if (terminal(j.phase)) j else match e {
      | Keep => j
      | Allocate => grant(j,r.worker,t,due)
      | Extend => { ...j, latest: { ...a, deadline: due },
                    phase: if (j.phase != Queued) j.phase else if (a.started) Running else Leased }
      | Begin => { ...j, latest: { ...a, started: true, agent: r.agent, sid: r.sid }, phase: Running }
      | Announce => { ...j, phase: Publishing, latest: { ...a, announced: true } }
      | Record => { ...j, recorded: r.data, latest: { ...a, publication: r.data } }
      | Settle => { ...j, phase: Ended(r.outcome), settlements: j.settlements+1,
                    comment: r.outcome == InputRequired, finalData: r.data,
                    latest: { ...a, release: Finished, result: true, reason: r.outcome } }
      | Stop => { ...j, phase: Cancelling }
      | Abort => abortJob(j)
      | Erase => { ...j, phase: Removed }
    }
  }
  pure def transact(j: Job, r: Request, n: int, t: int, due: int): Job = {
    val v = view(j,r,n)
    commit(touch(v,r,n,due),r,respond(v,r,n).change,t,due)
  }

}
