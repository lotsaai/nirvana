// U2b properties: one per approved clause C12-C15 and C17 (s2/CLAUSES.tsv), and the witnesses. Reads only the
// observable names listed in OBSERVABLE.tsv.
module props {
  import model.* from "./model"
  export model.*

  pure def containsItem(l: List[Item], it: Item): bool = l.indices().exists(j => l[j] == it)
  pure def isPrefix(a: List[Item], b: List[Item]): bool =
    a.length() <= b.length() and a.indices().forall(j => a[j] == b[j])

  // C12: for each session the control plane's stored items are a prefix of the items the worker enqueued, with
  // the same seq, type and payload, each stored once (a prefix of a list with distinct seqs repeats none),
  // across disconnects, reconnects, daemon restarts and lost replies or acknowledgements.
  val C12_StoredPrefix: bool =
    SESSIONS.forall(s => isPrefix(cpEvents.get(s), enqueuedItems.get(s)))

  // C13: the worker deletes an outbox item only after the control plane has stored it, unless the worker
  // interrupted the session after losing its lease. An enqueued item no longer in the outbox is deleted. The
  // exception covers only the items the lease-loss interrupt itself deleted (interruptDropped), and only when the
  // control plane's lease had been lost before that interrupt ran (interruptAfterLoss; "losing" read as in NOTES Q1).
  val C13_DeleteOnlyStored: bool =
    SESSIONS.forall(s => {
      val enq = enqueuedItems.get(s)
      enq.indices().forall(k =>
        containsItem(outboxItems.get(s), enq[k])
        or containsItem(cpEvents.get(s), enq[k])
        or (workerSessions.get(s).state == "interrupted" and interruptAfterLoss.get(s)
            and interruptDropped.get(s).contains(enq[k].seq)))
    })

  // C14: the worker sets a session to closed only after the control plane has stored its result item.
  val C14_ClosedAfterResult: bool =
    SESSIONS.forall(s => {
      val ws = workerSessions.get(s)
      val ev = cpEvents.get(s)
      ws.state == "closed" implies ev.indices().exists(j => ev[j].typ == "result" and ev[j].seq == ws.terminalSeq)
    })

  // C15: while the session's lease stays live, the daemon and the control plane keep running and messages are
  // eventually delivered, every item the worker enqueues is eventually stored and acknowledged. "Lease live":
  // not expired, swept or cancelled (released by its own result counts as live: the result's commit releases it).
  // The daemon keeps running: crashes are finite (budget) and restarts are fair. Delivery: the named control
  // deliveryFair. The worker's own steps: engineFair.
  def leaseHeld(s: int): bool = cpLease.get(s) == "live" or cpLease.get(s) == "settled"
  temporal C15_Progress =
    (engineFair and deliveryFair) implies
      SESSIONS.forall(s =>
        always(leaseHeld(s)) implies
          1.to(MAX_SEQ).forall(n =>
            always(workerSessions.get(s).lastSeq >= n implies
              eventually(cpEvents.get(s).length() >= n and workerSessions.get(s).ackedSeq >= n))))

  // C17: after the worker receives a cancel for a task, it sends nothing more for that task's session; once the
  // control plane has confirmed that the session's result was not stored, the worker marks the session
  // interrupted. "Receives" is the worker's handling of the cancel frame (cancelReceived, NOTES Q10); "sends
  // nothing more" covers session_events frames (Q9); "confirmed" is notStoredConfirmed (Q11). The clause's "if the
  // result was stored the task stands as finished" is not formalized: unreachable after a received cancel (ruling
  // 2026-12-17T2300Z, NOTES Q12). "Marks interrupted" is read one way: with the confirmation the session is
  // interrupted; interrupting earlier is not excluded (NOTES Q14).
  val C17_CancelStops: bool =
    SESSIONS.forall(s => cancelReceived.get(s) implies all {
      not(sentAfterCancel.get(s)),
      notStoredConfirmed.get(s) implies workerSessions.get(s).state == "interrupted",
    })

  // ---- witnesses (one --observation per run)
  // C12: items stored after the connection was re-established
  val W_C12_StoredAfterReconnect: bool =
    connections >= 2 and SESSIONS.exists(s => cpEvents.get(s).length() >= 2)
  // C12/C13: an already stored item reaches the control plane again after its ack was lost
  val W_ResendAfterLostAck: bool = SESSIONS.exists(s => resentAfterLostAck.get(s))
  // C12/C15: two different session_events batches of one session in flight at once
  val W_TwoBatchesInFlight: bool =
    SESSIONS.exists(s => {
      val fs = framesToCp.select(f => f.tag == "events" and f.s == s)
      fs.indices().exists(i => fs.indices().exists(j => fs[i].items != fs[j].items))
    })
  // C13: rows deleted by acknowledgement
  val W_C13_DeletedAfterStored: bool =
    SESSIONS.exists(s => workerSessions.get(s).ackedSeq >= 2 and workerSessions.get(s).state != "interrupted")
  // C13: the lease-loss interrupt, run after the lease was lost, drops an item the control plane never stored
  // (the exception is reachable)
  val W_C13_InterruptDropsUnstored: bool =
    SESSIONS.exists(s => workerSessions.get(s).state == "interrupted" and interruptAfterLoss.get(s)
                         and enqueuedItems.get(s).indices().exists(k =>
                               interruptDropped.get(s).contains(enqueuedItems.get(s)[k].seq)
                               and not(containsItem(cpEvents.get(s), enqueuedItems.get(s)[k]))))
  // C13/C14: a session with its result queued, interrupted after losing its lease
  val W_SettledInterrupted: bool =
    SESSIONS.exists(s => workerSessions.get(s).state == "interrupted" and workerSessions.get(s).terminalSeq != 0)
  // C14: a session closed
  val W_C14_Closed: bool = SESSIONS.exists(s => workerSessions.get(s).state == "closed")
  // C15: every item of a session stored and acknowledged, the session closed
  val W_C15_AllAcked: bool =
    SESSIONS.exists(s => workerSessions.get(s).state == "closed" and workerSessions.get(s).ackedSeq == MAX_SEQ
                         and cpEvents.get(s).length() == MAX_SEQ)
  // C17: a cancel received for a session with its result queued (not stored); the worker waited for the next
  // hello_ok's confirmation before interrupting it
  val W_C17_CancelSettled: bool =
    SESSIONS.exists(s => cancelReceived.get(s) and workerSessions.get(s).terminalSeq != 0
                         and workerSessions.get(s).state == "interrupted")
  // C17: the waiting window: cancel received, result queued, session neither interrupted nor closed yet
  val W_C17_CancelAwaitConfirm: bool =
    SESSIONS.exists(s => cancelReceived.get(s) and workerSessions.get(s).state == "settled")
  // C17: a cancel received for a running session that had enqueued items
  val W_C17_CancelRunning: bool =
    SESSIONS.exists(s => cancelReceived.get(s) and workerSessions.get(s).terminalSeq == 0
                         and enqueuedItems.get(s).length() >= 1)
}
