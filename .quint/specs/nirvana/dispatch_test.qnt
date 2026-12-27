module dispatch_test {
  import dispatch.* from "./dispatch"

  // §5.7: Small is oldest but lower priority. Medium precedes Large by id.
  run neutralBlocksTest = init
    .expect(blocked)
    .then(claim(A, Neutral))
    .expect(replies.get(A) == Set(G1) and leases.get(G1).job == Medium)
    .then(answer(A, true))
    .expect(claimFor(A).slots == 2)
    .then(claim(A, Neutral))
    .expect(replies.get(A) == Set())
    .then(finish(A, G1))
    .then(claim(A, Neutral))
    .expect(leases.get(G2).job == Large and leases.get(G3).job == Small)

  run heavyBlocksTest = init
    .then(claim(A, Heavy))
    .expect(replies.get(A) == Set(G1) and leases.get(G1).job == Large)
    .then(answer(A, true))
    .expect(claimFor(A).slots == 1)
    .then(claim(A, Heavy))
    .expect(replies.get(A) == Set())

  run lightBypassesTest = init
    .expect(bypass)
    .then(claim(A, Light))
    .expect(batch and replies.get(A) == Set(G1, G2))
    .expect(leases.get(G1).job == Medium and leases.get(G2).job == Small)
    .then(answer(A, true))
    .expect(claimFor(A).slots == 1 and held.get(A) == Set(G1, G2))

  run oversizeNeverBlocksTest = init
    .then(claim(B, Heavy))
    .expect(leases.get(G1).job == Medium)
    .then(answer(B, true))
    .expect(claimFor(B).slots == 0)
    .then(finish(B, G1))
    .expect(oversize)
    .then(claim(B, Heavy))
    .expect(replies.get(B) == Set(G2) and leases.get(G2).job == Small)

  run onePendingClaimTest = init
    .then(claim(A, Light))
    .expect(batch and held.get(A) == Set())
    .then(claim(A, Heavy).fail())

  run reviveBeforeReassignmentTest = init
    .then(claim(B, Neutral))
    .then(answer(B, true))
    .then(expire(G1))
    .then(renew(B, G1))
    .expect(leases.get(G1).life == Active and not(eligible(leases, claimFor(A)).contains(Medium)))

  run excludeHeldExecutionTest = init
    .then(claim(A, Neutral))
    .then(answer(A, true))
    .then(expire(G1))
    .expect(not(eligible(leases, claimFor(A)).contains(Medium)))
    .then(claim(A, Light))
    .expect(replies.get(A) == Set(G2) and leases.get(G2).job == Small)
    .then(answer(A, true))
    .then(claim(B, Neutral))
    .expect(displaced and leases.get(G1).life == Reassigned and claimFor(A).slots == 1)
    .then(answer(B, true))
    .then(renew(A, G1))
    .expect(held.get(A) == Set(G2) and held.get(B) == Set(G3) and claimFor(A).slots == 3)

  run lostBatchTest = init
    .then(claim(A, Light))
    .then(answer(A, false))
    .expect(lost and held.get(A) == Set())
    .then(expire(G1))
    .then(expire(G2))
    .then(claim(A, Light))
    .expect(replies.get(A) == Set(G3, G4))
    .expect(leases.get(G1).life == Reassigned and leases.get(G2).life == Reassigned)

  run delayedGrantTest = init
    .then(claim(B, Heavy))
    .then(expire(G1))
    .then(claim(A, Light))
    .then(answer(A, true))
    .then(answer(B, true))
    .expect(displaced and claimFor(B).slots == 0)
    .then(renew(B, G1))
    .expect(held.get(B) == Set() and leases.get(G2).life == Active)
}
