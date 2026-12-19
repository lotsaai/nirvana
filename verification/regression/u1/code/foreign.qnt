// -*- mode: Bluespec; -*-
/**
 * R4-U01 directed foreign-id generator (finding F1 fixed: owner decision 2026-12-20, design v0.md section 5) on the
 * code model (props.qnt imported unchanged, rap_min's constants). `foreignStep` takes five of `step`'s actions, each
 * argument from a subset of step's domain, chosen by the state of task 1 (the frozen spec's instance_min_guide.qnt
 * reaches the same witness w_C5_foreignIdRefused; random `step` sampling does not):
 *   1. no live lease and task 1 queued: claim it by an admitted worker (either) with a fresh lease id;
 *   2. live lease a without a session: open a session with an id not yet opened, for a's worker and lease;
 *   3. a is the first lease and its session stored nothing: send that session a batch of ids, no result item;
 *   4. a is the first lease and its session stored something: clock to a's expiresAt, then a takeover claim by
 *      either worker (the claim records the expiry: the code model's EXPIRE_ON_REQUEST);
 *   5. a is the second lease, its session stored nothing and the last reply was not bad_frame: send it a batch
 *      holding an id stored under the first session and an id stored nowhere (code: refused bad_frame, nothing stored);
 *   6. after that refusal: send the same session a batch of ids stored nowhere (stored), then reads of task 1.
 */
module foreign {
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
  val freshIds: Set[int] = LEASE_IDS.filter(i => not(leases.get(i).created))
  val live: Set[int] = made.filter(i => not(leases.get(i).released))
  val a: int = minOf(live, BIG)
  val la: Lease = leases.get(a)
  val first: bool = made.size() == 1
  val sessOf: Set[int] = SESSION_IDS.filter(y => sessions.get(y).opened and sessions.get(y).leaseId == a)
  val y: int = minOf(sessOf, BIG)
  val ownRows: List[Event] = events.select(e => e.sessionId == y)
  val unopened: Set[int] = SESSION_IDS.filter(z => not(sessions.get(z).opened))
  val allBatches: Set[List[int]] = EVENT_IDS.allListsUpTo(EVENT_IDS.size()).filter(b => b != [])
  def storedAnywhere(i: int): bool = events.select(e => e.id == i) != []
  def storedElsewhere(i: int): bool = events.select(e => e.id == i and e.sessionId != y) != []
  val freshOnly: Set[List[int]] = allBatches.filter(b => b.select(i => storedAnywhere(i)) == [])
  val foreignMix: Set[List[int]] =
    allBatches.filter(b => b.select(i => storedElsewhere(i)) != [] and b.select(i => not(storedAnywhere(i))) != [])

  val p1: bool = live == Set() and tasks.get(1).status == TQueued and freshIds != Set()
  val p2: bool = live != Set() and sessOf == Set() and unopened != Set()
  val p3: bool = live != Set() and sessOf != Set() and first and ownRows == []
  val p4clock: bool = live != Set() and sessOf != Set() and first and ownRows != [] and now < la.expiresAt
  val p4claim: bool = live != Set() and sessOf != Set() and first and ownRows != [] and now >= la.expiresAt
  val p5: bool = live != Set() and sessOf != Set() and not(first) and ownRows == [] and outcome != "bad_frame" and foreignMix != Set()
  val p6: bool = live != Set() and sessOf != Set() and not(first) and ownRows == [] and outcome == "bad_frame" and freshOnly != Set()

  // every action argument is a nondet pick (the driver reads picks by name), each from a subset of step's domain
  action foreignStep = {
    nondet t = Set(1).oneOf()
    nondet w = (if (p1 or p4claim) WORKERS else Set(la.workerId)).oneOf()
    nondet l = (if (live != Set()) Set(a) else LEASE_IDS).oneOf()
    nondet id = (if (freshIds != Set()) freshIds else LEASE_IDS).oneOf()
    nondet admit = Set(true).oneOf()
    nondet runnerOk = Set(true).oneOf()
    nondet x = (if (p2) unopened else if (sessOf != Set()) Set(y) else SESSION_IDS).oneOf()
    nondet batch = (if (p5) foreignMix else if (p6 and freshOnly != Set()) freshOnly else allBatches).oneOf()
    nondet results = Set(Set()).oneOf()
    nondet pay = PAYLOADS.oneOf()
    nondet c = (if (p4clock) Set(la.expiresAt) else Set(now)).oneOf()
    any {
      all { p1 or p4claim, env_claim(t, w, admit, id) },
      all { p2, env_sessionOpen(x, t, w, l, runnerOk) },
      all { p3 or p5 or p6, env_sessionEvents(x, w, l, batch, results, pay) },
      all { p4clock, env_clock(c) },
      all { not(p1 or p2 or p3 or p4clock or p4claim or p5 or p6), env_read(t) },
    }
  }

  // reachability check for this generator only: the last step was the foreign-id refusal
  val r_foreignRefused: bool = lastReq.kind == KIngest and outcome == "bad_frame" and events == prevEvents
}
