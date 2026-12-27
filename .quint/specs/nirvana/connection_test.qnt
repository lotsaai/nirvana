module connection_test {
  import connection.* from "./connection"

  val a = clients.get(A)
  val b = clients.get(B)
  run reconnecting = init.then(disconnectClient(A)).then(open(A))
  run displacedChild = init.then(expire(X)).then(claim(B, true))
    .expect(displaced)
    .then(deliver(A, X, ReportStart, Receive))
    .expect(stopping and not(pending(a, X)))

  run reverseConfirmationTest = reconnecting
    .expect(confirmingBoth and superseded)
    .then(deliver(A, Y, Renew, Receive))
    .expect(a.mode == Confirming and a.renewals == Set(X))
    .expect(not(canSend(a, Y, ReportStart)) and not(wantsWork(a)))
    .then(close(A, Left))
    .expect(sockets.get(A) == Right)
    .then(deliver(A, X, Renew, Receive))
    .expect(a.mode == Connected)
    .then(deliver(A, Y, ReportStart, Receive))
    .then(deliver(A, X, ReportStart, Receive))
    .expect(a.slots.get(X) == Working and a.slots.get(Y) == Working)

  run missingSocketTest = init
    .then(close(A, Left))
    .expect(serverDrop and response(sockets.get(A), A, leases.get(X), ReportStart) == NotConnected)
    .then(deliver(A, X, ReportStart, Receive))
    .expect(a.mode == Disconnected and pending(a, X))
    .then(open(A))
    .then(deliver(A, X, Renew, Receive))
    .then(deliver(A, Y, Renew, Receive))
    .then(deliver(A, X, ReportStart, Receive))
    .expect(a.slots.get(X) == Working)

  run confirmationRefusedTest = reconnecting
    .then(close(A, Right))
    .then(deliver(A, Y, Renew, Receive))
    .expect(a.mode == Disconnected and held(a) == jobs and a.renewals == Set())

  run duplicateRenewalTest = reconnecting
    .then(expire(X))
    .then(deliver(A, X, Renew, Duplicate))
    .expect(leases.get(X).life == Active and a.renewals == jobs)
    .then(deliver(A, Y, Renew, Receive))
    .then(deliver(A, X, Renew, Receive))
    .expect(a.mode == Connected and a.renewals == Set())

  run expiredReportTest = init
    .then(expire(X))
    .then(deliver(A, X, ReportStart, Receive))
    .expect(a.renewals == Set(X) and pending(a, X) and not(canSend(a, X, ReportStart)))
    .then(deliver(A, X, Renew, Receive))
    .then(deliver(A, X, ReportStart, Receive))
    .expect(leases.get(X).life == Active and a.slots.get(X) == Working)

  run controlRestartTest = init
    .then(restartControl)
    .expect(sockets.get(A) == Closed and sockets.get(B) == Closed and held(a) == jobs)
    .then(deliver(A, X, ReportStart, Receive))
    .then(open(A))
    .expect(confirmingBoth)
    .then(deliver(A, X, Renew, Receive))
    .then(deliver(A, Y, Renew, Receive))
    .expect(a.mode == Connected and a.children == jobs)

  run daemonRestartTest = init
    .then(deliver(A, X, ReportStart, Receive))
    .then(crash(A))
    .expect(a.children == jobs and a.mode == Down)
    .then(restart(A))
    .expect(a.children == Set() and held(a) == jobs and pending(a, Y))
    .then(open(A))
    .expect(confirmingBoth)
    .then(deliver(A, X, Renew, LoseAnswer))
    .expect(a.mode == Disconnected and a.children == Set() and a.renewals == Set())
    .then(open(A))
    .then(close(A, Left))
    .expect(sockets.get(A) == Right)
    .then(deliver(A, Y, Renew, Receive))
    .expect(a.mode == Confirming and a.children == Set())
    .then(deliver(A, X, Renew, Receive))
    .expect(a.mode == Connected and a.children == jobs and pending(a, Y))

  run unansweredClaim = init
    .then(expire(X))
    .then(expire(Y))
    .then(claim(B, false))
    .expect(leases.get(X).owner == B and leases.get(Y).owner == B and leases.get(X).life == Active)
    .expect(b.mode == Disconnected and held(b) == Set() and not(wantsWork(b)))

  run noClaimBeforeReconnectTest = unansweredClaim.then(claim(B, true).fail())

  run lostBatchExpiresTest = unansweredClaim
    .then(expire(X))
    .then(expire(Y))
    .then(open(B))
    .then(claim(B, true))
    .expect(held(b) == jobs and displaced)
    .then(disconnectClient(B))
    .then(open(B))
    .then(deliver(B, X, Renew, Receive))
    .expect(b.mode == Confirming)
    .then(deliver(B, Y, Renew, Receive))
    .expect(b.mode == Connected)

  run emptyClaimTimeoutTest = init
    .then(claim(B, false))
    .expect(b.mode == Disconnected and leases.get(X).owner == A and leases.get(Y).owner == A)

  run timeoutPreservesHeldWorkTest = init
    .then(expire(X))
    .then(claim(B, true))
    .then(deliver(B, X, ReportStart, Receive))
    .then(expire(Y))
    .then(claim(B, false))
    .expect(b.mode == Disconnected and held(b) == Set(X) and leases.get(Y).owner == B)
    .then(open(B))
    .expect(b.mode == Confirming and b.renewals == Set(X))
    .then(deliver(B, X, Renew, Receive))
    .expect(b.mode == Connected and b.children == Set(X))

  run staleChildBlocksCleanupTest = displacedChild.then(destroy(A, X).fail())

  run downCannotStopDiscardTest = displacedChild
    .then(crash(A))
    .expect(a.mode == Down and a.children.contains(X))
    .then(stop(A, X).fail())

  run stopBeforeReleaseTest = displacedChild
    .then(stop(A, X))
    .expect(a.slots.get(X) == Discard and not(a.children.contains(X)))
    .then(destroy(A, X))
    .expect(a.slots.get(X) == Vacant and b.children.contains(X))

  run restartDiscardTest = displacedChild
    .then(crash(A))
    .then(restart(A))
    .expect(a.slots.get(X) == Discard and not(a.children.contains(X)))
    .then(destroy(A, X))
    .expect(a.slots.get(X) == Vacant and b.children.contains(X))

  run cancelNotice = init
    .then(cancel(X, true))
    .expect(cancelFanout)
    .then(deliver(A, Y, Renew, Receive))
    .then(deliver(A, X, Renew, Receive))
    .expect(a.slots.get(X) == CancelStop and pending(a, Y))

  run downCannotStopCancelTest = cancelNotice.then(crash(A)).then(stop(A, X).fail())

  run restartCancelTest = cancelNotice
    .then(crash(A))
    .then(restart(A))
    .expect(a.children == Set() and pending(a, X))
    .then(open(A))
    .then(deliver(A, X, Renew, Receive))
    .then(deliver(A, Y, Renew, Receive))
    .expect(a.children == Set(Y) and a.slots.get(X) == CancelStop)
    .then(deliver(A, X, FinishCancel, Receive))
    .expect(leases.get(X).life == Cancelled and a.slots.get(X) == Vacant)

  run cancelReplayTest = cancelNotice
    .then(stop(A, X))
    .then(deliver(A, X, FinishCancel, Duplicate))
    .expect(leases.get(X).life == Cancelled and pending(a, X))
    .then(deliver(A, X, FinishCancel, Receive))
    .expect(a.slots.get(X) == Vacant and a.children == Set(Y))

  run lostNoticeTest = init
    .then(cancel(X, false))
    .expect(a.renewals == Set())
    .then(deliver(A, X, ReportStart, Receive))
    .expect(a.slots.get(X) == CancelStop)
    .then(expire(X))
    .expect(leases.get(X).life == Revoked)
}
