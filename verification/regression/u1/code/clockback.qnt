// -*- mode: Bluespec; -*-
/**
 * S4-U09 directed clock-back generator (the S6-U04 T1/RA' R trigger, repro/clockback.ts, as model traces) on the RA'
 * code model (spec/props.qnt imported unchanged, rap_min's constants). `clockBackStep` takes four of `step`'s
 * actions, each argument from a subset of step's domain, chosen by the state of the trace's one lease `l`:
 *   1. no lease yet: claim task 1 by an admitted worker (any of the two);
 *   2. l live and the clock below its expiresAt: clock to expiresAt;
 *   3. l unreleased and the clock at or past expiresAt: the holder's renew (refused lease_expired; RA' records it);
 *   4. l released and the clock at or past expiresAt: the clock steps back below expiresAt (any such value);
 *   5. l released, the clock below expiresAt and the last step a clock step: the holder's renew again (with RA' the
 *      lease stays ended: stale_lease; at cd2e984 the renew is accepted and extends the lease);
 *   6. otherwise: a read of task 1 (task.get).
 */
module clockback {
  import props(
    TASKS = Set(1),
    WORKERS = Set(1, 2),
    SESSION_IDS = Set(1, 2),
    LEASE_IDS = Set(1, 2, 3),
    EVENT_IDS = Set(1, 2, 3),
    TTL = 2,
    MAX_TIME = 4,
    MAX_ATTEMPTS = 2,
    NOW0 = 0,
    EXPIRE_ON_REQUEST = true,
    RECORD_ON_REFUSAL = true,
    OPEN_RECORD = 2,
  ).* from "./props"

  val made: Set[int] = LEASE_IDS.filter(i => leases.get(i).created)
  val cl: int = minOf(made, BIG)
  val ls: Lease = leases.get(cl)
  val s1: bool = made == Set()
  val s2: bool = not(s1) and not(ls.released) and now < ls.expiresAt
  val s3: bool = not(s1) and not(ls.released) and now >= ls.expiresAt
  val s4: bool = not(s1) and ls.released and now >= ls.expiresAt
  val s5: bool = not(s1) and ls.released and now < ls.expiresAt and lastReq.kind == KClock

  // every action argument is a nondet pick (the driver reads picks by name), each from a subset of step's domain
  action clockBackStep = {
    nondet t = Set(1).oneOf()
    nondet w = (if (s1) WORKERS else Set(ls.workerId)).oneOf()
    nondet l = (if (s1) LEASE_IDS else Set(cl)).oneOf()
    nondet admit = Set(true).oneOf()
    nondet id = (if (s1) LEASE_IDS else LEASE_IDS.filter(i => not(leases.get(i).created)).union(Set(cl))).oneOf()
    nondet c = (if (s2) Set(ls.expiresAt) else if (s4) 0.to(ls.expiresAt - 1) else Set(now)).oneOf()
    any {
      all { s1, env_claim(t, w, admit, id) },
      all { s2, env_clock(c) },
      all { s3 or s5, env_renew(t, w, l) },
      all { s4, env_clock(c) },
      all { not(s1 or s2 or s3 or s4 or s5), env_read(t) },
    }
  }
}
