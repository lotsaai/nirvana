// A lease is a named lock with an expiry. One lock; locks are independent, so one is enough.
// FIXED: the resource accepts a write only if its token is the current one and the lease is
// live, checked in the same step as the write.
// Tokens are only compared for equality. A client "pauses" by simply not being scheduled
// while time passes and other clients act; its belief stays stale.
module LeaseLockFixed {
  type Client = int
  type Token = int // 0 = none; fresh tokens come from a counter and are never ordered
  type Lock = { token: Token, expiry: int }
  // Snapshot of the lock and clock taken in the step where the resource accepted the write.
  type Write = { client: Client, token: Token, lockToken: Token, expiry: int, at: int }

  pure val NONE: Token = 0
  pure val CLIENTS: Set[Client] = Set(1, 2)
  pure val TTL = 2        // lease length
  pure val MAX_TIME = 5   // bound on the clock
  pure val MAX_TOKENS = 3 // bound on how many tokens are ever minted

  var lock: Lock
  var now: int
  var minted: int                 // tokens minted so far; only used to mint a fresh one
  var belief: Client -> Token     // what each client thinks it holds
  var writes: Set[Write]          // accepted writes

  pure def expired(l: Lock, t: int): bool = t >= l.expiry
  pure def isFree(l: Lock): bool = l.token == NONE
  pure def isLive(l: Lock, t: int): bool = l.token != NONE and not(expired(l, t))

  action init: bool = all {
    lock' = { token: NONE, expiry: 0 },
    now' = 0,
    minted' = 0,
    belief' = CLIENTS.mapBy(_ => NONE),
    writes' = Set(),
  }

  action acquire(c: Client): bool = all {
    isFree(lock) or expired(lock, now),
    minted < MAX_TOKENS,
    lock' = { token: minted + 1, expiry: now + TTL },
    belief' = belief.set(c, minted + 1),
    minted' = minted + 1,
    now' = now,
    writes' = writes,
  }

  action renew(c: Client): bool = all {
    belief.get(c) == lock.token,
    isLive(lock, now),
    lock' = { ...lock, expiry: now + TTL },
    now' = now, minted' = minted, belief' = belief, writes' = writes,
  }

  action release(c: Client): bool = all {
    belief.get(c) != NONE,
    belief.get(c) == lock.token,
    lock' = { token: NONE, expiry: 0 },
    belief' = belief.set(c, NONE),
    now' = now, minted' = minted, writes' = writes,
  }

  action tick: bool = all {
    now < MAX_TIME,
    now' = now + 1,
    lock' = lock, minted' = minted, belief' = belief, writes' = writes,
  }

  action write(c: Client): bool = all {
    belief.get(c) != NONE,
    belief.get(c) == lock.token, // resource-side check, same step
    isLive(lock, now),
    writes' = writes.union(Set({ client: c, token: belief.get(c), lockToken: lock.token,
                                 expiry: lock.expiry, at: now })),
    lock' = lock, now' = now, minted' = minted, belief' = belief,
  }

  action step: bool = {
    nondet c = CLIENTS.oneOf()
    any { acquire(c), renew(c), release(c), tick, write(c) }
  }

  // At most one client holds a live lease (current token, not expired).
  val singleLiveHolder: bool =
    CLIENTS.filter(c => belief.get(c) == lock.token and isLive(lock, now)).size() <= 1

  // Every accepted write used the token that was current and live at that moment.
  val writeWasLive: bool = writes.forall(w =>
    w.token == w.lockToken and w.lockToken != NONE and w.at < w.expiry)

  // Two clients' writes accepted under overlapping leases: one used the current token,
  // another client's write used a different token in the same lock epoch.
  val noOverlappingWriters: bool = writes.forall(a => writes.forall(b =>
    (a.client != b.client and a.token == b.lockToken) implies b.token == b.lockToken))
}
