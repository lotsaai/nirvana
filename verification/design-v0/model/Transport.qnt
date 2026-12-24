// REST attempt scheduler. A retry resends the same payload. For acquisition the
// payload is only the bid, never an allocation key. Time units are seconds.
module Transport {
  const timeout: int
  const retries: int
  const firstDelay: int
  const lifetime: int
  const pingEvery: int
  const pongWait: int
  type Kind = Acquire | Extend | Report | File
  type Wire = { now: int, socket: bool, responsive: bool, ping: int, pong: int,
    kind: Kind, phase: str, payload: int, count: int, deadline: int, retryAt: int,
    expiry: int, delay: int, pending: bool, disposition: str, lastHandled: int }
  var wire: Wire
  var prev: Wire
  var event: str
  val empty = { now: 0, socket: true, responsive: true, ping: pingEvery, pong: -1, kind: Report,
    phase: "idle", payload: 0, count: 0, deadline: 0, retryAt: 0, expiry: 0, delay: firstDelay,
    pending: false, disposition: "", lastHandled: -1 }
  action init = all {
    timeout > 0, firstDelay > 0, retries >= 0, lifetime > 0, pingEvery > 0,
    pongWait > 0, wire' = empty, prev' = empty, event' = "init"
  }
  action act(e: str,x: Wire): bool = all { event' = e, prev' = wire, wire' = x }
  action begin(k: Kind,v: int): bool = all {
    wire.phase == "idle", wire.socket, wire.responsive,
    act("request",{ ...wire, kind: k, payload: v, count: 0, deadline: wire.now+timeout,
      expiry: wire.now+lifetime, delay: firstDelay, pending: k == Report or k == File,
      phase: "waiting", disposition: "", lastHandled: -1 })
  }
  pure def offline(s: Wire): Wire =
    { ...s, socket: false, responsive: false, phase: "down", disposition: "reconfirm" }
  pure def failed(s: Wire,limit: int): Wire =
    if (s.kind == Acquire and s.count >= limit) { ...offline(s), disposition: "abandon" }
    else if (s.kind == Extend and s.now >= s.expiry) offline(s)
    else if (s.count >= limit) offline(s)
    else { ...s, phase: "backoff", retryAt: s.now+s.delay }
  // Observe the last processed attempt across lost answers. The retry count is local, never a grant key.
  action handleClaim = all {
    wire.phase == "waiting", wire.kind == Acquire, wire.lastHandled < wire.count,
    act("claim",{ ...wire, lastHandled: wire.count })
  }
  action temporary = all { wire.phase == "waiting", act("temporary",failed(wire,retries)) }
  action answered(status: int): bool = all {
    wire.phase == "waiting",
    act("answered",{ ...wire, phase: "idle", pending: false, disposition: "answered",
      lastHandled: if (wire.kind == Acquire and status == 200) wire.count else wire.lastHandled })
  }
  action receive(status: int): bool = if (Set(419,429,500,502,503,504).contains(status)) temporary else answered(status)
  action progress = all {
    wire.phase == "waiting", wire.kind == File,
    act("bytes",{ ...wire, deadline: wire.now+timeout })
  }
  pure def retried(wireState: Wire,interval: int): Wire = { ...wireState,
    count: wireState.count+1, delay: wireState.delay*2, phase: "waiting", deadline: wireState.now+interval }
  action retry = all {
    wire.phase == "backoff", wire.now >= wire.retryAt,
    act("retry",retried(wire,timeout))
  }
  action pong = all {
    wire.pong >= 0, wire.socket, act("pong",{ ...wire, pong: -1 })
  }
  pure def onSecond(w: Wire,limit: int,pingInterval: int,wait: int): (str, Wire) = {
    val t = w.now+1
    val s = { ...w, now: t }
    if (s.socket and s.pong >= 0 and t >= s.pong) ("close",offline(s))
    else if (s.kind == Extend and (s.phase == "waiting" or s.phase == "backoff") and t >= s.expiry)
      ("expiry",offline(s))
    else if (s.phase == "waiting" and t >= s.deadline) ("timeout",failed(s,limit))
    else if (s.socket and s.pong < 0 and t >= s.ping)
      ("ping",{ ...s, ping: t+pingInterval, pong: t+wait })
    else ("time",s)
  }
  action second = {
    val nextWire = onSecond(wire,retries,pingEvery,pongWait)
    act(nextWire._1,nextWire._2)
  }
  // The connection already owns ping/pong. This clock is only for an in-flight renewal.
  pure def advanceRequest(w: Wire,limit: int): Wire = {
    val s = { ...w, now: w.now+1 }
    if (s.kind == Extend and (s.phase == "waiting" or s.phase == "backoff") and s.now >= s.expiry) offline(s)
    else if (s.phase == "waiting" and s.now >= s.deadline) failed(s,limit) else s
  }
  // Enter only after the connection machine has finished confirmations.
  action restored = {
    val s = { ...wire, socket: true, responsive: true, ping: wire.now+pingEvery, pong: -1,
      count: 0, deadline: wire.now+timeout, delay: firstDelay, lastHandled: -1 }
    all {
      wire.phase == "down",
      if (wire.pending) act("replay",{ ...s, phase: "waiting" })
      else act("restore",{ ...s, phase: "idle" })
    }
  }
  action fresh = {
    nondet k = Set(Acquire,Extend,Report,File).oneOf()
    begin(k,wire.now)
  }
  action step = any { fresh, second, pong, handleClaim, receive(503), receive(200), retry, progress, restored }
  invariant payloadImmutable = prev.pending and event != "answered" implies
    (wire.pending and wire.kind == prev.kind and wire.payload == prev.payload)
  invariant bounded = wire.count <= retries and (event == "retry" implies and {
    wire.kind == prev.kind, wire.payload == prev.payload, wire.count == prev.count+1,
    wire.delay > prev.delay, wire.now >= prev.retryAt,
    wire.kind != Extend or wire.now < wire.expiry })
  invariant abandonedOnlyAfterRetries = (event == "timeout" or event == "temporary") and
    wire.disposition == "abandon" implies (wire.kind == Acquire and wire.count == retries and not(wire.pending))
  invariant noAcquisitionReplay = wire.kind == Acquire implies and {
    not(wire.pending),
    (event == "retry" implies and {
      prev.phase == "backoff", wire.lastHandled == prev.lastHandled, wire.lastHandled < wire.count }),
    (event == "claim" implies (prev.lastHandled < prev.count and wire.lastHandled == prev.count)),
    (event == "restore" implies wire.phase == "idle" and wire.lastHandled == -1),
    event != "replay"
  }
  invariant noProbe = event == "ping" implies
    (wire.count == prev.count and wire.phase == prev.phase and wire.payload == prev.payload)
  val disconnected = not(wire.socket)
}
