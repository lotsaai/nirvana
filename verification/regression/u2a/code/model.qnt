// R4-U02 (seq-free code, design v0 [D] Ivan 2026-12-20; ROLLBACK-S8-S2-seq.md): the code no longer has seq,
// last_seq or terminal_seq. Event identity is the id a line carries (a fresh one the worker makes for an
// invalid_line or the result), compared with == only, as in the frozen design model of verification/core/spec/u2a;
// a queued result is the row flag result_queued; acks name ids. Only those parts changed; every other action, guard
// and switch is S4-U08's (changes in ../../CHANGES.md of unit R4-U02). Source: packages at 0cfc31f + working copy.
//
// U2a, S4-U08 fixed baseline: S4-U06's revision of the S3 code-anchored model (unit S3-U02) with S6-U02's repair R1
// (spec/r1conf of S6-U02), i.e. what the code at cd2e984 with patch R1-gate-poll-child-pid.diff does (S4-U06's
// header, unchanged, follows). Bound to the patched source in ../anchors.tsv; changes in ../NOTES.md.
//
// S4-U06 revision of the S3 code-anchored model (unit S3-U02): what the code at
// cd2e984cc73e3bac37ab73fa33afdd16c0b226a7 does on the worker's path from the session child's `events.jsonl` to the
// outbox. Every write and guard is bound to its source lines in ../anchors.tsv; abstractions and merged steps are
// argued in ../S3-U02/NOTES.md, and what this revision changed in ../NOTES.md: `engine_settle` drains the complete
// lines itself (supervisor.ts:378) instead of waiting for `available == 0`; the child's line shapes are an
// environment choice (`shape`, no state); `engine_tailWait` is a watch pass that finds no complete line.
//
// The observable state (names, types and meaning of verification/core/spec/u2a/OBSERVABLE.tsv) is kept exactly, so
// that an unchanged copy of the frozen props.qnt imports this module. Four variables of code state that the S2 model
// abstracts are added (`recorded`, `published`, `gated`, `confirmed`): the row's `spawning` -> `running` step, the
// child's published identity and the recovery gate of supervisor.ts:173-174.
//
// The frozen properties name the engine actions `tailRead`, `tailCommit`, `settle` and `restart` in their fairness
// condition; they are aliases of the `engine_*` actions below.
module model {
  // R1 (S6-U02 gatePoll, without its witness ghost `polled`): differs from S4-U06 model.qnt only in env_childPublish.
  // ---- constants: fixed by the instance modules (the frozen instances give all six)
  const SESSIONS: Set[str]
  // Lines (complete or started) the child may write per session: an environment budget, not a code limit.
  const MAX_LINES: int
  // The most complete lines one tail transaction takes (tail.ts:58 linesPerTx, default 500; tail.ts:150).
  const PER_TX: int
  // Daemon crashes (environment budget).
  const MAX_CRASHES: int
  // outbox.interrupt calls (lease lost, cancel, hello_ok without the lease): environment budget.
  const MAX_INTERRUPTS: int
  // May the child append an empty line? The real child never does (session-child.ts:79); true is the superset.
  const CHILD_EMPTY_LINES: bool
  // Event ids (UUID v7), compared with == only. As in the frozen design model: the listing fixes which fresh id a
  // new item or line takes (one representative per renaming class); its position carries no meaning. ENVIRONMENT
  // ASSUMPTION (stated, not an `assume`): the child writes a fresh id on every valid line (session-child.ts:79 writes
  // the id the adapter made with the event). A line without a usable id becomes invalid_line with an id the worker
  // makes (outbox.ts:134 newId); the result item's id is made the same way.
  const EVENT_ID_SUPPLY: List[str]

  // id: the event id written into the line ("" for a line with no usable id: invalid or empty).
  type Line = { kind: str, pay: int, id: str }
  type Item = { id: str, itype: str, pay: int }
  // A pass between its read and its commit: logOffset as store.get returned it (tail.ts:103), the complete lines cut
  // from the window (tail.ts:150-155) and the complete lines the file held at the read (fstat, tail.ts:77).
  type Window = { from: int, n: int, seen: int }

  pure val NO_LINE: Line = { kind: "none", pay: 0, id: "" }
  pure val NO_WINDOW: Window = { from: 0, n: 0, seen: 0 }

  // ---- observable state (OBSERVABLE.tsv)
  // events.jsonl, complete lines in file order (session-child.ts:79 appends on an O_APPEND descriptor).
  var events: str -> List[Line]
  // Bytes of a line after the last newline (a write a reader sees in progress, or cut by the child's death).
  var partial: str -> Line
  // The session child (process group leader) is alive (identity.ts:69-74 leaderStatus "alive").
  var childAlive: str -> bool
  // Lines the child has started: environment budget counter, no code state.
  var written: str -> int
  // sessions.log_offset in complete lines (the code keeps the byte offset of the first unconsumed line).
  var logOffset: str -> int
  // sessions.result_queued (outbox.ts:140; replaces terminal_seq != null).
  var resultQueued: str -> bool
  // sessions.state: "running" (also the code's claimed/preparing/spawning), "settled", "closed", "interrupted".
  var state: str -> str
  // Every outbox row inserted for the session, in insert (emit) order (outbox.ts:138); deletions (U2b) not applied.
  var enqueued: str -> List[Item]
  // Daemon memory of a tail pass between its read and its commit.
  var window: str -> Window
  // The workspaced daemon process runs.
  var daemonUp: bool
  // Environment budget counters.
  var crashes: int
  var interrupts: int
  // Ghost: complete lines past logOffset when the daemon last crashed (witnesses only).
  var pendingAtCrash: str -> int

  // ---- code state the observable state abstracts
  // The row's state column is 'running': the daemon recorded the child's identity (supervisor.ts:305). False while
  // the row is 'spawning' (observable state "running").
  var recorded: str -> bool
  // child.pid exists: the child won publishIdentity (session-child.ts:31) and only then opens and appends to the log
  // (session-child.ts:69,74,79).
  var published: str -> bool
  // Daemon memory: the session's drive loop awaits `confirmed` (supervisor.ts:173-174).
  var gated: str -> bool
  // Daemon memory: the `confirmed` promise is resolved, leasesConfirmed() ran in this daemon life
  // (supervisor.ts:111-113,411-413, transport.ts:293).
  var confirmed: bool
  // Ghost: hello_ok released this row's drive loop from the gate (witness bookkeeping only).
  var released: str -> bool

  // ---- functional layer
  // FINAL_STATES (schema.ts:14).
  pure def isFinal(st: str): bool = st == "closed" or st == "interrupted"
  // The open test: not final and no result queued (supervisor.ts:118, tail.ts:106, outbox.ts:107-108).
  pure def isOpen(st: str, rq: bool): bool = not(isFinal(st)) and not(rq)
  pure def lineKinds(emptyLines: bool): Set[str] =
    if (emptyLines) Set("valid", "invalid", "empty") else Set("valid", "invalid")
  // The byte shapes of a line of each kind (S4-U06): an environment choice the state abstracts (A1). valid: an event
  // without `ts`, with a parseable `ts` (tail.ts:47), or ending in CRLF (tail.ts:35); invalid: not JSON (tail.ts:41),
  // a JSON value that is not an object (tail.ts:43), no id or an id that is not a UUID v7 (tail.ts:44), type of
  // length 0 or 65 (tail.ts:45-46), the reserved type `result` (outbox.ts:112 bad_event, tail.ts:181-183), a bare CR
  // (tail.ts:35 then 41), or an over-long line, longer than maxLineBytes (tail.ts:158-162, 108-139); empty: a bare
  // newline (tail.ts:172).
  pure def shapesOf(kind: str): Set[str] =
    if (kind == "valid") Set("plain", "ts", "crlf")
    else if (kind == "invalid")
      Set("nonJson", "nonObject", "noId", "badId", "type0", "type65", "typeResult", "bareCr", "overlong")
    else Set("bare")
  // The ids every item of a list holds, and the ids lines carry.
  pure def idsOf(q: List[Item]): Set[str] = q.foldl(Set(), (acc, it) => acc.union(Set(it.id)))
  pure def lineIds(ls: List[Line]): Set[str] = ls.foldl(Set(), (acc, l) => if (l.id == "") acc else acc.union(Set(l.id)))
  // A fresh event id: one not in use (the first such in the supply).
  pure def freshId(supply: List[str], used: Set[str]): str = supply.select(i => not(used.contains(i)))[0]
  // One tail transaction's enqueues: an empty line is skipped (tail.ts:172); a valid line becomes its event with the
  // line's own id (tail.ts:179, outbox.ts:134); any other line an invalid_line with a fresh id (tail.ts:168,
  // outbox.ts:134 newId).
  pure def enqueueLines(supply: List[str], q: List[Item], used: Set[str], ls: List[Line]): List[Item] =
    ls.foldl((q, used), (acc, l) =>
      if (l.kind == "empty") acc
      else if (l.kind == "valid") (acc._1.append({ id: l.id, itype: "event", pay: l.pay }), acc._2)
      else {
        val id = freshId(supply, acc._2)
        (acc._1.append({ id: id, itype: "invalid_line", pay: 0 }), acc._2.union(Set(id)))
      })._1

  // Bun runs one callback at a time (W-S002): no pass of any session is between its read and its commit.
  val noWindow: bool = SESSIONS.forall(s => window.get(s).n == 0)
  // Complete lines past logOffset.
  val available: str -> int = SESSIONS.mapBy(s => events.get(s).length() - logOffset.get(s))
  // Every id in use: on items, on complete lines and on partial lines, of every session.
  val usedIds: Set[str] = SESSIONS.fold(Set(), (acc, s) =>
    acc.union(idsOf(enqueued.get(s))).union(lineIds(events.get(s))).union(lineIds(List(partial.get(s)))))
  // The line the child writes: a valid event carries a fresh id (the environment assumption), others none.
  def newLine(s: str, kind: str): Line =
    { kind: kind, pay: written.get(s) + 1, id: if (kind == "valid") freshId(EVENT_ID_SUPPLY, usedIds) else "" }

  // ---- named guards (anchor map operators)
  // G_open: open(id) (supervisor.ts:116-118); the same test as tail.ts:106 and outbox.ts:107-108.
  def G_open(s: str): bool = isOpen(state.get(s), resultQueued.get(s))
  // G_tailRuns: a pass runs for the session only while its row is 'running': the watch (supervisor.ts:190-191,316)
  // and settle's drainAll (supervisor.ts:378). A 'spawning' row is drained only on the spawn path of settle, before
  // any child published (no line exists then).
  def G_tailRuns(s: str): bool = recorded.get(s)
  // G_spawnLoop: the daemon's spawn loop polls child.pid (supervisor.ts:290-298): the daemon runs and the drive loop
  // is not held at the gate; store.update refuses a final row (store.ts:99).
  def G_spawnLoop(s: str): bool = daemonUp and not(gated.get(s)) and not(isFinal(state.get(s)))
  // G_leaderGone: the watch loop leaves when the leader is not alive (supervisor.ts:322).
  def G_leaderGone(s: str): bool = not(childAlive.get(s))
  // G_settlePath: settle is reached from the watch of a 'running' row (supervisor.ts:322,329-330) or from spawn when
  // the child exited without publishing (supervisor.ts:293-301); the gate holds the drive loop (supervisor.ts:173-174).
  def G_settlePath(s: str): bool = recorded.get(s) or (not(published.get(s)) and not(gated.get(s)))
  // (G_drained of S3-U02 is gone: settle drains the complete lines itself, supervisor.ts:378, S5-U02 ticket M21.)
  // G_tailIdle: a pass whose window holds no complete line: nothing past logOffset (tail.ts:140) or a partial line
  // only (tail.ts:157; over-long: the scan hint only, tail.ts:113,158).
  def G_tailIdle(s: str): bool = available.get(s) == 0
  // G_gateHolds: recover's drive loop of a non-final, not 'running' row without child.pid waits for `confirmed`
  // (supervisor.ts:173: unconfirmed is set for every recovered row, supervisor.ts:439).
  def G_gateHolds(s: str): bool = G_open(s) and not(recorded.get(s)) and not(published.get(s))

  // ---- init: the row is 'spawning' and Bun.spawn has started the child (supervisor.ts:272-279); the daemon claimed
  // the session in this life (confirmed, nothing gated); the file is empty.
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
    recorded' = SESSIONS.mapBy(_ => false),
    published' = SESSIONS.mapBy(_ => false),
    gated' = SESSIONS.mapBy(_ => false),
    confirmed' = true,
    released' = SESSIONS.mapBy(_ => false),
  }

  // ---- environment: the session child (no fairness; MAX_LINES budget)
  // publishIdentity wins (session-child.ts:31). The daemon's spawn loop sees child.pid within 2 ms and records the
  // identity with state 'running' (supervisor.ts:291,305) when G_spawnLoop holds; that response is carried here (a
  // crash between the two is the same as a crash before the record: recover records it, supervisor.ts:173,261,305).
  action env_childPublish(s: str): bool = all {
    childAlive.get(s),
    not(published.get(s)),
    published' = published.set(s, true),
    // S6-U02 R1: a drive loop held at the gate re-reads child.pid every poll and records a published child.
    recorded' = recorded.set(s, recorded.get(s) or G_spawnLoop(s) or (daemonUp and gated.get(s) and G_open(s))),
    events' = events, partial' = partial, childAlive' = childAlive, written' = written, logOffset' = logOffset,
    resultQueued' = resultQueued, state' = state, enqueued' = enqueued, window' = window,
    daemonUp' = daemonUp, crashes' = crashes, interrupts' = interrupts, pendingAtCrash' = pendingAtCrash,
    gated' = gated.set(s, gated.get(s) and not(daemonUp and G_open(s))), confirmed' = confirmed, released' = released,
  }

  // One writeSync of a whole line (session-child.ts:79), after the log was opened (session-child.ts:74). `shape` picks
  // the line's bytes (shapesOf); the state keeps the kind and the id a valid line carries (newLine).
  action env_appendLine(s: str, kind: str, shape: str): bool = all {
    shapesOf(kind).contains(shape),
    childAlive.get(s),
    published.get(s),
    partial.get(s).kind == "none",
    written.get(s) < MAX_LINES,
    events' = events.setBy(s, ls => ls.append(newLine(s, kind))),
    written' = written.setBy(s, w => w + 1),
    partial' = partial, childAlive' = childAlive, logOffset' = logOffset,
    resultQueued' = resultQueued, state' = state, enqueued' = enqueued, window' = window, daemonUp' = daemonUp,
    crashes' = crashes, interrupts' = interrupts, pendingAtCrash' = pendingAtCrash,
    recorded' = recorded, published' = published, gated' = gated, confirmed' = confirmed, released' = released,
  }

  // A reader sees the first part of a line whose write is in progress (W-S006), or the child dies mid-write.
  action env_startPartial(s: str, kind: str, shape: str): bool = all {
    shapesOf(kind).contains(shape),
    childAlive.get(s),
    published.get(s),
    partial.get(s).kind == "none",
    written.get(s) < MAX_LINES,
    partial' = partial.set(s, newLine(s, kind)),
    written' = written.setBy(s, w => w + 1),
    events' = events, childAlive' = childAlive, logOffset' = logOffset,
    resultQueued' = resultQueued, state' = state, enqueued' = enqueued, window' = window, daemonUp' = daemonUp,
    crashes' = crashes, interrupts' = interrupts, pendingAtCrash' = pendingAtCrash,
    recorded' = recorded, published' = published, gated' = gated, confirmed' = confirmed, released' = released,
  }

  // The rest of that line with its newline.
  action env_finishPartial(s: str): bool = all {
    childAlive.get(s),
    partial.get(s).kind != "none",
    events' = events.setBy(s, ls => ls.append(partial.get(s))),
    partial' = partial.set(s, NO_LINE),
    written' = written, childAlive' = childAlive, logOffset' = logOffset,
    resultQueued' = resultQueued, state' = state, enqueued' = enqueued, window' = window, daemonUp' = daemonUp,
    crashes' = crashes, interrupts' = interrupts, pendingAtCrash' = pendingAtCrash,
    recorded' = recorded, published' = published, gated' = gated, confirmed' = confirmed, released' = released,
  }

  // The leader exits (session-child.ts:99 after result.json, or killed: quiesce.ts:81 on release or settle); a
  // partial last line stays partial for ever.
  action env_childExit(s: str): bool = all {
    childAlive.get(s),
    childAlive' = childAlive.set(s, false),
    events' = events, partial' = partial, written' = written, logOffset' = logOffset,
    resultQueued' = resultQueued, state' = state, enqueued' = enqueued, window' = window, daemonUp' = daemonUp,
    crashes' = crashes, interrupts' = interrupts, pendingAtCrash' = pendingAtCrash,
    recorded' = recorded, published' = published, gated' = gated, confirmed' = confirmed, released' = released,
  }

  // ---- environment: daemon crash (no fairness, MAX_CRASHES budget). Committed transactions and file bytes survive;
  // daemon memory (a pass's window, skipScan, the gate and `confirmed`) is lost. The child is detached and survives
  // (W-S012).
  action env_crash: bool = all {
    daemonUp,
    crashes < MAX_CRASHES,
    daemonUp' = false,
    window' = SESSIONS.mapBy(_ => NO_WINDOW),
    gated' = SESSIONS.mapBy(_ => false),
    confirmed' = false,
    released' = released,
    crashes' = crashes + 1,
    pendingAtCrash' = available,
    events' = events, partial' = partial, childAlive' = childAlive, written' = written, logOffset' = logOffset,
    resultQueued' = resultQueued, state' = state, enqueued' = enqueued, interrupts' = interrupts,
    recorded' = recorded, published' = published,
  }

  // ---- environment-triggered daemon transaction: a lease lost (transport.ts:164-177: renew reply, session_open,
  // nack, cancel) or a hello_ok without the lease (transport.ts:290) calls outbox.interrupt (outbox.ts:187-198): a
  // non-final row, settled included, becomes interrupted. A WebSocket callback: never inside a pass.
  action env_interrupt(s: str): bool = all {
    daemonUp,
    noWindow,
    interrupts < MAX_INTERRUPTS,
    not(isFinal(state.get(s))),
    state' = state.set(s, "interrupted"),
    interrupts' = interrupts + 1,
    events' = events, partial' = partial, childAlive' = childAlive, written' = written, logOffset' = logOffset,
    resultQueued' = resultQueued, enqueued' = enqueued, window' = window, daemonUp' = daemonUp,
    crashes' = crashes, pendingAtCrash' = pendingAtCrash,
    recorded' = recorded, published' = published, gated' = gated, confirmed' = confirmed, released' = released,
  }

  // ---- environment: the first processed hello_ok of this daemon life calls onReady -> leasesConfirmed
  // (transport.ts:293, supervisor.ts:411-413); later ones find `confirmed` resolved. Each drive loop held at the gate
  // continues in the same microtask chain (supervisor.ts:174-188) into spawn: with child.pid it records state
  // 'running' (supervisor.ts:261,305); without it it starts a child again (supervisor.ts:272-279; the model's child
  // stands for the one that wins publishIdentity, W-S004). A final row's drive loop returns (supervisor.ts:171-172).
  action env_helloOk: bool = all {
    daemonUp,
    noWindow,
    not(confirmed),
    confirmed' = true,
    released' = SESSIONS.mapBy(s => released.get(s) or gated.get(s)),
    gated' = SESSIONS.mapBy(_ => false),
    recorded' = SESSIONS.mapBy(s => recorded.get(s) or (gated.get(s) and G_open(s) and published.get(s))),
    childAlive' = SESSIONS.mapBy(s => childAlive.get(s) or (gated.get(s) and G_open(s) and not(published.get(s)))),
    events' = events, partial' = partial, written' = written, logOffset' = logOffset,
    resultQueued' = resultQueued, state' = state, enqueued' = enqueued, window' = window, daemonUp' = daemonUp,
    crashes' = crashes, interrupts' = interrupts, pendingAtCrash' = pendingAtCrash, published' = published,
  }

  // ---- environment: the control plane acks the result by its id (an ack frame, transport.ts:425, or
  // hello_ok.stored, transport.ts:286): outbox.ack closes a non-final row when the acked ids include its result row
  // (outbox.ts:176-186).
  action env_ackResult(s: str): bool = all {
    daemonUp,
    noWindow,
    resultQueued.get(s),
    not(isFinal(state.get(s))),
    state' = state.set(s, "closed"),
    events' = events, partial' = partial, childAlive' = childAlive, written' = written, logOffset' = logOffset,
    resultQueued' = resultQueued, enqueued' = enqueued, window' = window, daemonUp' = daemonUp,
    crashes' = crashes, interrupts' = interrupts, pendingAtCrash' = pendingAtCrash,
    recorded' = recorded, published' = published, gated' = gated, confirmed' = confirmed, released' = released,
  }

  // ---- engine: the daemon's own steps
  // A pass iteration reads the row (tail.ts:103-104) and cuts n complete lines from logOffset (tail.ts:139-155). An
  // over-long line (tail.ts:156-160, 106-137) is its own pass iteration in the code (detect, scan, commit); the model
  // folds it into the window's n lines, which ends in the same state (../NOTES.md B3).
  action engine_tailRead(s: str, n: int): bool = all {
    daemonUp,
    noWindow,
    G_tailRuns(s),
    G_open(s),
    n >= 1,
    n <= PER_TX,
    n <= available.get(s),
    window' = window.set(s, { from: logOffset.get(s), n: n, seen: events.get(s).length() }),
    events' = events, partial' = partial, childAlive' = childAlive, written' = written, logOffset' = logOffset,
    resultQueued' = resultQueued, state' = state, enqueued' = enqueued, daemonUp' = daemonUp,
    crashes' = crashes, interrupts' = interrupts, pendingAtCrash' = pendingAtCrash,
    recorded' = recorded, published' = published, gated' = gated, confirmed' = confirmed, released' = released,
  }

  // The pass's IMMEDIATE transaction (tail.ts:165-191): each non-empty line through enqueueIn, which re-reads the row
  // and refuses a closed one (outbox.ts:105-108), and log_offset = the offset read + the bytes cut, together.
  action engine_tailCommit(s: str): bool = all {
    daemonUp,
    window.get(s).n > 0,
    G_open(s),
    val w = window.get(s)
    all {
      enqueued' = enqueued.set(s, enqueueLines(EVENT_ID_SUPPLY, enqueued.get(s), usedIds,
                                               events.get(s).slice(w.from, w.from + w.n))),
      logOffset' = logOffset.set(s, w.from + w.n),
      window' = window.set(s, NO_WINDOW),
    },
    events' = events, partial' = partial, childAlive' = childAlive, written' = written, resultQueued' = resultQueued,
    state' = state, daemonUp' = daemonUp, crashes' = crashes, interrupts' = interrupts,
    pendingAtCrash' = pendingAtCrash, recorded' = recorded, published' = published, gated' = gated,
    confirmed' = confirmed, released' = released,
  }

  // settleOnce (supervisor.ts:375-407): drainAll (supervisor.ts:381) enqueues every complete line past logOffset
  // (tail.ts:202-210, each through enqueueIn as in engine_tailCommit) and moves logOffset past them; a partial last
  // line stays (tail.ts:159); then enqueueResult (outbox.ts:158-166) inserts the result item with a fresh id,
  // result_queued and state settled in one transaction. enqueueIn refuses a row that went final or has its result
  // meanwhile (outbox.ts:107-108, settle returns at supervisor.ts:369). The steps between drainAll and the transaction
  // (readResult, endGroup, checkpoint) write nothing U2a owns; the drain's transactions and the result are merged
  // into one step (the leader is dead, so no line is appended meanwhile; a crash inside replays from recover).
  action engine_settle(s: str): bool = all {
    daemonUp,
    noWindow,
    G_open(s),
    G_leaderGone(s),
    G_settlePath(s),
    val total = events.get(s).length()
    val q = enqueueLines(EVENT_ID_SUPPLY, enqueued.get(s), usedIds, events.get(s).slice(logOffset.get(s), total))
    all {
      enqueued' = enqueued.set(s, q.append({ id: freshId(EVENT_ID_SUPPLY, usedIds.union(idsOf(q))), itype: "result", pay: 0 })),
      resultQueued' = resultQueued.set(s, true),
      state' = state.set(s, "settled"),
      logOffset' = logOffset.set(s, total),
    },
    events' = events, partial' = partial, childAlive' = childAlive, written' = written,
    window' = window, daemonUp' = daemonUp, crashes' = crashes, interrupts' = interrupts,
    pendingAtCrash' = pendingAtCrash, recorded' = recorded, published' = published, gated' = gated,
    confirmed' = confirmed, released' = released,
  }

  // A watch pass (tail.ts:215-229, every 50 ms while the row is watched) whose window holds no complete line: it
  // returns at tail.ts:140 or 157 and writes nothing (an over-long partial line sets only the scan hint).
  action engine_tailWait(s: str): bool = all {
    daemonUp,
    noWindow,
    G_tailRuns(s),
    G_open(s),
    G_tailIdle(s),
    events' = events, partial' = partial, childAlive' = childAlive, written' = written, logOffset' = logOffset,
    resultQueued' = resultQueued, state' = state, enqueued' = enqueued, window' = window,
    daemonUp' = daemonUp, crashes' = crashes, interrupts' = interrupts, pendingAtCrash' = pendingAtCrash,
    recorded' = recorded, published' = published, gated' = gated, confirmed' = confirmed, released' = released,
  }

  // Daemon start (main.ts:45 lock, daemon.ts:81-84): recover() (supervisor.ts:425-442) adds every non-final row to
  // `unconfirmed` and drives it. A 'running' row is watched again from its log_offset; a 'spawning' row with
  // child.pid records it at once (supervisor.ts:173,261,305); a 'spawning' row without child.pid waits at the gate.
  action engine_restart: bool = all {
    not(daemonUp),
    daemonUp' = true,
    gated' = SESSIONS.mapBy(s => G_gateHolds(s)),
    recorded' = SESSIONS.mapBy(s => recorded.get(s) or (G_open(s) and published.get(s))),
    confirmed' = false,
    released' = released,
    events' = events, partial' = partial, childAlive' = childAlive, written' = written, logOffset' = logOffset,
    resultQueued' = resultQueued, state' = state, enqueued' = enqueued, window' = window,
    crashes' = crashes, interrupts' = interrupts, pendingAtCrash' = pendingAtCrash, published' = published,
  }

  // The idle action: a watch pass that finds no complete line (tail.ts:140,157), a poll of a live leader
  // (supervisor.ts:322-323), or time passing with every party waiting. A stuck state shows as idle steps only.
  action idle: bool = all {
    events' = events, partial' = partial, childAlive' = childAlive, written' = written, logOffset' = logOffset,
    resultQueued' = resultQueued, state' = state, enqueued' = enqueued, window' = window,
    daemonUp' = daemonUp, crashes' = crashes, interrupts' = interrupts, pendingAtCrash' = pendingAtCrash,
    recorded' = recorded, published' = published, gated' = gated, confirmed' = confirmed, released' = released,
  }

  // ---- the names the frozen properties use in their fairness condition (props.qnt engineFair)
  action tailRead(s: str, n: int): bool = engine_tailRead(s, n)
  action tailCommit(s: str): bool = engine_tailCommit(s)
  action settle(s: str): bool = engine_settle(s)
  action restart: bool = engine_restart

  action step = {
    nondet s = SESSIONS.oneOf()
    nondet kind = lineKinds(CHILD_EMPTY_LINES).oneOf()
    nondet shape = shapesOf(kind).oneOf()
    nondet n = 1.to(PER_TX).oneOf()
    any {
      env_childPublish(s),
      env_appendLine(s, kind, shape),
      env_startPartial(s, kind, shape),
      env_finishPartial(s),
      env_childExit(s),
      env_crash,
      env_interrupt(s),
      env_helloOk,
      env_ackResult(s),
      engine_tailRead(s, n),
      engine_tailCommit(s),
      engine_tailWait(s),
      engine_settle(s),
      engine_restart,
      idle,
    }
  }

  // ---- witnesses of this revision (S4-U06)
  // settle is enabled while complete lines wait past logOffset: its drain has work (M21).
  val wSettlePending: bool = daemonUp and noWindow and SESSIONS.exists(s => and {
    G_open(s), G_leaderGone(s), G_settlePath(s), available.get(s) > 0,
  })
  // a watch pass is enabled while only a partial line lies past logOffset (M05, M06).
  val wWaitPartial: bool = daemonUp and noWindow and SESSIONS.exists(s => and {
    G_tailRuns(s), G_open(s), G_tailIdle(s), partial.get(s).kind != "none",
  })

  // ---- witnesses of the code's branches (observations; each run as its own witness)
  // The recovery gate holds a 'spawning' row whose child has published and appended a line the tail cannot read.
  val wGatedLinePending: bool = SESSIONS.exists(s => and {
    gated.get(s),
    published.get(s),
    events.get(s).length() > logOffset.get(s),
  })
  // hello_ok released the gate of a row and lines were enqueued for it since, with the daemon running.
  val wGateReleasedEnqueued: bool = daemonUp and SESSIONS.exists(s => and {
    released.get(s),
    recorded.get(s),
    enqueued.get(s).length() > 0,
    not(isFinal(state.get(s))),
  })
  // Two sessions in flight at once: each has items enqueued and complete lines still waiting (instanceNext).
  val wTwoSessionsInFlight: bool = SESSIONS.filter(s => and {
    enqueued.get(s).length() > 0,
    available.get(s) > 0,
    not(isFinal(state.get(s))),
  }).size() >= 2
  // settle on the spawn path: the child exited without publishing (supervisor.ts:293-301).
  val wSettleSpawnPath: bool = SESSIONS.exists(s => resultQueued.get(s) and not(published.get(s)))
  // outbox.interrupt of a settled row (hello_ok without the lease, transport.ts:290).
  val wInterruptSettled: bool = SESSIONS.exists(s => state.get(s) == "interrupted" and resultQueued.get(s))
  // outbox.interrupt of a row still 'spawning'.
  val wInterruptSpawning: bool = SESSIONS.exists(s => state.get(s) == "interrupted" and not(recorded.get(s)))
  // the control plane's ack closed a settled row.
  val wClosedByAck: bool = SESSIONS.exists(s => state.get(s) == "closed")
}
