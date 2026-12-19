// -*- mode: Bluespec; -*-
/**
 * S4-U09 directed two-task generator (S4-U05's twotask.qnt on the RA' code model, spec/props.qnt imported
 * unchanged, rap_min's constants except TASKS = {1, 2}). `twoTaskStep` takes three of `step`'s actions, each
 * argument from a subset of step's domain, chosen by the state:
 *   - while a task is queued and a lease id is free: claim it by an admitted worker;
 *   - else while a live lease is not yet expired: move the clock to the latest live expiresAt;
 *   - else: the expiry check.
 * Every trace: claim both tasks at 0, clock 2, one expiry check expires both leases (the sweep loop, M27), claim one
 * task again (attempt 2, the last lease id), clock 4, the expiry check fails it (attempts >= MAX_ATTEMPTS, M11).
 */
module twotask {
  import props(
    TASKS = Set(1, 2),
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

  val freshIds: Set[int] = LEASE_IDS.filter(i => not(leases.get(i).created))
  val queuedTasks: Set[int] = TASKS.filter(t => tasks.get(t).status == TQueued)
  val canClaim: bool = queuedTasks != Set() and freshIds != Set()
  val pending: Set[int] = LEASE_IDS.filter(i =>
    leases.get(i).created and not(leases.get(i).released) and leases.get(i).expiresAt > now)
  val latest: int = pending.fold(now, (a, i) => if (leases.get(i).expiresAt > a) leases.get(i).expiresAt else a)

  action twoTaskStep = {
    nondet t = (if (canClaim) queuedTasks else TASKS).oneOf()
    nondet w = WORKERS.oneOf()
    nondet admit = Set(true).oneOf()
    nondet id = (if (freshIds != Set()) freshIds else LEASE_IDS).oneOf()
    nondet c = Set(latest).oneOf()
    any {
      all { canClaim, env_claim(t, w, admit, id) },
      all { not(canClaim), pending != Set(), env_clock(c) },
      all { not(canClaim), pending == Set(), env_sweepTick },
    }
  }
}
