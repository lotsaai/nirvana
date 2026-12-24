module Journey {
  import Pipeline.* from "./Pipeline"
  export Pipeline.*
  action obtain(who: int): bool = issueClaim(who).then(decideClaim(true)).then(receiveClaim)
  action renew = issueRenew.then(decideRenew(true)).then(receiveRenew)
  action recoverPush = beginRecovery.then(enqueue).then(send).then(transaction).then(readR2).then(any { deliver, missing })
  action reportHead = enqueue.then(send).then(transaction).then(deliver)
  action uploadFile = enqueue.then(send).then(transaction).then(writeR2).then(deliver)
  action startWork = obtain(1).then(fetch).then(prepare).then(launch).then(session).then(reportHead)
  action toPublisher(why: Reason,changes: bool): bool =
    ended(why,changes).then(kill).then(stopped).then(reportHead).then(uploadFile).then(uploaded)
  action buildCommit(k: int): bool = publisher.then(built(k)).then(kill).then(checkpoint)
  action verify = reportHead.then(ensurePR).then(prAnswered).then(verifyPR).then(reportHead)
  action finishWork = destroy.then(storeResult).then(reportHead)
  action reconnect = reopen.then(renew)
  action hang = elapse(3).then(detect).then(kill).then(restartRun)
}
