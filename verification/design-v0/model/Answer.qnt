module Answer {
  import Protocol as P from "./Protocol"
  import Resume(life = 3, claimant = 2, replyId = 4, text = 7, agents = Set(1,2),
    files = Map(3 -> 99, 4 -> 17),
    q = { origin: 3, session: 99, harness: 1, branch: 0,
          commitId: 42, reason: P::InputRequired, body: 100, pr: 0, questionId: 1 }).* from "./Resume"
  action progress = any { acquire, createWorkspace, read(2,3), restore(1), answer, mark, reportStart }
  action mixed = any { progress, step }
  run expired = init.then(acquire).then(createWorkspace).then(tick).then(tick).then(tick)
  run freshTest = expired.then(read(2,3)).expect(code == "lease_expired" and not(local.confirmed))
    .then(acquire).expect(freshAttempts and local.token == 8 and local.base == 0)
  run staleTest = expired.then(takeover).then(read(2,3))
    .expect(code == "stale_lease" and not(local.confirmed) and freshAttempts)
  run cancelTest = init.then(acquire).then(createWorkspace).then(cancel)
    .then(read(2,3)).expect(code == "file" and readAuth and child.phase == Cancelling)
    .then(crash).then(confirm).expect(code == "cancelling" and local.confirmed and local.stopping and not(valid))
  run receipt = init.then(acquire).then(createWorkspace).then(read(1,3)).expect(refused)
    .then(read(2,4)).expect(refused).then(read(2,3)).expect(code == "file" and readAuth)
    .then(restore(1)).then(answer)
  run repeatTest = receipt.then(crash).then(tick).then(tick).then(tick).then(confirm)
    .then(restore(1)).then(answer).expect(once and sameSession)
    .then(mark).then(reportStart).expect(resumed and continues)
}
module Missing {
  import Protocol as P from "./Protocol"
  import Resume(life = 3, claimant = 2, replyId = 4, text = 7, agents = Set(1,2),
    files = Map(4 -> 17),
    q = { origin: 3, session: 99, harness: 1, branch: 6,
          commitId: 42, reason: P::InputRequired, body: 100, pr: 1, questionId: 1 }).* from "./Resume"
  run unavailableTest = init.then(advanceBranch(55)).then(acquire).then(createWorkspace)
    .expect(local.tip == 55 and local.base == 42)
    .then(read(2,3)).expect(code == "unavailable" and local.file == 0 and local.session == 0)
}
