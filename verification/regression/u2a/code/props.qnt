// Properties of U2a (clauses C9-C11 of verification/core/s2/CLAUSES.tsv, C9 as reworded to "complete non-empty
// line"), over the observable state listed in OBSERVABLE.tsv. The model is imported unchanged; S3's code-anchored
// model declares the same names. Repaired by R2-U02 (ROLLBACK-S8-S2-seq.md): C9 and C10 are stated over list
// positions of the outbox and event ids compared with == only; no integer seq.
module props {
  import model.* from "./model"
  export model.*

  // ---- helpers over observable state
  // The outbox items of a session that stand for lines: every inserted row except the result item.
  pure def lineItems(q: List[Item]): List[Item] =
    q.foldl(List(), (acc, it) => if (it.itype == "result") acc else acc.append(it))
  pure def hasResult(q: List[Item]): bool = q.indices().exists(i => q[i].itype == "result")
  // The complete non-empty lines of a file, in file order: the lines C9 speaks of. An empty line (a bare newline)
  // is no such line and becomes no item (owner ruling 2026-12-17, C9 reworded).
  pure def nonEmpty(ls: List[Line]): List[Line] =
    ls.foldl(List(), (acc, l) => if (l.kind == "empty") acc else acc.append(l))
  // What C9 says a complete non-empty line becomes: the event for a valid line, else one `invalid_line` item.
  pure def expectedType(l: Line): str = if (l.kind == "valid") "event" else "invalid_line"
  pure def expectedPay(l: Line): int = if (l.kind == "valid") l.pay else 0
  def lineItemCount(s: str): int = lineItems(enqueued.get(s)).length()
  def lineCount(s: str): int = nonEmpty(events.get(s)).length()

  // ---- C9 (Conservation, safety): every complete non-empty line becomes exactly one outbox item, in file order,
  // across daemon crashes at any step. Safety reading: the line items are, position by position (emit order), the
  // items of the first complete non-empty lines of the file (no line twice, none skipped, none reordered, nothing
  // that is not such a line); every item of the session carries its own event id (no two items share one, so each
  // line's item is stored at most once by id); and once the result is queued (no item can follow it) every complete
  // non-empty line in the file has its item. The "eventually" half is C11.
  val C9EveryLineOnce: bool = SESSIONS.forall(s => {
    val ls = nonEmpty(events.get(s))
    val q = enqueued.get(s)
    val items = lineItems(q)
    and {
      items.length() <= ls.length(),
      items.indices().forall(i => and {
        items[i].itype == expectedType(ls[i]),
        items[i].pay == expectedPay(ls[i]),
      }),
      q.indices().forall(i => q.indices().forall(j => q[i].id == q[j].id implies i == j)),
      hasResult(q) implies items.length() == ls.length(),
    }
  })

  // ---- C10 (Integrity, safety): no item is enqueued after the result item, and the result is the last item:
  // every result item sits at the last position of the session's outbox (so there is at most one), and the
  // session row says a result is queued exactly when the outbox holds one.
  val C10NothingAfterResult: bool = SESSIONS.forall(s => {
    val q = enqueued.get(s)
    and {
      q.indices().forall(i => q[i].itype == "result" implies i == q.length() - 1),
      resultQueued.get(s) == hasResult(q),
    }
  })

  // ---- C11 (Progress, liveness), as reworded by the owner (RULINGS-2026-12-18-C11.md): once the daemon has heard
  // from the control plane after a restart (hello_ok, observable `confirmed`), every complete non-empty line
  // appended while the session is not final is eventually enqueued. Read over complete non-empty lines, as C9 now
  // is: an empty line becomes no item (NOTES.md Q1). The conclusion excuses a final session, a daemon that is down
  // and a daemon that has not been confirmed since it last started. Fairness only for the daemon's own steps
  // (engine actions); the child's appends, crashes, interrupts and hello_ok are environment actions without
  // fairness and with a finite budget (hello_ok: at most one per daemon life).
  temporal engineFair: bool = and {
    SESSIONS.forall(s => 1.to(PER_TX).exists(n => tailRead(s, n)).weakFair(
      (events, partial, childAlive, written, logOffset, resultQueued, state, enqueued, window, daemonUp,
       crashes, interrupts, pendingAtCrash, confirmed))),
    SESSIONS.forall(s => tailCommit(s).weakFair(
      (events, partial, childAlive, written, logOffset, resultQueued, state, enqueued, window, daemonUp,
       crashes, interrupts, pendingAtCrash, confirmed))),
    SESSIONS.forall(s => settle(s).weakFair(
      (events, partial, childAlive, written, logOffset, resultQueued, state, enqueued, window, daemonUp,
       crashes, interrupts, pendingAtCrash, confirmed))),
    restart.weakFair(
      (events, partial, childAlive, written, logOffset, resultQueued, state, enqueued, window, daemonUp,
       crashes, interrupts, pendingAtCrash, confirmed)),
  }
  temporal C11EventuallyEnqueued: bool = engineFair implies SESSIONS.forall(s => 0.to(MAX_LINES - 1).forall(i =>
    always(lineCount(s) > i implies
      eventually(lineItemCount(s) > i or isFinal(state.get(s)) or not(daemonUp) or not(confirmed)))))

  // ---- witnesses (observations; each must be reached by the unaltered model)
  // C9: the daemon crashed after a tail transaction enqueued items while complete lines past the recorded offset
  // were still waiting (a crash in the middle of a drain, between one transaction's enqueue and the offset the next
  // one would record).
  val wCrashMidDrain: bool = not(daemonUp) and SESSIONS.exists(s => and {
    lineItemCount(s) > 0,
    pendingAtCrash.get(s) > 0,
    not(hasResult(enqueued.get(s))),
  })
  // C9: the child appended a complete line while a tail pass was between its read and its commit.
  val wAppendDuringRead: bool = SESSIONS.exists(s => window.get(s).n > 0 and events.get(s).length() > window.get(s).seen)
  // C9: a line that is not a valid event became an invalid_line item.
  val wInvalidLine: bool = SESSIONS.exists(s => lineItems(enqueued.get(s)).indices().exists(i =>
    lineItems(enqueued.get(s))[i].itype == "invalid_line"))
  // C9: an empty line was consumed without an item while a non-empty line after it has its item.
  val wEmptyLineSkipped: bool = SESSIONS.exists(s => {
    val ls = events.get(s)
    and {
      lineItemCount(s) > 0,
      ls.indices().exists(i => i < logOffset.get(s) and ls[i].kind == "empty"),
      lineItemCount(s) == nonEmpty(ls.slice(0, logOffset.get(s))).length(),
      lineItemCount(s) < logOffset.get(s),
    }
  })
  // C9: a partial last line waits while every complete non-empty line before it has its item.
  val wPartialWaits: bool = SESSIONS.exists(s => and {
    partial.get(s).kind != "none",
    lineItemCount(s) > 0,
    lineItemCount(s) == lineCount(s),
  })
  // C10: the result item was queued after at least two line items.
  val wResultAfterLines: bool = SESSIONS.exists(s => hasResult(enqueued.get(s)) and lineItemCount(s) >= 2)
  // C11: lines that were pending when the daemon crashed have all been enqueued since, with the daemon running.
  val wPendingAtCrashEnqueued: bool = daemonUp and SESSIONS.exists(s => and {
    pendingAtCrash.get(s) > 0,
    lineItemCount(s) == lineCount(s),
    lineItemCount(s) > 0,
    logOffset.get(s) == events.get(s).length(),
    not(isFinal(state.get(s))),
  })
  // C11 (amended): the same, after the daemon restarted and heard hello_ok again: the excuse `not(confirmed)` does
  // not cover every run where lines were pending at a crash.
  val wConfirmedPendingEnqueued: bool = wPendingAtCrashEnqueued and confirmed and crashes > 0
}
