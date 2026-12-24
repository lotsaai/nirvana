// One worker across all its leases. The queue and job transitions are the
// orthogonal server projections Dispatch and Ledger.
module Connection {
  import Timer.* from "./Timer"
  export Timer.*
  const period: int
  const notifyDelay: int
  const rate: int
  const ids: Set[int]
  type Client = {
    epoch: int, socket: bool, responsive: bool, due: Set[int], held: Set[int],
    pending: Set[int], replay: Set[int], seen: Set[int], running: Set[int],
    free: bool, busy: bool, issued: int, resolved: int,
    wakeAt: int, follow: bool, scheduled: bool, clock: Clock, notices: List[int]
  }
  var client: Client
  var old: Client
  var event: str
  var which: int
  pure val asleep: Client = {
    epoch: 0, socket: false, responsive: false, due: Set(), held: Set(), pending: Set(),
    replay: Set(), seen: Set(), running: Set(), free: true, busy: false, issued: 0, resolved: 0,
    wakeAt: -1, follow: false, scheduled: true, clock: zero, notices: List()
  }
  pure def up(c: Client): bool = c.socket and c.responsive and c.due.size() == 0
  pure def willing(c: Client): bool = up(c) and c.replay.size() == 0 and c.free and not(c.busy)
  action init = all {
    period > 0, notifyDelay > 0, rate > 0, client' = asleep, old' = asleep, event' = "init", which' = 0
  }
  action act(e: str,i: int,c: Client): bool = all {
    client' = c, old' = client, event' = e, which' = i
  }
  // Replacing the socket invalidates the previous epoch. An unanswered
  // acquisition is abandoned, never replayed. Its CP grant may still exist.
  action open = all {
    not(up(client)), not(client.busy),
    act("open",0,{ ...client, socket: true, responsive: true, epoch: client.epoch+1,
      due: client.held, replay: client.pending, scheduled: true, follow: false })
  }
  action failLink(stillOpen: bool): bool = all {
    client.socket,
    act("loss",0,{ ...client, socket: stillOpen, responsive: false, busy: false,
       resolved: client.resolved+(if (client.busy) 1 else 0) })
  }
  action confirm(i: int,stale: bool): bool = all {
    client.socket, client.responsive, client.due.contains(i),
    act(if (stale) "stale" else "confirm",i,{ ...client, due: client.due.exclude(Set(i)),
      held: if (stale) client.held.exclude(Set(i)) else client.held })
  }
  action queue(i: int): bool = all {
    client.held.contains(i), not(client.pending.contains(i)),
    act("queue",i,{ ...client, pending: client.pending.union(Set(i)) })
  }
  action reportAck(i: int): bool = all {
    up(client), client.pending.contains(i),
    act("replay",i,{ ...client, pending: client.pending.exclude(Set(i)),
                    replay: client.replay.exclude(Set(i)) })
  }
  action stop(i: int): bool = all {
    client.running.contains(i), not(client.held.contains(i)),
    act("stop",i,{ ...client, running: client.running.exclude(Set(i)), free: true, scheduled: true })
  }
  action finish(i: int): bool = all {
    up(client), client.held.contains(i), not(client.pending.contains(i)),
    act("finish",i,{ ...client, held: client.held.exclude(Set(i)) })
  }
  action tick = {
    val due = client.wakeAt >= 0 and client.clock.time+1 >= client.wakeAt
    val timer = pulse(client.clock,period,willing(client),client.scheduled or due)
    val sent = timer.lastTry == timer.time
    act(if (sent) "claim" else "tick",0,{ ...client, clock: timer,
      issued: client.issued+(if (sent) 1 else 0), busy: client.busy or sent,
      scheduled: client.scheduled and not(sent), wakeAt: if (sent) -1 else client.wakeAt })
  }
  action answer(grants: Set[int],space: bool): bool = all {
    client.busy, up(client), grants.subseteq(ids), grants.intersect(client.seen) == Set(),
    act("answer",0,{ ...client, busy: false, resolved: client.resolved+1,
      held: client.held.union(grants), seen: client.seen.union(grants), running: client.running.union(grants), free: space,
      scheduled: client.scheduled or client.follow, follow: false })
  }
  // Only the sending times need storage. A dropped/ignored notice consumes
  // rate capacity just like a delivered one. No idle CP tick or sweep.
  action notice(epoch: int,listen: bool): bool = {
    val t = client.clock.time
    val recent = client.notices.select(a => t-a < notifyDelay)
    val broadcast = recent.length() < rate
    val take = broadcast and client.socket and listen and epoch == client.epoch
    act(if (take) "notify" else "ignore",epoch,{ ...client,
      notices: if (broadcast) recent.append(t) else client.notices,
      follow: client.follow or (take and client.busy),
      wakeAt: if (take and not(client.busy) and client.wakeAt < 0) t+notifyDelay else client.wakeAt })
  }
  action respond = {
    nondet i = ids.oneOf()
    nondet b = Bool.oneOf()
    nondet grants = ids.powerset().oneOf()
    any { answer(grants,b), answer(Set(),true), confirm(i,b), reportAck(i), finish(i), stop(i), queue(i) }
  }
  action cancelNotice(i: int): bool = all {
    client.socket, client.held.contains(i),
    act("cancel",i,{ ...client, due: client.held })
  }
  action cancelHeld = {
    nondet i = client.held.oneOf()
    cancelNotice(i)
  }
  action network = any { open, cancelHeld, failLink(true), failLink(false), notice(client.epoch,true),
                         notice(client.epoch-1,true), notice(client.epoch,false) }
  action step = any { tick, respond, network }
  invariant outstanding = client.issued-client.resolved == (if (client.busy) 1 else 0)
  invariant confirmationFirst = (event == "claim" or event == "replay") implies
    (old.due == Set() and old.socket and old.responsive)
  invariant replayFirst = event == "claim" implies
    (old.replay == Set() and not(old.busy) and old.free)
  invariant heldBack = event == "open" implies
    (client.due == old.held and client.replay == old.pending and client.pending == old.pending)
  invariant cancelAll = event == "cancel" implies client.due == old.held
  invariant preservesPending = old.pending.forall(i =>
    client.pending.contains(i) or (event == "replay" and which == i))
  invariant coalesced = (event == "answer" and (old.follow or old.scheduled)) implies
    (client.scheduled and not(client.follow))
  invariant throttled = client.notices.select(t => client.clock.time-t < notifyDelay).length() <= rate
  invariant quietCP = (event == "tick" or event == "claim") implies client.notices == old.notices
  invariant noEarlySlot = (not(old.free) and client.free and event != "answer") implies
    (event == "stop" and not(client.held.contains(which) or client.running.contains(which)))
  val linkSafe = and {outstanding, confirmationFirst, replayFirst, heldBack, preservesPending,
                      coalesced, throttled, quietCP, noEarlySlot, cancelAll}
  val claimed = event == "claim"
  val replayed = event == "replay"
  val partition = client.socket and not(client.responsive)
}
