module Protocol {
  type Reason = Completed | Failed | Cancelled | InputRequired
  type Status = Queued | Leased | Running | Publishing | Cancelling | Ended(Reason) | Removed
  type Release = Live | Reassigned | Finished | Aborted
  type Confirmation = { branch: int, commitId: int, pr: int }
  type Recovery = { origin: int }
  pure val unpublished: Confirmation = { branch: 0, commitId: 0, pr: 0 }
  // Only Finish carries the final message, usage and question.
  type Publication = { branch: int, commitId: int, body: int, reason: Reason,
                       origin: int, harness: int, session: int, pr: int, questionId: int }
  type Attempt = {
    token: int, eid: int, owner: int, deadline: int, release: Release,
    started: bool, agent: int, sid: int, publishing: bool, pushed: Confirmation, published: Confirmation,
    recovery: Recovery,
    result: bool, reason: Reason
  }
  type Job = {
    phase: Status, prior: List[Attempt], latest: Attempt, settlements: int,
    comment: bool, finalData: Publication, source: int, targetPr: int, workspaceBase: int
  }
  type Op = Claim | Renew | Start | Publish | Pushed | Published | Finish | Upload | Read | Cancel | Delete | Inspect
  type Request = {
    op: Op, worker: int, token: int, eid: int, outcome: Reason, valid: bool, socket: bool,
    acceptedAgent: bool, workspaceBase: int, agent: int, sid: int, confirmation: Confirmation, stored: bool, data: Publication, held: Set[int]
  }
  type Change = Keep | Allocate | Extend | Begin | Record | PushRecord | Confirm | Settle | Stop | Abort | Erase
  type Decision = { code: str, change: Change }
  pure val blank: Publication = {
    branch: 0, commitId: 0, body: 0, reason: Failed, origin: 0, harness: 0, session: 0, pr: 0, questionId: 0
  }
  pure val emptyAttempt: Attempt = {
    token: 0, eid: 0, owner: 0, deadline: 0, release: Aborted, started: false, agent: 0, sid: 0,
    publishing: false, pushed: unpublished, published: unpublished, recovery: { origin: 0 },
    result: false, reason: Failed
  }
  pure val fresh: Job = { phase: Queued, prior: List(), latest: emptyAttempt, settlements: 0,
                          comment: false, finalData: blank, source: 0, targetPr: 0, workspaceBase: 0 }
  pure def request(o: Op, w: int, t: int): Request =
    { op: o, worker: w, token: t, eid: t+1, outcome: Failed, valid: true, socket: true,
      acceptedAgent: true, workspaceBase: 42, agent: 1, sid: 99, data: blank, held: Set(),
      confirmation: if (o == Pushed) { branch: 1, commitId: 10, pr: 0 }
      else if (o == Published) { branch: 1, commitId: 10, pr: 1 } else unpublished,
      stored: false }
  // Storage is an observation made by the control plane, never a wire field.
  pure def decision(c: str, e: Change): Decision = { code: c, change: e }
  pure def terminal(p: Status): bool = match p {
    | Ended(_) => true
    | _ => false
  }
  pure def rows(j: Job): List[Attempt] =
    if (j.latest.token == 0) j.prior else j.prior.append(j.latest)
  pure def active(a: Attempt, n: int): bool = a.release == Live and n < a.deadline
  // Only the control plane resolves the latest publication report. A claim
  // retains its execution_id even across multiple failed takeovers.
  pure def handoff(a: Attempt): Recovery = if (a.publishing) { origin: a.eid } else a.recovery
  pure def withStorageFor(j: Job,r: Request,objects: Set[int]): Request =
    { ...r, stored: objects.contains(handoff(j.latest).origin) }
  // Completed has no execution_id on the wire. Only a question names its origin.
  pure def completedOrigin(j: Job,eid: int): int = {
    val origin = handoff(j.latest).origin
    if (origin == 0) eid else origin
  }
  pure def grant(j: Job, w: int, t: int, due: int): Job = {
    val history = if (j.latest.token == 0) j.prior
                  else j.prior.append({ ...j.latest, release: Reassigned })
    { ...j, phase: if (j.phase == Publishing) Publishing else Leased,
      prior: history, latest: { ...emptyAttempt, token: t, eid: t+1, owner: w,
                                recovery: if (j.phase == Publishing) handoff(j.latest) else emptyAttempt.recovery,
                                pushed: if (j.phase == Publishing) j.latest.pushed else unpublished,
                                published: if (j.phase == Publishing) j.latest.published else unpublished,
                                deadline: due, release: Live } }
  }
  pure def admin(o: Op): bool = o == Inspect or o == Cancel or o == Delete
  pure def addresses(j: Job,a: Attempt,r: Request): bool = and {
    a.owner == r.worker, a.token == r.token, a.token != 0,
    r.op == Renew or (if (r.op == Read) r.eid != 0 and
      (j.source == r.eid or (j.phase == Publishing and a.recovery.origin == r.eid))
      else r.eid == a.eid)
  }
  pure def owns(j: Job, r: Request): bool =
    if (r.token == j.latest.token) addresses(j,j.latest,r)
    else rows(j).select(a => addresses(j,a,r)).length() > 0
  pure def success(why: Reason): bool = why == Completed or why == InputRequired
  pure def envelope(why: Reason,d: Publication): bool =
    if (not(success(why))) d == blank or
      (d.harness > 0 and d.session > 0 and d == { ...blank, harness: d.harness, session: d.session })
    else and {
      d.reason == why, d.body > 0, d.origin > 0, d.session > 0, d.harness > 0,
      (d.pr != 0 iff d.branch != 0),
      if (why == InputRequired) d.questionId > 0 and d.commitId > 0
      else d.questionId == 0 and (d.commitId == 0 or d.pr != 0)
    }
  pure def recorded(j: Job,d: Publication): bool =
    rows(j).select(a => a.eid == d.origin and a.started and a.publishing and a.agent == d.harness and a.sid == d.session).length() > 0
  pure def consistent(j: Job,d: Publication): bool = {
    val a = j.latest
    val c = a.published
    and {
      d.origin == handoff(a).origin,
      recorded(j,d),
      (c == unpublished implies d.pr == j.targetPr),
      (c != unpublished implies (c.pr == d.pr and c.commitId == d.commitId and c.branch == d.branch))
    }
  }
  // A question always names a resume commit, even when the workspace was unchanged.
  pure def needsProof(j: Job,d: Publication): bool =
    (j.targetPr == 0 and d.pr != 0) or
    (if (d.reason == InputRequired) d.commitId != j.workspaceBase else d.commitId != 0)
  pure def sameContent(j: Job,r: Request): bool = {
    val a = j.latest
    match r.op {
      | Start => a.started and r.acceptedAgent and r.agent == a.agent and r.sid == a.sid and r.workspaceBase == j.workspaceBase
      | Publish => a.publishing
      | Pushed => a.pushed == r.confirmation
      | Published => a.published == r.confirmation
      | Finish => a.reason == r.outcome and j.finalData == r.data
      | _ => false
    }
  }
  pure def shaped(r: Request): bool = and {
    r.valid,
    (r.op == Publish implies (r.confirmation == unpublished and r.data == blank)),
    (r.op == Pushed implies (r.confirmation.branch != 0 and r.confirmation.commitId != 0 and
      r.confirmation.pr == 0 and r.data == blank)),
    (r.op == Published implies (r.confirmation.branch != 0 and r.confirmation.commitId != 0 and
      r.confirmation.pr != 0 and r.data == blank)),
    (r.op == Finish implies envelope(r.outcome,r.data))
  }
  pure def gate(j: Job, r: Request): str =
    if (admin(r.op)) "pass"
    else if (not(shaped(r))) "bad_request"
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
  pure def report(o: Op): bool = o == Start or o == Publish or o == Pushed or o == Published or o == Finish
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
    else if (r.token == a.token and a.result and report(r.op))
      if (r.op == Finish or sameContent(j,r)) decision("ok",Keep)
      else if (r.op == Start) decision(if (r.acceptedAgent) "ok" else "bad_request",Keep)
      else if (r.op == Publish) decision(if (a.started) "ok" else "bad_terminal",Keep)
      else decision("stale_lease",Keep)
    else if (a.token != r.token or a.release != Live) decision("stale_lease",Keep)
    else if (r.op == Renew) decision(if (cancelling) "cancelling" else "renewed",Extend)
    else if (n >= a.deadline) decision("lease_expired",Keep)
    else if (r.op == Start and (not(r.acceptedAgent) or (a.started and not(sameContent(j,r))))) decision("bad_request",Keep)
    else if (r.op == Start and not(a.started) and a.pushed != unpublished) decision("bad_terminal",Keep)
    else if (r.op == Start)
      if (cancelling) { if (a.started) decision("cancelling",Keep) else decision("cancelling",Begin) }
      else if (a.started) decision("ok",Keep)
      else decision("ok",Begin)
    else if (r.op == Publish)
      if (a.publishing) decision("ok",Keep)
      else if (not(a.started)) decision("bad_terminal",Keep)
      else decision("ok",Record)
    else if (r.op == Pushed)
      if (j.phase != Publishing or not(r.stored) or (a.pushed != unpublished and r.confirmation != a.pushed))
        decision("bad_terminal",Keep)
      else decision("ok",PushRecord)
    else if (r.op == Published)
      if (j.phase != Publishing or a.pushed == unpublished or a.pushed.branch != r.confirmation.branch or
          a.pushed.commitId != r.confirmation.commitId or (a.published != unpublished and r.confirmation != a.published)) decision("bad_terminal",Keep)
      else decision("ok",Confirm)
    else if (r.op == Finish)
      if (r.outcome == Cancelled and not(cancelling)) decision("bad_terminal",Keep)
      else if (success(r.outcome) and (j.phase != Publishing or not(r.stored) or
        (a.pushed != unpublished and a.published == unpublished) or
        (needsProof(j,r.data) and a.published == unpublished))) decision("bad_terminal",Keep)
      else if (not(success(r.outcome)) and r.data != blank and
        (not(a.started) or a.agent != r.data.harness or a.sid != r.data.session)) decision("bad_request",Keep)
      else if (success(r.outcome) and not(consistent(j,r.data))) decision("bad_request",Keep)
      else decision("ok",Settle)
    else decision("ok",Keep) // Read/Upload authorisation, R2 is separate
  }
  // §5.8 applies after validation, connection and ownership, even if
  // a later agent or outcome check refuses the report.
  pure def touch(j: Job,r: Request,n: int,due: int): Job =
    if (not(admin(r.op)) and r.op != Claim and gate(j,r) == "pass" and
        j.latest.token == r.token and active(j.latest,n) and not(terminal(j.phase)))
      { ...j, latest: { ...j.latest, deadline: due } } else j
  pure def commit(j: Job, r: Request, e: Change, t: int, due: int): Job = {
    val a = j.latest
    if (terminal(j.phase)) j else match e {
      | Keep => j
      | Allocate => grant(j,r.worker,t,due)
      | Extend => { ...j, latest: { ...a, deadline: due },
                    phase: if (j.phase != Queued) j.phase else if (a.started) Running else Leased }
      | Begin => { ...j, workspaceBase: r.workspaceBase, latest: { ...a, recovery: emptyAttempt.recovery, started: true, agent: r.agent, sid: r.sid }, phase: if (j.phase == Cancelling) Cancelling else Running }
      | Record => { ...j, phase: Publishing, latest: { ...a, publishing: true } }
      | PushRecord => { ...j, latest: { ...a, pushed: r.confirmation } }
      | Confirm => { ...j, latest: { ...a, published: r.confirmation } }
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
