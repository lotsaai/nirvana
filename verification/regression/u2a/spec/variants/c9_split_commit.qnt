// HAZARD VARIANT c9_split_commit: spec/model.qnt with one hazard
// U2a: the worker's path from the session child's `events.jsonl` to the outbox.
// Source revision cd2e984cc73e3bac37ab73fa33afdd16c0b226a7, packages/workspaced/src (tail.ts, outbox.ts,
// supervisor.ts, session-child.ts). S2 design model written from clauses C9-C11 and the settled census; S3 anchors
// every action to source lines. Repaired by R2-U02 (ROLLBACK-S8-S2-seq.md, design v0 [D] Ivan 2026-12-20): no
// integer stands for event identity or order. A valid line carries the event id the agent adapter made with the
// event (session child); enqueue keeps it. The outbox of a session is a list in emit order; the queued result is identified by its type `result` and the row flag `resultQueued`.
//
// Abstractions:
// - The file is kept as its complete lines (in file order) plus at most one partial last line. `logOffset` counts
//   complete lines consumed; the code keeps the byte offset of the first unconsumed line (tail.ts:121,185), which
//   always sits at a line start, so the two determine each other. logOffset is a file position, not an event id.
// - Line content is a kind: `valid` (parses and passes the enqueue boundary), `invalid` (not JSON, not an object,
//   a bad type, the reserved type `result`, an unusable payload, an over-long line: each becomes one `invalid_line`
//   item, tail.ts:165-182 and tail.ts:107-127) or `empty` (a bare newline, switch CHILD_EMPTY_LINES). A valid line
//   carries `pay`, a per-session unique stand-in for its content; an `invalid_line` item carries no line content.
// - Event ids (UUID v7) come from the abstract finite set EVENT_IDS and are compared only with `==`, never ordered.
//   The agent adapter in the session child makes the id with the event and writes it into the line
//   (design v0 section 3). ENVIRONMENT ASSUMPTION (stated here, not an `assume`): the ids the child writes are
//   distinct across every line it writes and differ from every id already in use; the model's child takes a fresh
//   id. Enqueue keeps the line's id, so a crash and a re-read of the same line yield the same id. A line that is
//   not a valid event (invalid or over-long) carries no usable id: the worker makes a fresh id for its
//   `invalid_line` item inside the same enqueue transaction, and settle makes the result item's id (the worker
//   makes that event). An empty line carries no id. Which fresh id is taken does not
//   matter: no action or property looks at an id except through `==`, so every injective renaming of ids maps a
//   behaviour to a behaviour with the same verdicts. The model therefore takes the first fresh id of a fixed
//   listing of EVENT_IDS (EVENT_ID_SUPPLY): one representative per renaming class, not an order on ids. The
//   instances supply at least |SESSIONS| * (MAX_LINES + 1) ids; a run that needs more fails with an index error.
// - `enqueued` is every outbox row ever inserted for the session (outbox.ts insert), in insert (emit) order.
//   Deletions by ack and interrupt belong to U2b and are not applied here.
// - One tail pass iteration is two steps: `tailRead` (store.get and the file read, tail.ts:103-161, kept in daemon
//   memory as `window`) and `tailCommit` (the IMMEDIATE transaction, tail.ts:163-189). Bun runs a pass to completion
//   (W-S002), so between the two only environment actions happen: the child's appends and a daemon crash. A crash
//   loses the window. The over-long-line path (skipScan) is one line in its own transaction: a window of one line.
// - `settle` is supervisor.ts:375-405 after its drainAll: the leader is dead (supervisor.ts:322), every complete
//   line is consumed, and enqueueResult commits the result item, the result-queued flag and state settled in one
//   transaction. The steps between drainAll and enqueueResult (readResult, quiesce, checkpoint) write nothing U2a
//   owns; a crash or an interrupt between them is the same as one before settle (restart re-drives settle;
//   enqueueIn refuses a final row).
// - The result payload (completed, failed, aborted) does not matter to C9-C11 and is not modelled.
module model {
  // ---- constants: fixed by the instance modules
  const SESSIONS: Set[str]
  // Lines (complete or started) the child may write per session: an environment budget, not a code limit.
  const MAX_LINES: int
  // The most complete lines one tail transaction takes (tail.ts:150 linesPerTx, together with the read window).
  const PER_TX: int
  // Daemon crashes (environment budget; the owner's ruling: a crash between any two committed steps).
  const MAX_CRASHES: int
  // Lease losses the transport turns into outbox.interrupt (environment budget).
  const MAX_INTERRUPTS: int
  // Switch: may the child append an empty line ("\n")? The real child writes JSON.stringify(...) + "\n"
  // (session-child.ts:79), never an empty line. C9 now speaks of complete non-empty lines (owner ruling
  // 2026-12-17), so the frozen instances set it true: a superset of the real child.
  const CHILD_EMPTY_LINES: bool
  // Event ids (UUID v7, made where the event is made), compared with == only. The listing fixes which fresh id a new item takes
  // (a renaming representative, see the header); its position carries no meaning.
  const EVENT_ID_SUPPLY: List[str]

  // id: the event id the child wrote ("" for a line with no usable id: invalid or empty).
  type Line = { kind: str, pay: int, id: str }
  type Item = { id: str, itype: str, pay: int }
  // A read not yet committed: logOffset as store.get returned it, the complete lines taken, and the complete lines
  // the file held at the read (fstat size, tail.ts:77).
  type Window = { from: int, n: int, seen: int }

  pure val NO_LINE: Line = { kind: "none", pay: 0, id: "" }
  pure val NO_WINDOW: Window = { from: 0, n: 0, seen: 0 }

  // ---- state
  // events.jsonl: complete lines in file order (session-child.ts:79 appends, W-S006: a reader sees a prefix).
  var events: str -> List[Line]
  // A partial last line: written without its newline yet (NO_LINE when none). Never consumed (tail.ts:157).
  var partial: str -> Line
  // The session child (process group leader) is alive and may append (supervisor.ts:322 leaderStatus).
  var childAlive: str -> bool
  // Lines the child has started: the environment budget counter.
  var written: str -> int
  // sessions.log_offset, in complete lines.
  var logOffset: str -> int
  // The session row records that its result item is queued (replaces terminal_seq != null).
  var resultQueued: str -> bool
  // sessions.state: "running" | "settled" | "closed" | "interrupted" (schema.ts:14 final: closed, interrupted).
  var state: str -> str
  // Every outbox row inserted for the session, in insert (emit) order.
  var enqueued: str -> List[Item]
  // A tail pass between its read and its commit (daemon memory, lost on a crash).
  var window: str -> Window
  // The daemon process runs.
  var daemonUp: bool
  // Environment budget counters.
  var crashes: int
  var interrupts: int
  // Ghost: complete lines not yet consumed when the daemon last crashed (witness bookkeeping only).
  var pendingAtCrash: str -> int
  // The control plane has answered with a hello_ok since the daemon last started (owner ruling C11,
  // 2026-12-18; supervisor.ts:111-113, 411-413, transport.ts:293). False at init and after every restart.
  var confirmed: bool

  // ---- functional layer
  pure def isFinal(st: str): bool = st == "closed" or st == "interrupted"
  // The open check shared by tail.ts:104, the enqueue transaction and supervisor.ts:118.
  pure def isOpen(st: str, rq: bool): bool = not(isFinal(st)) and not(rq)
  pure def lineKinds(emptyLines: bool): Set[str] =
    if (emptyLines) Set("valid", "invalid", "empty") else Set("valid", "invalid")
  // The ids every item of a list holds, and the ids lines carry.
  pure def idsOf(q: List[Item]): Set[str] = q.foldl(Set(), (acc, it) => acc.union(Set(it.id)))
  pure def lineIds(ls: List[Line]): Set[str] = ls.foldl(Set(), (acc, l) => if (l.id == "") acc else acc.union(Set(l.id)))
  // A fresh event id: one no item holds (the first such in the supply, see the header).
  pure def freshId(supply: List[str], used: Set[str]): str = supply.select(i => not(used.contains(i)))[0]
  // One tail transaction's enqueues (tail.ts:170-182): empty lines are skipped; a valid line becomes an event item
  // with the line's own id; any other line becomes an invalid_line item with an id the worker makes.
  pure def enqueueLines(supply: List[str], q: List[Item], used: Set[str], ls: List[Line]): List[Item] =
    ls.foldl((q, used), (acc, l) =>
      if (l.kind == "empty") acc
      else if (l.kind == "valid") (acc._1.append({ id: l.id, itype: "event", pay: l.pay }), acc._2)
      else {
        val id = freshId(supply, acc._2)
        (acc._1.append({ id: id, itype: "invalid_line", pay: 0 }), acc._2.union(Set(id)))
      })._1

  val noWindow: bool = SESSIONS.forall(s => window.get(s).n == 0)
  val available: str -> int = SESSIONS.mapBy(s => events.get(s).length() - logOffset.get(s))
  // Every id in use: on items, on complete lines and on partial lines, of every session.
  val usedIds: Set[str] = SESSIONS.fold(Set(), (acc, s) =>
    acc.union(idsOf(enqueued.get(s))).union(lineIds(events.get(s))).union(lineIds(List(partial.get(s)))))
  // The line the child writes: a valid event carries a fresh id (the environment assumption), others none.
  def newLine(s: str, kind: str): Line =
    { kind: kind, pay: written.get(s) + 1, id: if (kind == "valid") freshId(EVENT_ID_SUPPLY, usedIds) else "" }

  // ---- init: the session row exists (running), its child has started, the file is empty
  action init = all {
    events' = SESSIONS.mapBy(_ => List()),
    partial' = SESSIONS.mapBy(_ => NO_LINE),
    childAlive' = SESSIONS.mapBy(_ => true),
    written' = SESSIONS.mapBy(_ => 0),
    logOffset' = SESSIONS.mapBy(_ => 0),
    resultQueued' = SESSIONS.mapBy(_ => false),
    state' = SESSIONS.mapBy(_ => "running"),
    enqueued' = SESSIONS.mapBy(_ => List()),
    window' = SESSIONS.mapBy(_ => NO_WINDOW),
    daemonUp' = true,
    crashes' = 0,
    interrupts' = 0,
    pendingAtCrash' = SESSIONS.mapBy(_ => 0),
    confirmed' = false,
  }

  // ---- environment: the session child (no fairness, finite budget)
  // One writeSync of a whole line (session-child.ts:79).
  action appendLine(s: str, kind: str): bool = all {
    childAlive.get(s),
    partial.get(s).kind == "none",
    written.get(s) < MAX_LINES,
    events' = events.setBy(s, ls => ls.append(newLine(s, kind))),
    written' = written.setBy(s, w => w + 1),
    partial' = partial, childAlive' = childAlive, logOffset' = logOffset,
    resultQueued' = resultQueued, state' = state, enqueued' = enqueued, window' = window, daemonUp' = daemonUp,
    crashes' = crashes, interrupts' = interrupts, pendingAtCrash' = pendingAtCrash, confirmed' = confirmed,
  }

  // The first part of a line, without its newline (a write split by the kernel, or a child killed mid-write).
  action startPartial(s: str, kind: str): bool = all {
    childAlive.get(s),
    partial.get(s).kind == "none",
    written.get(s) < MAX_LINES,
    partial' = partial.set(s, newLine(s, kind)),
    written' = written.setBy(s, w => w + 1),
    events' = events, childAlive' = childAlive, logOffset' = logOffset,
    resultQueued' = resultQueued, state' = state, enqueued' = enqueued, window' = window, daemonUp' = daemonUp,
    crashes' = crashes, interrupts' = interrupts, pendingAtCrash' = pendingAtCrash, confirmed' = confirmed,
  }

  // The rest of the partial line with its newline: it becomes a complete line.
  action finishPartial(s: str): bool = all {
    childAlive.get(s),
    partial.get(s).kind != "none",
    events' = events.setBy(s, ls => ls.append(partial.get(s))),
    partial' = partial.set(s, NO_LINE),
    written' = written, childAlive' = childAlive, logOffset' = logOffset,
    resultQueued' = resultQueued, state' = state, enqueued' = enqueued, window' = window, daemonUp' = daemonUp,
    crashes' = crashes, interrupts' = interrupts, pendingAtCrash' = pendingAtCrash, confirmed' = confirmed,
  }

  // The leader exits (normally after result.json, or killed); a partial last line stays partial for ever.
  action childExit(s: str): bool = all {
    childAlive.get(s),
    childAlive' = childAlive.set(s, false),
    events' = events, partial' = partial, written' = written, logOffset' = logOffset,
    resultQueued' = resultQueued, state' = state, enqueued' = enqueued, window' = window, daemonUp' = daemonUp,
    crashes' = crashes, interrupts' = interrupts, pendingAtCrash' = pendingAtCrash, confirmed' = confirmed,
  }

  // ---- environment: daemon crash (no fairness, finite budget). Committed transactions and file bytes survive;
  // daemon memory (the window, skipScan, timers) is lost.
  action crash: bool = all {
    daemonUp,
    crashes < MAX_CRASHES,
    daemonUp' = false,
    window' = SESSIONS.mapBy(_ => NO_WINDOW),
    crashes' = crashes + 1,
    pendingAtCrash' = available, confirmed' = confirmed,
    events' = events, partial' = partial, childAlive' = childAlive, written' = written, logOffset' = logOffset,
    resultQueued' = resultQueued, state' = state, enqueued' = enqueued, interrupts' = interrupts,
  }

  // ---- environment-triggered daemon transaction: the transport lost the lease (transport.ts:181) and calls
  // outbox.interrupt: a non-final row becomes interrupted. Runs on the event loop, so never inside a tail pass.
  action interrupt(s: str): bool = all {
    daemonUp,
    noWindow,
    interrupts < MAX_INTERRUPTS,
    not(isFinal(state.get(s))),
    state' = state.set(s, "interrupted"),
    interrupts' = interrupts + 1,
    events' = events, partial' = partial, childAlive' = childAlive, written' = written, logOffset' = logOffset,
    resultQueued' = resultQueued, enqueued' = enqueued, window' = window, daemonUp' = daemonUp,
    crashes' = crashes, pendingAtCrash' = pendingAtCrash, confirmed' = confirmed,
  }

  // ---- environment: the control plane answers hello with hello_ok (no fairness; owner ruling C11). The
  // first one of a daemon life resolves `confirmed`; later ones change nothing U2a owns.
  action env_helloOk: bool = all {
    daemonUp,
    not(confirmed),
    confirmed' = true,
    events' = events, partial' = partial, childAlive' = childAlive, written' = written, logOffset' = logOffset,
    resultQueued' = resultQueued, state' = state, enqueued' = enqueued, window' = window,
    daemonUp' = daemonUp, crashes' = crashes, interrupts' = interrupts, pendingAtCrash' = pendingAtCrash,
  }

  // ---- engine: the daemon's own steps
  // A pass reads the row (tail.ts:103-104) and n complete lines from logOffset (tail.ts:139-155).
  action tailRead(s: str, n: int): bool = all {
    daemonUp,
    noWindow,
    isOpen(state.get(s), resultQueued.get(s)),
    n >= 1,
    n <= PER_TX,
    n <= available.get(s),
    window' = window.set(s, { from: logOffset.get(s), n: n, seen: events.get(s).length() }),
    events' = events, partial' = partial, childAlive' = childAlive, written' = written, logOffset' = logOffset,
    resultQueued' = resultQueued, state' = state, enqueued' = enqueued, daemonUp' = daemonUp,
    crashes' = crashes, interrupts' = interrupts, pendingAtCrash' = pendingAtCrash, confirmed' = confirmed,
  }

  // The pass's IMMEDIATE transaction (tail.ts:163-189): every line of the window through enqueueIn (which re-checks
  // the row) and log_offset = the offset read + the bytes consumed, together.
  action tailCommit(s: str): bool = all {
    daemonUp,
    window.get(s).n > 0,
    window.get(s).seen >= 0,
    isOpen(state.get(s), resultQueued.get(s)),
    val w = window.get(s)
    all {
      enqueued' = enqueued.set(s, enqueueLines(EVENT_ID_SUPPLY, enqueued.get(s), usedIds,
                                               events.get(s).slice(w.from, w.from + w.n))),
      logOffset' = logOffset,
      window' = window.set(s, { from: w.from, n: w.n, seen: -1 }),
    },
    events' = events, partial' = partial, childAlive' = childAlive, written' = written, resultQueued' = resultQueued,
    state' = state, daemonUp' = daemonUp, crashes' = crashes, interrupts' = interrupts,
    pendingAtCrash' = pendingAtCrash, confirmed' = confirmed,
  }

  // settleOnce after drainAll (supervisor.ts:375-405): the leader is dead, every complete line is consumed, and
  // enqueueResult inserts the result item (a fresh id, type result), the result-queued flag and state settled in
  // one transaction.
  action settle(s: str): bool = all {
    daemonUp,
    noWindow,
    isOpen(state.get(s), resultQueued.get(s)),
    not(childAlive.get(s)),
    available.get(s) == 0,
    all {
      enqueued' = enqueued.setBy(s, q => q.append({ id: freshId(EVENT_ID_SUPPLY, usedIds), itype: "result", pay: 0 })),
      resultQueued' = resultQueued.set(s, true),
      state' = state.set(s, "settled"),
    },
    events' = events, partial' = partial, childAlive' = childAlive, written' = written, logOffset' = logOffset,
    window' = window, daemonUp' = daemonUp, crashes' = crashes, interrupts' = interrupts,
    pendingAtCrash' = pendingAtCrash, confirmed' = confirmed,
  }

  // HAZARD: the offset is recorded in its own commit, after the enqueue commit.
  action recordOffset(s: str): bool = all {
    daemonUp,
    window.get(s).n > 0,
    window.get(s).seen == -1,
    logOffset' = logOffset.set(s, window.get(s).from + window.get(s).n),
    window' = window.set(s, NO_WINDOW),
    events' = events, partial' = partial, childAlive' = childAlive, written' = written,
    resultQueued' = resultQueued, state' = state, enqueued' = enqueued, daemonUp' = daemonUp,
    crashes' = crashes, interrupts' = interrupts, pendingAtCrash' = pendingAtCrash, confirmed' = confirmed,
  }

  // Daemon start after a crash (daemon.ts, supervisor.ts:425 recover): persisted rows and the file are what
  // survived; recovered running rows are watched again from their logOffset.
  action restart: bool = all {
    not(daemonUp),
    daemonUp' = true,
    confirmed' = false,
    events' = events, partial' = partial, childAlive' = childAlive, written' = written, logOffset' = logOffset,
    resultQueued' = resultQueued, state' = state, enqueued' = enqueued, window' = window,
    crashes' = crashes, interrupts' = interrupts, pendingAtCrash' = pendingAtCrash,
  }

  // The idle action: a watch timer pass or event-loop turn that changes nothing (tail.ts:215-229 with no complete
  // line past logOffset), or time passing with every party waiting.
  action idle: bool = all {
    events' = events, partial' = partial, childAlive' = childAlive, written' = written, logOffset' = logOffset,
    resultQueued' = resultQueued, state' = state, enqueued' = enqueued, window' = window,
    daemonUp' = daemonUp, crashes' = crashes, interrupts' = interrupts, pendingAtCrash' = pendingAtCrash, confirmed' = confirmed,
  }

  action step = {
    nondet s = SESSIONS.oneOf()
    nondet kind = lineKinds(CHILD_EMPTY_LINES).oneOf()
    nondet n = 1.to(PER_TX).oneOf()
    any {
      appendLine(s, kind),
      startPartial(s, kind),
      finishPartial(s),
      childExit(s),
      crash,
      env_helloOk,
      interrupt(s),
      tailRead(s, n),
      tailCommit(s),
      settle(s),
      recordOffset(s),
      restart,
      idle,
    }
  }
}
