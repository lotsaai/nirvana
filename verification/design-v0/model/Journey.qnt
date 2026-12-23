module Journey {
  import Pipeline.* from "./Pipeline"
  export Pipeline.*
  action reportHead = enqueue.then(send).then(transaction).then(deliver)
  action uploadFile = enqueue.then(send).then(transaction).then(writeR2).then(deliver)
  action startWork = obtain(1).then(fetch).then(prepare).then(launch).then(session).then(reportHead)
  action toPublisher(why: Reason,changes: bool): bool =
    ended(why,changes).then(kill).then(stopped).then(reportHead).then(uploadFile).then(uploaded)
  action buildCommit(k: int): bool = publisher.then(built(k)).then(kill).then(checkpoint)
  action verify = ensurePR.then(prAnswered).then(verifyPR)
  action finishWork = destroy.then(storeResult).then(reportHead)
  action reconnect = reopen.then(renew)
  action hang = elapse(3).then(detect).then(kill).then(restartRun)
}
