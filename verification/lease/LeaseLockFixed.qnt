// A lease is a named lock with an expiry. One lock; locks are independent, so one is enough.
// FIXED: the resource accepts a write only if its token is the current one and the lease is
// live on real time, checked in the same step. It does not rely on the client's clock check.
// Tokens are only compared for equality. `now` is real time, read only by the lock server and
// the resource. Client clocks may lag `now` (by at most DRIFT), never lead. A paused client is
// one that is not scheduled while `now` moves on.
module LeaseLockFixed {
  type Client = int
  type Token = int // 0 = none; fresh tokens are minted in grant order
  type Lock = { token: Token, expiry: int }
  type ClientState = { belief: Token, clock: int, until: int } // until = local expiry
  type Grant = { token: Token, at: int, expiry: int, endWrite: int } // ghost; endWrite = #writes at release
  type Write = { client: Client, token: Token, at: int } // ghost; at = real time accepted
  type Sys = { lock: Lock, now: int, cs: Client -> ClientState, grants: List[Grant], writes: List[Write] }

  pure val NONE: Token = 0
  pure val CLIENTS: Set[Client] = Set(1, 2)
  pure val TTL = 2        // lease length
  pure val DRIFT = 2      // max lag of a client clock behind real time
  pure val MAX_TIME = 5   // bounds: real time, and number of grants
  pure val MAX_TOKENS = 3
  var m: Sys
  pure def isLive(l: Lock, t: int): bool = l.token != NONE and t < l.expiry
  pure def lastGrant(gs: List[Grant]): Grant = gs.nth(gs.length() - 1)
  pure def setLast(gs: List[Grant], g: Grant): List[Grant] = gs.replaceAt(gs.length() - 1, g)
  action init: bool = m' = {
    lock: { token: NONE, expiry: 0 }, now: 0, grants: List(), writes: List(),
    cs: CLIENTS.mapBy(_ => { belief: NONE, clock: 0, until: 0 }),
  }
  // The client stamps its local time when it sends; sending and granting are one step here.
  action acquire(c: Client): bool = {
    val tok = m.grants.length() + 1
    val s = m.cs.get(c)
    all {
      m.lock.token == NONE or m.now >= m.lock.expiry,
      m.grants.length() < MAX_TOKENS,
      m' = { ...m, lock: { token: tok, expiry: m.now + TTL },
             cs: m.cs.set(c, { ...s, belief: tok, until: s.clock + TTL }),
             grants: m.grants.append({ token: tok, at: m.now, expiry: m.now + TTL,
                                      endWrite: MAX_TOKENS * 100 }) },
    }
  }
  action renew(c: Client): bool = {
    val s = m.cs.get(c)
    all {
      s.belief == m.lock.token,
      isLive(m.lock, m.now),
      m' = { ...m, lock: { ...m.lock, expiry: m.now + TTL },
             cs: m.cs.set(c, { ...s, until: s.clock + TTL }),
             grants: setLast(m.grants, { ...lastGrant(m.grants), expiry: m.now + TTL }) },
    }
  }
  // Release frees the lock; the client may not learn it (lost reply), so its belief stays.
  action release(c: Client): bool = all {
    m.cs.get(c).belief != NONE,
    m.cs.get(c).belief == m.lock.token,
    m' = { ...m, lock: { token: NONE, expiry: 0 },
           grants: setLast(m.grants, { ...lastGrant(m.grants), endWrite: m.writes.length() }) },
  }
  action tick: bool = all {
    m.now < MAX_TIME,
    CLIENTS.forall(c => m.now + 1 - m.cs.get(c).clock <= DRIFT),
    m' = { ...m, now: m.now + 1 },
  }
  action clockTick(c: Client): bool = all {
    m.cs.get(c).clock < m.now,
    m' = { ...m, cs: m.cs.set(c, { ...m.cs.get(c), clock: m.cs.get(c).clock + 1 }) },
  }
  action write(c: Client): bool = {
    val s = m.cs.get(c)
    all {
      s.belief != NONE,
      s.clock < s.until, // client-side check
      s.belief == m.lock.token, // resource-side checks, same step as the write
      isLive(m.lock, m.now),
      m' = { ...m, writes: m.writes.append({ client: c, token: s.belief, at: m.now }) },
    }
  }
  action step: bool = {
    nondet c = CLIENTS.oneOf()
    any { acquire(c), renew(c), release(c), tick, clockTick(c), write(c) }
  }
  // At most one client holds a live lease (current token, not expired).
  val singleLiveHolder: bool =
    CLIENTS.filter(c => m.cs.get(c).belief == m.lock.token and isLive(m.lock, m.now)).size() <= 1
  // From the write and grant logs only: each write's token was granted, and the write
  // happened before that grant's latest expiry.
  val writesWereLive: bool = m.writes.indices().forall(i => m.grants.indices().exists(j =>
    m.grants.nth(j).token == m.writes.nth(i).token and m.writes.nth(i).at < m.grants.nth(j).expiry))
  // From the logs only: a token granted earlier is never written after a later-granted one.
  val writesInGrantOrder: bool = m.writes.indices().forall(i => m.writes.indices().forall(j =>
    i < j implies m.grants.indices().forall(a => m.grants.indices().forall(b =>
      (m.grants.nth(a).token == m.writes.nth(j).token and
       m.grants.nth(b).token == m.writes.nth(i).token) implies b <= a))))
  // From the logs only: no write with a token after its grant was released.
  val noWriteAfterRelease: bool = m.writes.indices().forall(i => m.grants.indices().forall(j =>
    m.grants.nth(j).token == m.writes.nth(i).token implies i < m.grants.nth(j).endWrite))
}