// -*- mode: Bluespec; -*-
/**
 * U1 next instance: one increment over instance_min in every dimension but MAX_ATTEMPTS
 * (`quint run instance_next.qnt`).
 *
 * - TASKS = {1, 2}: two tasks, so a sweep or a backward clock step that records several leases at once, and frames
 *   naming another task's lease, are explored (C1, C2, C7 (e), C8 per task).
 * - WORKERS = {1, 2, 3}: a third worker for takeovers by a worker that never held the task.
 * - LEASE_IDS = {1, 2, 3, 4}: both tasks can reach their last attempt (2 + 2 leases), or one task its last attempt
 *   while the other holds a lease.
 * - SESSION_IDS = {1, 2, 3}: a session per lease across a takeover, plus one for the other task.
 * - EVENT_IDS = {1, 2, 3, 4} (R2-U01, was MAX_SEQ = 4): longer batches, resends and repeats (C3, C5).
 * - TTL = 2, MAX_TIME = 5: leases taken at 0..3 can all expire, and the clock can step back below the last one (C8).
 * - MAX_ATTEMPTS = 2, as in instance_min: with 3 (the code default, tasks.ts:183) the 30-step, 50 000-sample runs of
 *   S2-U12 did not reach an expired last attempt often enough for the C8 hazards and the clock-back witness
 *   (logs/H-next-attempts3.log, logs/W-next-w_C8_clockBackStaysFailed-attempts3.log); the per-task attempt count is
 *   not what C8's failure depends on, only reaching the maximum.
 */
module instance_next {
  import props(
    TASKS = Set(1, 2),
    WORKERS = Set(1, 2, 3),
    SESSION_IDS = Set(1, 2, 3),
    LEASE_IDS = Set(1, 2, 3, 4),
    EVENT_IDS = Set(1, 2, 3, 4),
    TTL = 2,
    MAX_TIME = 5,
    MAX_ATTEMPTS = 2,
  ).* from "./props"
}
