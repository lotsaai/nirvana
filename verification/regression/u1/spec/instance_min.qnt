// -*- mode: Bluespec; -*-
/**
 * U1 minimum instance: every constant of `model` fixed for bounded runs (`quint run instance_min.qnt`).
 *
 * Why each size reaches its clause's failure (reasoned, not checked for every smaller instance: NOTES.md):
 * - TASKS = {1}: C1-C8 are all per task (or per session of a task); one task suffices, and two workers contending
 *   for it reach every interleaving of claim, takeover, renew, settle, cancel and sweep on it.
 * - WORKERS = {1, 2}: C1, C2 and C7 need a second worker: a takeover by another worker (w_C1_twoLeasesOneTask,
 *   w_C7_takeoverUnswept) and a stale frame of the old holder while the new one holds the lease
 *   (w_C2_staleFrameRefused). One worker cannot show two workers of one task in flight.
 * - LEASE_IDS = {1, 2, 3}: MAX_ATTEMPTS = 2 leases reach the last attempt and its expiry (C8), and a third id lets a
 *   claim past the maximum be attempted (v_C8_takeoverIgnoresMax needs a third lease to violate attempts <= max).
 * - SESSION_IDS = {1, 2}: a session of the first lease and a second one for the lease after a takeover (C2, C4, C7
 *   step parts over two sessions of one task).
 * - EVENT_IDS = {1, 2, 3} (R2-U01, was MAX_SEQ = 3): a result after at least one other item
 *   (w_C3_resultAfterEvents), a batch that resends a stored id beside a new one (w_C5_resendSkipsStored), a batch
 *   with two new ids to show their order and a repeat within one batch; batches are lists of up to 3 ids.
 * - TTL = 2, MAX_TIME = 4: a lease taken at 0 expires at 2; the clock can pass the expiry of a second lease taken
 *   at 2 (expiresAt 4) and step back below it (C8: the n_unfail trace of S2-U04 reaches now 4 then 2), and a renew
 *   can extend a lease (expiresAt 2 -> 3 or 4, w_C2_renewExtends).
 * - MAX_ATTEMPTS = 2: the smallest maximum with a takeover below it (attempt 1 -> 2, C7 (b), w_C7_holderReclaims)
 *   and a last attempt that can expire (C8). The sweep's code default is 3 (tasks.ts:183); 2 reaches the same cases
 *   in fewer steps.
 */
module instance_min {
  import props(
    TASKS = Set(1),
    WORKERS = Set(1, 2),
    SESSION_IDS = Set(1, 2),
    LEASE_IDS = Set(1, 2, 3),
    EVENT_IDS = Set(1, 2, 3),
    TTL = 2,
    MAX_TIME = 4,
    MAX_ATTEMPTS = 2,
  ).* from "./props"
}
