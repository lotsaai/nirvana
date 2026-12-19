// -*- mode: Bluespec; -*-
/**
 * S4-U09 trace generator for depth, on the RA' code model (spec/model.qnt, spec/props.qnt: S2-U17's code model,
 * imported unchanged) at rap_min's constants (spec/rap_min.qnt). S4-U05's guided.qnt carried over: `guidedStep` takes
 * the same nine actions as `step` (model.qnt:572-595, now with env_read) with the same argument names, each argument
 * drawn from a non-empty subset of the domain `step` draws it from, so every guidedStep transition is a transition of
 * `step`. An extra pick `mode` (not an action argument) chooses per step: 0 takes step's own domains and all nine
 * actions; 1-3 take the frames of a live lease's holder (its task, worker and lease) and one-unit clock moves, and
 * leave out admin cancel and idle (both still taken in mode 0); mode 1 sends to any session id and replays a batch
 * whose every id that session already stored, modes 2-3 send to the lease's own session with an id it has not stored.
 * R4-U01 (seq-free code): batches are lists of event ids (EVENT_IDS) as in `step`; "at or below the cursor" became
 * "every id stored for the session", "above the cursor" became "some id not stored for it".
 * `exhaustStep` (claim by an admitted worker with a fresh id, the live lease's own renew, a read of its task, the
 * expiry check, any clock value) uses up MAX_ATTEMPTS. Nothing here is a property or a guard. The constants are
 * rap_min's, repeated because rap_min does not export its instance; a different TASKS, LEASE_IDS or SESSION_IDS
 * fails the driver's state check at step 0 (map keys).
 */
module guided {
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

  // leases with a row and no releasedAt; sessions opened for a lease
  val liveLeases: Set[int] = LEASE_IDS.filter(i => leases.get(i).created and not(leases.get(i).released))
  val freshIds: Set[int] = LEASE_IDS.filter(i => not(leases.get(i).created))
  def openedFor(l: int): Set[int] = SESSION_IDS.filter(y => sessions.get(y).opened and sessions.get(y).leaseId == l)
  val allBatches: Set[List[int]] = EVENT_IDS.allListsUpTo(EVENT_IDS.size()).filter(b => b != [])
  def storedFor(x: int, i: int): bool = events.select(e => e.sessionId == x and e.id == i) != []
  def freshBatches(x: int): Set[List[int]] = allBatches.filter(b => b.select(i => not(storedFor(x, i))) != [])
  def staleBatches(x: int): Set[List[int]] = allBatches.filter(b => b.select(i => not(storedFor(x, i))) == [])

  action guidedStep = {
    nondet mode = 0.to(3).oneOf()
    nondet l = (if (mode > 0 and liveLeases != Set()) liveLeases else LEASE_IDS).oneOf()
    nondet t = (if (mode > 0 and liveLeases.contains(l)) Set(leases.get(l).taskId) else TASKS.union(Set(UNKNOWN_TASK))).oneOf()
    nondet w = (if (mode > 0 and liveLeases.contains(l)) Set(leases.get(l).workerId) else WORKERS).oneOf()
    nondet x = (if (mode > 1 and openedFor(l) != Set()) openedFor(l) else SESSION_IDS).oneOf()
    nondet id = (if (mode > 0 and freshIds != Set()) freshIds else LEASE_IDS).oneOf()
    nondet batch = (
      if (mode > 1 and freshBatches(x) != Set()) freshBatches(x)
      else if (mode == 1 and staleBatches(x) != Set()) staleBatches(x)
      else allBatches
    ).oneOf()
    nondet results = EVENT_IDS.powerset().oneOf()
    nondet pay = PAYLOADS.oneOf()
    nondet c = (if (mode > 0) 0.to(MAX_TIME).filter(v => v == now + 1 or v == now - 1) else 0.to(MAX_TIME)).oneOf()
    nondet admit = Bool.oneOf()
    nondet runnerOk = Bool.oneOf()
    any {
      env_claim(t, w, admit, id),
      env_renew(t, w, l),
      env_sessionOpen(x, t, w, l, runnerOk),
      env_sessionEvents(x, w, l, batch, results, pay),
      all { mode == 0, env_adminCancel(t) },
      env_read(t),
      env_sweepTick,
      env_clock(c),
      all { mode == 0, idle },
    }
  }

  action exhaustStep = {
    nondet l = (if (liveLeases != Set()) liveLeases else LEASE_IDS).oneOf()
    nondet t = (if (liveLeases.contains(l)) Set(leases.get(l).taskId) else TASKS).oneOf()
    nondet w = (if (liveLeases.contains(l)) Set(leases.get(l).workerId) else WORKERS).oneOf()
    nondet id = (if (freshIds != Set()) freshIds else LEASE_IDS).oneOf()
    nondet admit = Set(true).oneOf()
    nondet c = 0.to(MAX_TIME).oneOf()
    any {
      env_claim(t, w, admit, id),
      env_renew(t, w, l),
      env_read(t),
      env_sweepTick,
      env_clock(c),
    }
  }
}
