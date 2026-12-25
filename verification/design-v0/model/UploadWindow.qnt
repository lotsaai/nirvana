// §§5.4, 5.8. Follow an arbitrary PUT of one execution. Unlike Pipeline's
// single wire, renewals and competing PUTs can finish while it is pending.
// Time is control-plane time. Zero denotes absence; positive values name bodies.
module UploadWindow {
  const ttl: int
  type Phase = Idle | Streaming | Staged | Accepted | Refused
  type Window = { now: int, due: int, since: int, displaced: bool, phase: Phase,
                  began: int, body: int, visible: int, inherited: int }
  var io: Window
  var before: Window
  // History monitor, never used to enable a transition or decide the response.
  var gap: bool
  var previousGap: bool
  pure val zero: Window = { now: 0, due: ttl, since: 0, displaced: false, phase: Idle,
                            began: 0, body: 0, visible: 0, inherited: 0 }
  pure def live(x: Window): bool = not(x.displaced) and x.now < x.due
  pure def pending(x: Window): bool = x.phase == Streaming or x.phase == Staged
  action init = all { ttl > 0, io' = zero, before' = zero, gap' = false, previousGap' = false }
  action move(x: Window): bool = all {
    before' = io, io' = x, previousGap' = gap,
    gap' = (pending(x) and (not(live(x)) or (pending(io) and gap)))
  }
  action tick = move({ ...io, now: io.now+1 })
  // A timely extension keeps the interval. Revival starts a different one,
  // even though the lease ID itself is unchanged.
  action renew = all {
    not(io.displaced),
    move({ ...io, due: io.now+ttl, since: if (io.now < io.due) io.since else io.now })
  }
  action takeover = all {
    not(io.displaced), io.now >= io.due,
    move({ ...io, displaced: true, inherited: io.visible })
  }
  action startUpload(payload: int): bool = all {
    io.phase == Idle, payload > 0, live(io),
    move({ ...io, phase: Streaming, body: payload, began: io.now, due: io.now+ttl })
  }
  action completeBytes = all { io.phase == Streaming, move({ ...io, phase: Staged }) }
  // Transfer completion is independent of lease loss. Only the visibility
  // decision is atomic with respect to the control plane, not the R2 PUT.
  action decide = all {
    io.phase == Staged,
    if (live(io) and io.began >= io.since)
      move({ ...io, phase: Accepted, visible: io.body })
    else move({ ...io, phase: Refused })
  }
  // Other valid commits to this key may race the distinguished upload.
  action otherPut(payload: int): bool = all {
    live(io), payload > 0, move({ ...io, visible: payload, due: io.now+ttl })
  }
  // An answer can be delayed or lost. Neither changes the commit decision.
  action retire = all { io.phase == Accepted or io.phase == Refused, move({ ...io, phase: Idle }) }
  action step = {
    nondet payload = Set(1,2).oneOf()
    any { tick, renew, takeover, startUpload(payload), completeBytes, decide, otherPut(payload), retire }
  }
  invariant admission = (before.phase == Idle and io.phase == Streaming) implies live(before)
  invariant uninterrupted = (before.phase == Staged and io.phase == Accepted) implies
    (not(previousGap) and live(before))
  invariant privateStaging = (before.phase == Streaming and io.phase == Staged) implies
    io.visible == before.visible
  invariant stableHandoff = io.displaced implies io.visible == io.inherited
  invariant receiptSound = (before.phase == Staged and not(pending(io))) implies
    ((io.phase == Accepted and io.visible == before.body) or
     (io.phase == Refused and io.visible == before.visible and previousGap))
}
