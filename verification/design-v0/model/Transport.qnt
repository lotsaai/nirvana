// REST attempt scheduler. One immutable payload is identified by its
// value, not a new worker-issued ID. Time units are seconds.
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
    expiry: int, delay: int, pending: bool, disposition: str }
  var wire: Wire
  var prev: Wire
  var event: str
  val empty = { now: 0, socket: true, responsive: true, ping: pingEvery, pong: -1, kind: Report,
    phase: "idle", payload: 0, count: 0, deadline: 0, retryAt: 0, expiry: 0, delay: firstDelay,
    pending: false, disposition: "" }
  action init = all {
    timeout > 0, firstDelay > 0, retries >= 0, lifetime > 0, pingEvery > 0,
    pongWait > 0, wire' = empty, prev' = empty, event' = "init"
  }
  action act(e: str,x: Wire): bool = all { event' = e, prev' = wire, wire' = x }
  action begin(k: Kind,v: int): bool = all {
    wire.phase == "idle", wire.socket, wire.responsive,
    act("request",{ ...wire, kind: k, payload: v, count: 0, deadline: wire.now+timeout,
      expiry: wire.now+lifetime, delay: firstDelay, pending: k == Report or k == File,
      phase: "waiting", disposition: "" })
  }
  pure def offline(s: Wire): Wire =
    { ...s, socket: false, responsive: false, phase: "down", disposition: "reconfirm" }
  pure def failed(s: Wire,limit: int): Wire =
    if (s.kind == Acquire) { ...offline(s), disposition: "abandon" }
    else if (s.kind == Extend and s.now >= s.expiry) offline(s)
    else if (s.count >= limit) offline(s)
    else { ...s, phase: "backoff", retryAt: s.now+s.delay }
  action receive(status: int): bool = all {
    wire.phase == "waiting",
    if (Set(419,429,500,502,503,504).contains(status))
      act("temporary",failed(wire,retries))
    else act("answered",{ ...wire, phase: "idle", pending: false, disposition: "answered" })
  }
  action progress = all {
    wire.phase == "waiting", wire.kind == File,
    act("bytes",{ ...wire, deadline: wire.now+timeout })
  }
  action retry = all {
    wire.phase == "backoff", wire.now >= wire.retryAt,
    act("retry",{ ...wire, count: wire.count+1, delay: wire.delay*2,
      phase: "waiting", deadline: wire.now+timeout })
  }
  action pong = all {
    wire.pong >= 0, wire.socket, act("pong",{ ...wire, pong: -1 })
  }
  action second = {
    val t = wire.now+1
    val s = { ...wire, now: t }
    if (s.socket and s.pong >= 0 and t >= s.pong) act("close",offline(s))
    else if (s.kind == Extend and (s.phase == "waiting" or s.phase == "backoff") and t >= s.expiry)
      act("expiry",offline(s))
    else if (s.phase == "waiting" and t >= s.deadline) act("timeout",failed(s,retries))
    else if (s.socket and s.pong < 0 and t >= s.ping)
      act("ping",{ ...s, ping: t+pingEvery, pong: t+pongWait })
    else act("time",s)
  }
  // Enter only after the connection machine has finished confirmations.
  action restored = all {
    wire.phase == "down",
    act("replay",{ ...wire, socket: true, responsive: true, ping: wire.now+pingEvery, pong: -1,
      phase: if (wire.pending) "waiting" else "idle", count: 0, deadline: wire.now+timeout, delay: firstDelay })
  }
  action fresh = {
    nondet k = Set(Acquire,Extend,Report,File).oneOf()
    begin(k,wire.now)
  }
  action step = any { fresh, second, pong, receive(503), receive(200), retry, progress, restored }
  val immutable = prev.pending and event != "answered" implies
    (wire.pending and wire.kind == prev.kind and wire.payload == prev.payload)
  val bounded = wire.count <= retries and (event == "retry" implies and {
    wire.kind != Acquire, wire.delay > prev.delay, wire.now >= prev.retryAt,
    wire.kind != Extend or wire.now < wire.expiry })
  val noProbe = event == "ping" implies
    (wire.count == prev.count and wire.phase == prev.phase and wire.payload == prev.payload)
  val disconnected = not(wire.socket)
}
