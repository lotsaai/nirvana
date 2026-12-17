// U2b: delivery of a worker's outbox to the control plane (nirvana, source revision cd2e984 with S6-U03's patch F01).
// S4-U08 fixed baseline: S4-U07's model extended with S6-U03's session_open branch (spec/open of S6-U03) and F01's
// behaviour (an `internal` reply to session_open leaves the session unblocked; the next pumpSession asks again);
// changes in ../NOTES.md, anchors in ../anchors.tsv (patched source snapshot ../../fixed). S4-U07's header follows.
// S3 code-anchored model (unit S4-U07: the S3-U04 model, itself S3-U03 fixed after S4-U03 tickets T1-T4, revised after
// the S5-U03 red team, tickets R1-R3): what the code at cd2e984 does. Every action below is one separately
// committed write, one handler of one frame, or one environment event, and every guard is the condition the code
// evaluates at the cited line or a registered finite bound of the instance modules (CHAN_CAP, MAX_SEQ and the
// environment budgets). The anchor map is ../anchors.tsv; the reductions are listed in ../NOTES.md.
//
// Actors: the worker daemon (engine_* actions: its own handlers and transactions, one JS event loop, S0-U12
// W-S002), the control plane (cp_* actions: nirvanad's handlers; their fairness is the named control
// `deliveryFair`), and the environment (env_* actions: socket closes and early timers, lost or repeated frames and
// replies, daemon crashes, the lease's clock, the sweeper and the admin cancel; no fairness, finite budget).
// Atomicity: one SQLite transaction is one action. onHelloOk (transport.ts:259-307) is one synchronous JS task that
// commits two transactions per session (outbox.ack at :286, outbox.interrupt at :290); it is split at those commits
// (engine_syncAck, engine_syncCheck) so that a crash between them is a state, while no other handler of the worker
// runs inside it (phase "sync"). Frames on one connection are delivered in order (W-S010); a close drops every
// frame of the connection still in flight.
// S4-U07 revision: (1) the code's own send triggers. pumpSession (transport.ts:352-386) runs inside the synchronous
// task that calls it: an enqueue's commit (outbox.ts:146, :160 notify; transport.ts:586 onEnqueue), an ack
// (transport.ts:420), and kickAll (transport.ts:389-393) at the end of onHelloOk (:306) and in every housekeeping tick
// (:406). `d.task` holds the sessions whose pumpSession call that task still has to make; while it is non-empty only
// the pump's own steps (engine_send, env_sendThrows, engine_pumpEnd) and a crash happen. (2) A send that throws
// (transport.ts:378-381): env_sendThrows, environment choice under LOSSES. (3) nirvanad's ingest error (server.ts:
// 506-510, control.db busy past busy_timeout): env_ingestError, environment choice under LOSSES (owner ruling
// 2026-12-18). The changes and the reduction they rest on are in ../NOTES.md.
module model {
  // ---- constants, fixed by the instance modules
  const SESSIONS: Set[int]      // sessions this worker holds; journaled in init, opened at neither side (S4-U08)
  const MAX_SEQ: int            // registered bound: items a session enqueues (U2a's enqueues)
  const PAYLOADS: Set[int]      // abstract payload values
  const BATCH: int              // maxBatchEvents (transport.ts:38 default 100; the instance value is a registered bound)
  const MAX_INFLIGHT: int       // maxInFlight (transport.ts:40 default 500; the instance value is a registered bound)
  const CHAN_CAP: int           // registered bound: frames in flight on one connection, both directions (send guard)
  const DISCONNECTS: int        // environment budget: socket closes and early timers (connect timer, watchdog)
  const CRASHES: int            // environment budget: daemon crashes
  const LOSSES: int             // environment budget: lost or repeated frames and replies
  const LEASE_EVENTS: int       // environment budget: expiry, backward clock step, sweep, cancel
  // S4-U08: S6-U03's OPEN_ERRORS and OPEN_RETRY are gone: session_open errors use the LOSSES budget and the repair
  // R-F01 (an `internal` reply leaves the session unblocked) is the code (F01 patch).

  // ---- types
  type Item = { seq: int, typ: str, pay: int }
  // worker.db sessions row: state running (claimed..running), settled, closed, interrupted; terminalSeq 0 is null
  type WSess = { state: str, lastSeq: int, terminalSeq: int, ackedSeq: int, opened: bool }
  // Pump (transport.ts:92) without progressAt (time), gen and fifo (only read on a non-lost nack, transport.ts:427)
  type Pump = { sent: int, acked: int }
  // worker -> control plane: "hello" | "events"
  type Frame = { tag: str, s: int, items: List[Item] }
  // control plane -> worker: "hello_ok" | "ack" | "nack" | "cancel" | "error" (no rid: bad_frame for a repeated hello,
  // server.ts:297; internal for a session_events frame whose handler threw, server.ts:510)
  type Reply = { tag: str, s: int, seq: int, reason: str, cursors: int -> int, live: Set[int] }
  // connection (transport.ts:94-107): phase down (conn null) | hello (socket open, hello sent, not ready) |
  // sync (inside onHelloOk) | ready (c.ready); the hello_ok's cursors and live leases; todo: sessions of the
  // store.live() loop not yet acked; check: the session acked and not yet checked (at most one)
  type Conn = { phase: str, cursors: int -> int, live: Set[int], todo: Set[int], check: Set[int] }
  type WorkerDb = { sess: int -> WSess, outbox: int -> List[Item] }
  // daemon memory: up, the connection, its pumps and blocked set (per connection), reconciled (per process), and
  // task: the sessions whose pumpSession call the running synchronous task has still to make, taken in ascending id
  // (store.live()'s order: createdAt, the sessions exist in id order); the lowest is being pumped. Empty between tasks.
  type Daemon = { up: bool, conn: Conn, pumps: int -> Pump, blocked: Set[int], reconciled: Set[int], task: Set[int],
                  opening: Set[int] }
  // helloSess: the session ids the connection's hello lists (store.live() at send time, transport.ts:548);
  // cpReady: nirvanad handled this connection's hello (c.role no longer pending, server.ts:248, 500; the socket is
  // the worker's current one, server.ts:253). Both belong to the connection and go with it.
  type Net = { toCp: List[Frame], toW: List[Reply], helloSess: Set[int], cpReady: bool }
  // control.db: sessions.lastEventSeq, events rows, sessions.status, lease of the session
  // lease: live | expired (unreleased, expiresAt <= now) | swept | cancelled | settled (released by the result)
  type ControlDb = { cursor: int -> int, events: int -> List[Item], status: int -> str, lease: int -> str, sessOpen: Set[int] }
  type Budget = { disc: int, crash: int, loss: int, lease: int }
  // ghosts: no code state holds them
  type Ghost = {
    enqueued: int -> List[Item],     // every item ever inserted into the outbox (outbox.ts:133), in order
    leaseLostEver: int -> bool,      // the control plane's lease was once not live (expired or released, not by the result)
    lostAckMax: int -> int,          // highest seq of an ack reply lost in transit
    resentAfterLostAck: int -> bool, // the control plane received an already stored item after its ack was lost
    connections: int,                // connections opened
    cancelRecv: int -> bool,         // the worker handled a cancel frame for the session (transport.ts:471-474)
    sentAfterCancel: int -> bool,    // a session_events frame of the session was sent after that
    notStoredConfirmed: int -> bool, // see OBSERVABLE.tsv
    interruptDropped: int -> Set[int],
    interruptAfterLoss: int -> bool,
    sendThrew: bool,                 // a pump's socket send threw once (transport.ts:378)
  }

  // ---- state
  var w: WorkerDb
  var d: Daemon
  var net: Net
  var cp: ControlDb
  var env: Budget
  var g: Ghost

  // ---- observable views read by the properties (OBSERVABLE.tsv)
  val workerSessions: int -> WSess = w.sess
  val outboxItems: int -> List[Item] = w.outbox
  val enqueuedItems: int -> List[Item] = g.enqueued
  val cpEvents: int -> List[Item] = cp.events
  val cpLease: int -> str = cp.lease
  val resentAfterLostAck: int -> bool = g.resentAfterLostAck
  val framesToCp: List[Frame] = net.toCp
  val connections: int = g.connections
  val cancelReceived: int -> bool = g.cancelRecv
  val sentAfterCancel: int -> bool = g.sentAfterCancel
  val notStoredConfirmed: int -> bool = g.notStoredConfirmed
  val interruptDropped: int -> Set[int] = g.interruptDropped
  val interruptAfterLoss: int -> bool = g.interruptAfterLoss

  // ---- functional layer
  pure val FINAL: Set[str] = Set("closed", "interrupted")   // FINAL_STATES (schema.ts)
  pure val LOST: Set[str] = Set("stale_lease", "lease_expired")   // transport.ts:86
  pure val DOWN: Conn = { phase: "down", cursors: Map(), live: Set(), todo: Set(), check: Set() }
  pure val NO_NET: Net = { toCp: List(), toW: List(), helloSess: Set(), cpReady: false }
  pure def isFinal(ws: WSess): bool = FINAL.contains(ws.state)
  pure def max(a: int, b: int): int = if (a > b) a else b
  pure def min(a: int, b: int): int = if (a < b) a else b
  pure def ackReply(s: int, seq: int): Reply = { tag: "ack", s: s, seq: seq, reason: "", cursors: Map(), live: Set() }
  pure def nackReply(s: int, reason: str): Reply = { tag: "nack", s: s, seq: 0, reason: reason, cursors: Map(), live: Set() }
  pure def cancelReply(s: int): Reply = { tag: "cancel", s: s, seq: 0, reason: "", cursors: Map(), live: Set() }

  // G_enqueueOpen (outbox.ts:106-107): enqueueIn throws on a final row or a queued result
  pure def G_enqueueOpen(ws: WSess): bool = not(isFinal(ws)) and ws.terminalSeq == 0
  // G_ackFresh (outbox.ts:170): an ack at or below ackedSeq changes nothing
  pure def G_ackFresh(ws: WSess, seq: int): bool = seq > ws.ackedSeq
  // G_ackCloses (outbox.ts:174): the ack covers the queued result of a non-final row
  pure def G_ackCloses(ws: WSess, seq: int): bool =
    ws.terminalSeq != 0 and seq >= ws.terminalSeq and not(isFinal(ws))
  // U_ackSess / U_ackOutbox (outbox.ts:171-178): rows <= seq deleted, ackedSeq set, closed when G_ackCloses
  pure def U_ackSess(ws: WSess, seq: int): WSess =
    if (not(G_ackFresh(ws, seq))) ws
    else { ...ws, ackedSeq: seq, state: if (G_ackCloses(ws, seq)) "closed" else ws.state }
  pure def U_ackOutbox(ob: List[Item], ws: WSess, seq: int): List[Item] =
    if (not(G_ackFresh(ws, seq))) ob else ob.select(i => i.seq > seq)
  // U_interrupt (outbox.ts:195-196): the outbox dropped and the row interrupted, one transaction (the caller
  // checked G_interruptable, outbox.ts:192)
  pure def U_interrupt(ww: WorkerDb, s: int): WorkerDb =
    { sess: ww.sess.setBy(s, ws => { ...ws, state: "interrupted" }), outbox: ww.outbox.set(s, List()) }
  // G_room (transport.ts:361) and the page (transport.ts:363, outbox.ts:201-208)
  pure def G_room(p: Pump): int = MAX_INFLIGHT - (p.sent - p.acked)
  pure def pageAfter(ob: List[Item], after: int): List[Item] = ob.select(i => i.seq > after)
  // G_stall (transport.ts:399): batches outstanding; the elapsed-time half reads the wall clock (not steady)
  pure def G_stall(p: Pump): bool = p.sent > p.acked
  // the pumpSession call `s` is the one the running task makes now: the lowest id still to pump
  pure def headOf(task: Set[int], s: int): bool = task.contains(s) and task.forall(t => t >= s)
  // U_ackPump (transport.ts:415-418)
  pure def U_ackPump(p: Pump, ackedSeq: int): Pump =
    if (ackedSeq > p.acked) { acked: ackedSeq, sent: max(p.sent, ackedSeq) } else p
  // ingestEvents (sessions.ts:81, 87-95): the fresh items, then the contiguous prefix after the cursor, cut after
  // the first result
  pure def freshItems(items: List[Item], cur: int): List[Item] = items.select(i => i.seq > cur)
  pure def U_takeContig(items: List[Item], cur: int): List[Item] =
    items.foldl({ out: List(), want: cur + 1, stop: false }, (acc, e) =>
      if (acc.stop or e.seq < acc.want) acc
      else if (e.seq > acc.want) { ...acc, stop: true }
      else { out: acc.out.append(e), want: acc.want + 1, stop: e.typ == "result" }
    ).out
  pure def hasResult(items: List[Item]): bool = items.select(i => i.typ == "result").length() > 0
  // G_holderOk (holder.ts:23-26) with the status check (sessions.ts:86): the lease unreleased and unexpired and the
  // session running; the failing reason: released -> stale_lease, expired -> lease_expired, not running -> stale_lease
  pure def G_holderOk(lease: str, status: str): bool = lease == "live" and status == "running"
  pure def nackReason(lease: str): str = if (lease == "expired") "lease_expired" else "stale_lease"
  // S4-U10 (RA', holder.ts:28-31, 38-47): a lease_expired answer records the expiry in its own transaction, as the
  // expiry check does (expireLease): the lease released expired (swept), the running session interrupted
  pure def recordExpiry(c: ControlDb, s: int): ControlDb =
    if (c.lease.get(s) == "expired") { ...c, lease: c.lease.set(s, "swept"), status: c.status.set(s, "interrupted") }
    else c

  // ghost helpers
  // highest seq of an ack for `s` among replies dropped from `replies`
  pure def droppedAckMax(replies: List[Reply], s: int, old: int): int =
    replies.foldl(old, (m, r) => if (r.tag == "ack" and r.s == s and r.seq > m) r.seq else m)
  pure def recordLostAcks(gh: Ghost, replies: List[Reply]): Ghost =
    { ...gh, lostAckMax: gh.lostAckMax.keys().mapBy(s => droppedAckMax(replies, s, gh.lostAckMax.get(s))) }
  pure def confirmIf(gh: Ghost, s: int, c: bool): Ghost =
    if (c) { ...gh, notStoredConfirmed: gh.notStoredConfirmed.set(s, true) } else gh
  // the lease-loss interrupt of `s` deletes the rows `ob`
  pure def recordLossInterrupt(gh: Ghost, s: int, ob: List[Item]): Ghost =
    { ...gh, interruptDropped: gh.interruptDropped.set(s, ob.foldl(Set(), (acc, i) => acc.union(Set(i.seq)))),
             interruptAfterLoss: gh.interruptAfterLoss.set(s, gh.leaseLostEver.get(s)) }

  // ---- init: every session claimed and journaled, opened at neither side (S4-U08: session_open modelled), its lease
  // live; the daemon up and not connected
  action init = all {
    w' = { sess: SESSIONS.mapBy(_ => { state: "running", lastSeq: 0, terminalSeq: 0, ackedSeq: 0, opened: false }),
           outbox: SESSIONS.mapBy(_ => List()) },
    d' = { up: true, conn: DOWN, pumps: SESSIONS.mapBy(_ => { sent: 0, acked: 0 }), blocked: Set(), reconciled: Set(),
           task: Set(), opening: Set() },
    net' = NO_NET,
    cp' = { cursor: SESSIONS.mapBy(_ => 0), events: SESSIONS.mapBy(_ => List()),
            status: SESSIONS.mapBy(_ => "running"), lease: SESSIONS.mapBy(_ => "live"), sessOpen: Set() },
    env' = { disc: DISCONNECTS, crash: CRASHES, loss: LOSSES, lease: LEASE_EVENTS },
    g' = { enqueued: SESSIONS.mapBy(_ => List()), leaseLostEver: SESSIONS.mapBy(_ => false),
           lostAckMax: SESSIONS.mapBy(_ => 0), resentAfterLostAck: SESSIONS.mapBy(_ => false), connections: 0,
           cancelRecv: SESSIONS.mapBy(_ => false), sentAfterCancel: SESSIONS.mapBy(_ => false),
           notStoredConfirmed: SESSIONS.mapBy(_ => false), interruptDropped: SESSIONS.mapBy(_ => Set()),
           interruptAfterLoss: SESSIONS.mapBy(_ => false), sendThrew: false },
  }

  // one pass of pumpSession's loop gets as far as the send (transport.ts:353-364): the connection ready and the
  // session not blocked (:354), not final (:356), room for a batch (:361-362; the socket-buffer half is the registered
  // bound CHAN_CAP) and a page (:363-364)
  pure def sendable(ww: WorkerDb, dd: Daemon, nn: Net, s: int): bool = {
    val p = dd.pumps.get(s)
    all {
      dd.up, dd.conn.phase == "ready", not(dd.blocked.contains(s)), not(isFinal(ww.sess.get(s))), G_room(p) > 0,
      ww.sess.get(s).opened,
      nn.toCp.length() + nn.toW.length() < CHAN_CAP, pageAfter(ww.outbox.get(s), p.sent).length() > 0,
    }
  }
  def canSend(s: int): bool = sendable(w, d, net, s)
  // The pumpSession calls a task makes, given the state the trigger leaves: kickAll's list (transport.ts:391,
  // store.live(): the non-final rows, store.ts:38) or the one session, keeping only the calls that get to a send. A
  // call that returns before sending writes nothing, and a task's own sends never enable another call, so dropping
  // those calls loses no state; it keeps every task a run of sends (NOTES.md, "The pump task").
  pure def taskOf(ww: WorkerDb, dd: Daemon, nn: Net, ss: Set[int]): Set[int] = ss.filter(s => sendable(ww, dd, nn, s))
  pure def liveIn(ww: WorkerDb): Set[int] = SESSIONS.filter(s => not(isFinal(ww.sess.get(s))))

  // ---- shared effects

  // finish (transport.ts:507-521): the connection ends, conn = null; frames and replies in flight are lost;
  // per-connection memory (pumps, blocked: transport.ts:103-104) goes with it; a pump task in progress dies with the
  // process (env_crash, the only close taken inside a task)
  action closeConn(dd: Daemon, ww: WorkerDb, gg: Ghost): bool = all {
    w' = ww,
    d' = { ...dd, conn: DOWN, blocked: Set(), task: Set(), opening: Set() },
    net' = NO_NET,
    g' = recordLostAcks(gg, net.toW),
  }

  // leaseLost (transport.ts:164-178) of `s`, with the remaining replies `rest`; `gg` carries the caller's ghost
  // updates, `dd` the caller's daemon memory (S4-U08: the session_open refusal blocks first). Without a queued result
  // the lease-loss message is the confirmation (nothing to store).
  //   :166 final row -> return; :167 result queued -> :170 blocked, :171-173 once per process reconcile by closing
  //   the socket (the close is taken at once: NOTES); otherwise :177 interrupt (transport.ts:180-184, outbox.ts:187-199)
  action leaseLostIn(dd: Daemon, s: int, rest: List[Reply], gg: Ghost): bool = {
    val ws = w.sess.get(s)
    val gc = confirmIf(gg, s, not(isFinal(ws)) and ws.terminalSeq == 0)
    if (isFinal(ws)) {
      all { w' = w, d' = dd, net' = { ...net, toW: rest }, g' = gc }
    } else if (ws.terminalSeq == 0) {
      all { w' = U_interrupt(w, s), d' = dd, net' = { ...net, toW: rest },
            g' = recordLossInterrupt(gc, s, w.outbox.get(s)) }
    } else if (dd.reconciled.contains(s)) {
      all { w' = w, d' = { ...dd, blocked: dd.blocked.union(Set(s)) }, net' = { ...net, toW: rest }, g' = gc }
    } else {
      closeConn({ ...dd, reconciled: dd.reconciled.union(Set(s)) }, w, gc)
    }
  }
  action leaseLost(s: int, rest: List[Reply], gg: Ghost): bool = leaseLostIn(d, s, rest, gg)

  // ---- worker engine actions

  // Both enqueues run in their own event-loop task, never inside onHelloOk (one synchronous task,
  // transport.ts:259-307): not enabled in phase sync (S4-U03 T4), nor inside another task (d.task).
  // After the commit, notify (outbox.ts:146, :160) calls the transport's onEnqueue listener (transport.ts:586) in the
  // same task: pumpSession(s), which returns at once unless the connection is ready (transport.ts:353).
  // enqueueIn (outbox.ts:104-137) via enqueue (outbox.ts:145), called by the tail (U2a): one event, seq lastSeq + 1
  action engine_enqueue(s: int): bool = {
    val ws = w.sess.get(s)
    all {
      d.up, d.conn.phase != "sync", d.task == Set(), G_enqueueOpen(ws), ws.lastSeq < MAX_SEQ,
      nondet pay = PAYLOADS.oneOf()
      val it = { seq: ws.lastSeq + 1, typ: "event", pay: pay }
      val w2 = { sess: w.sess.set(s, { ...ws, lastSeq: it.seq }), outbox: w.outbox.setBy(s, ob => ob.append(it)) }
      all {
        w' = w2,
        g' = { ...g, enqueued: g.enqueued.setBy(s, l => l.append(it)) },
        d' = { ...d, task: taskOf(w2, d, net, Set(s)) },
      },
      net' = net, cp' = cp, env' = env,
    }
  }

  // enqueueResult (outbox.ts:153-161): the result item, terminalSeq and state settled in one transaction
  action engine_enqueueResult(s: int): bool = {
    val ws = w.sess.get(s)
    all {
      d.up, d.conn.phase != "sync", d.task == Set(), G_enqueueOpen(ws), ws.lastSeq < MAX_SEQ,
      nondet pay = PAYLOADS.oneOf()
      val it = { seq: ws.lastSeq + 1, typ: "result", pay: pay }
      val w2 = { sess: w.sess.set(s, { ...ws, lastSeq: it.seq, terminalSeq: it.seq, state: "settled" }),
                 outbox: w.outbox.setBy(s, ob => ob.append(it)) }
      all {
        w' = w2,
        g' = { ...g, enqueued: g.enqueued.setBy(s, l => l.append(it)) },
        d' = { ...d, task: taskOf(w2, d, net, Set(s)) },
      },
      net' = net, cp' = cp, env' = env,
    }
  }

  // connectOnce (transport.ts:487-505, conn = c) and onopen (transport.ts:539-549, the hello). A socket that never
  // opens ends in finish like any close: env_disconnect.
  action engine_connect: bool = all {
    d.up, d.conn.phase == "down",
    d' = { ...d, conn: { ...DOWN, phase: "hello" } },
    net' = { toCp: List({ tag: "hello", s: 0, items: List() }), toW: List(),
             helloSess: SESSIONS.filter(s => not(isFinal(w.sess.get(s)))), cpReady: false },
    g' = { ...g, connections: g.connections + 1 },
    w' = w, cp' = cp, env' = env,
  }

  // connect timer (transport.ts:523-526): no hello_ok processed, the socket is closed and the loop reconnects.
  // The timer reads elapsed time; this action takes it when no hello_ok can come any more (the hello or its reply
  // was lost), where the code's timer always fires; a firing while a hello_ok is still in flight is an
  // environment timing choice with the DISCONNECTS budget (env_disconnect).
  action engine_connectTimeout: bool = all {
    d.up, d.conn.phase == "hello", net.toCp.length() == 0, net.toW.length() == 0,
    closeConn(d, w, g),
    cp' = cp, env' = env,
  }

  // a hello_ok on a ready connection is ignored (transport.ts:448)
  action engine_ignoreHelloOk: bool = all {
    d.up, d.conn.phase == "ready", d.task == Set(), net.toW.length() > 0, net.toW.head().tag == "hello_ok",
    net' = { ...net, toW: net.toW.tail() },
    w' = w, d' = d, cp' = cp, env' = env, g' = g,
  }

  // an error frame without rid on a ready connection is ignored (transport.ts:451-460: no pending request matches);
  // nirvanad sends one for a repeated hello (bad_frame, server.ts:297) and for a session_events frame whose handler
  // threw (internal, server.ts:510: env_ingestError)
  action engine_ignoreError: bool = all {
    d.up, d.conn.phase == "ready", d.task == Set(), net.toW.length() > 0, net.toW.head().tag == "error",
    net' = { ...net, toW: net.toW.tail() },
    w' = w, d' = d, cp' = cp, env' = env, g' = g,
  }

  // onHelloOk start (transport.ts:448, 259-264, 281-282): the reply's cursors and live leases; the loop over
  // store.live() (the non-final rows) begins
  action engine_helloOk: bool = all {
    d.up, d.conn.phase == "hello", net.toW.length() > 0, net.toW.head().tag == "hello_ok",
    val r = net.toW.head()
    all {
      d' = { ...d, conn: { phase: "sync", cursors: r.cursors, live: r.live,
                           todo: SESSIONS.filter(s => not(isFinal(w.sess.get(s)))), check: Set() } },
      net' = { ...net, toW: net.toW.tail() },
    },
    w' = w, cp' = cp, env' = env, g' = g,
  }

  // onHelloOk, one session of the loop (transport.ts:283-286): when the reply has a cursor for the session (only the
  // hello's sessions get one, sessions.ts:122-130), outbox.ack(s.id, cur), its own IMMEDIATE transaction
  // (outbox.ts:166-185); without one nothing is written
  action engine_syncAck(s: int): bool = all {
    d.up, d.conn.phase == "sync", d.conn.check == Set(), d.conn.todo.contains(s),
    val ws = w.sess.get(s)
    val hasCur = d.conn.cursors.keys().contains(s)
    val cur = if (hasCur) d.conn.cursors.get(s) else 0
    all {
      w' = if (hasCur) { sess: w.sess.set(s, { ...U_ackSess(ws, cur), opened: true }), outbox: w.outbox.set(s, U_ackOutbox(w.outbox.get(s), ws, cur)) }
           else w,
      d' = { ...d, conn: { ...d.conn, todo: d.conn.todo.exclude(Set(s)), check: Set(s) } },
    },
    net' = net, cp' = cp, env' = env, g' = g,
  }

  // onHelloOk, the same session (transport.ts:288-290): the row re-read; a non-final row whose lease the reply
  // leaves out is interrupted (transport.ts:180-184, outbox.ts:187-199, another transaction). The ghost records the
  // confirmation the reply carries: lease not live and the cursor below terminalSeq (or no result queued).
  action engine_syncCheck(s: int): bool = all {
    d.up, d.conn.phase == "sync", d.conn.check.contains(s),
    val ws = w.sess.get(s)
    // S4-U08: an unopened session has no cursor (nirvanad has no row: nothing stored, read as 0); S6-U03's spec/open
    // read the missing key (a runtime error in quint run)
    val cur = if (d.conn.cursors.keys().contains(s)) d.conn.cursors.get(s) else 0
    val lost = not(isFinal(ws)) and not(d.conn.live.contains(s))
    val saysNotStored = lost and (ws.terminalSeq == 0 or cur < ws.terminalSeq)
    all {
      w' = if (lost) U_interrupt(w, s) else w,
      d' = { ...d, conn: { ...d.conn, check: Set() } },
      g' = if (lost) recordLossInterrupt(confirmIf(g, s, saysNotStored), s, w.outbox.get(s))
           else confirmIf(g, s, saysNotStored),
    },
    net' = net, cp' = cp, env' = env,
  }

  // onHelloOk end (transport.ts:297): c.ready = true; each pump of this connection starts at ackedSeq
  // (transport.ts:359, created by the kickAll of transport.ts:306); blocked starts empty (transport.ts:497). The same
  // task ends with kickAll (transport.ts:306, 389-393): pumpSession of every non-final row (d.task).
  action engine_syncDone: bool = {
    val d2 = { ...d, conn: { ...d.conn, phase: "ready" },
                     pumps: SESSIONS.mapBy(s => { sent: w.sess.get(s).ackedSeq, acked: w.sess.get(s).ackedSeq }),
                     blocked: Set() }
    all {
      d.up, d.conn.phase == "sync", d.conn.todo == Set(), d.conn.check == Set(),
      d' = { ...d2, task: taskOf(w, d2, net, liveIn(w)) },
      w' = w, net' = net, cp' = cp, env' = env, g' = g,
    }
  }

  // pumpSession (transport.ts:352-386) of the task's current session `s`: one pass of its loop sends one
  // session_events batch of the next outbox rows after `sent` (canSend: :353-364). The batch ends at the byte limit
  // (:373), which depends on the payloads: any length from 1 to the page. The loop goes on (the task keeps `s`).
  action engine_send(s: int): bool = {
    val ws = w.sess.get(s)
    val p = d.pumps.get(s)
    val page = pageAfter(w.outbox.get(s), p.sent)
    all {
      headOf(d.task, s), canSend(s),
      nondet k = 1.to(min(BATCH, min(G_room(p), page.length()))).oneOf()
      val items = page.slice(0, k)
      all {
        net' = { ...net, toCp: net.toCp.append({ tag: "events", s: s, items: items }) },
        d' = { ...d, pumps: d.pumps.set(s, { ...p, sent: items[k - 1].seq }) },
        g' = { ...g, sentAfterCancel: g.sentAfterCancel.set(s, g.sentAfterCancel.get(s) or g.cancelRecv.get(s)) },
      },
      w' = w, cp' = cp, env' = env,
    }
  }

  // the same pass when the socket's send throws (transport.ts:378-381, rawSend false): nothing is sent, `sent` is
  // rewound to `acked` and pumpSession returns. When Bun's send throws is the environment's: budget LOSSES.
  action env_sendThrows(s: int): bool = {
    val p = d.pumps.get(s)
    all {
      env.loss > 0, headOf(d.task, s), canSend(s),
      d' = { ...d, pumps: d.pumps.set(s, { ...p, sent: p.acked }), task: d.task.exclude(Set(s)) },
      env' = { ...env, loss: env.loss - 1 },
      g' = { ...g, sendThrew: true },
      w' = w, net' = net, cp' = cp,
    }
  }

  // pumpSession returns: the loop cannot send another batch (canSend false at :353, :356, :362 or :364); the task
  // goes on to the next session
  action engine_pumpEnd(s: int): bool = all {
    headOf(d.task, s), not(canSend(s)),
    d' = { ...d, task: d.task.exclude(Set(s)) },
    w' = w, net' = net, cp' = cp, env' = env, g' = g,
  }

  // the housekeeping tick (transport.ts:396-407, a timer of the ready connection): every pump of a non-final session
  // (an interrupted session's pump is deleted, transport.ts:183) with batches outstanding and no ack progress for
  // stallMs is rewound to `acked` (:399-403). The elapsed-time half reads the wall clock (not steady): which of the
  // outstanding pumps have stalled, `R`, is the clock's choice. Then kickAll (:406): d.task.
  action engine_housekeep(R: Set[int]): bool = {
    val d2 = { ...d, pumps: d.pumps.keys().mapBy(s => if (R.contains(s)) { ...d.pumps.get(s), sent: d.pumps.get(s).acked }
                                                      else d.pumps.get(s)) }
    all {
      d.up, d.conn.phase == "ready", d.task == Set(),
      R.forall(s => G_stall(d.pumps.get(s)) and not(isFinal(w.sess.get(s)))),
      d' = { ...d2, task: taskOf(w, d2, net, liveIn(w)) },
      w' = w, net' = net, cp' = cp, env' = env, g' = g,
    }
  }

  // onAck (transport.ts:462-463, 411-419): outbox.ack (one transaction), then the pump's acked cursor; then
  // pumpSession of the session in the same task (transport.ts:420)
  action engine_ack: bool = all {
    d.up, d.conn.phase == "ready", d.task == Set(), net.toW.length() > 0, net.toW.head().tag == "ack",
    val r = net.toW.head()
    val ws = w.sess.get(r.s)
    val after = U_ackSess(ws, r.seq)
    val w2 = { sess: w.sess.set(r.s, after), outbox: w.outbox.set(r.s, U_ackOutbox(w.outbox.get(r.s), ws, r.seq)) }
    val d2 = { ...d, pumps: d.pumps.set(r.s, U_ackPump(d.pumps.get(r.s), after.ackedSeq)) }
    val n2 = { ...net, toW: net.toW.tail() }
    all {
      w' = w2,
      d' = { ...d2, task: taskOf(w2, d2, n2, Set(r.s)) },
      net' = n2,
    },
    cp' = cp, env' = env, g' = g,
  }

  // onNack (transport.ts:465-466, 423-424): stale_lease and lease_expired are lease loss. The control plane of this
  // model sends no other reason (bad_frame, no_such_session and bad_terminal are unreachable: NOTES).
  action engine_nack: bool = all {
    d.up, d.conn.phase == "ready", d.task == Set(), net.toW.length() > 0, net.toW.head().tag == "nack",
    LOST.contains(net.toW.head().reason),
    leaseLost(net.toW.head().s, net.toW.tail(), g),
    cp' = cp, env' = env,
  }

  // renewAll and its reply (transport.ts:311-320, nirvanad renew tasks.ts:137-150): a session without a queued
  // result (:315) asks; a reply stale_lease or lease_expired (:319; the holder guard holder.ts:23-26 fails when the
  // lease is released or expired) is leaseLost. Request, the control plane's handling and the reply are one step
  // (switch renew_round_trip); a successful renew only moves expiresAt (no state here).
  action engine_leaseSignal(s: int): bool = {
    val ws = w.sess.get(s)
    all {
      d.up, d.conn.phase == "ready", d.task == Set(), not(isFinal(ws)), ws.terminalSeq == 0, cp.lease.get(s) != "live",
      leaseLost(s, net.toW, g),
      cp' = recordExpiry(cp, s), env' = env,
    }
  }

  // a cancel frame on a ready connection (transport.ts:471-474): leaseLost. Without a queued result the session is
  // interrupted at once; with one it is blocked and the worker reconnects once, so that the next hello_ok's cursor
  // settles it: closed if the result is stored, interrupted if not (transport.ts:167-175, 282-291).
  action engine_cancel: bool = all {
    d.up, d.conn.phase == "ready", d.task == Set(), net.toW.length() > 0, net.toW.head().tag == "cancel",
    val s = net.toW.head().s
    leaseLost(s, net.toW.tail(), { ...g, cancelRecv: g.cancelRecv.set(s, true) }),
    cp' = cp, env' = env,
  }

  // before hello_ok every other frame is ignored (transport.ts:449)
  action engine_dropUnready: bool = all {
    d.up, d.conn.phase == "hello", net.toW.length() > 0, net.toW.head().tag != "hello_ok",
    net' = { ...net, toW: net.toW.tail() },
    w' = w, d' = d, cp' = cp, env' = env, g' = g,
  }

  // the daemon starts again (daemon.ts:81-83, transport.ts:583-587): worker.db is kept, memory is not
  action engine_restart: bool = all {
    not(d.up),
    d' = { up: true, conn: DOWN, pumps: d.pumps, blocked: Set(), reconciled: Set(), task: Set(), opening: Set() },
    w' = w, net' = net, cp' = cp, env' = env, g' = g,
  }

  // ---- control plane (environment of this unit, code behaviour)

  // hello (server.ts:500, 230-273): only a socket's first frame is its hello. The first one makes the worker's socket
  // current (:253) and answers hello_ok with the cursors of the sessions the hello lists (cursorsFor,
  // sessions.ts:122-130) and the worker's unreleased, unexpired leases (liveLeasesFor, sessions.ts:133-154). A
  // repeated hello on the same socket is a worker frame that fails WorkerFrame: error bad_frame (:302-306, :297).
  // S4-U10 (RA'): after hello_ok the first hello's dispatch() (server.ts:278) runs expire() (server.ts:111, 185), the
  // expiry check: every expired lease recorded (hello_ok's leases were read before, by the clock).
  action cp_hello: bool = all {
    d.task == Set(), net.toCp.length() > 0, net.toCp.head().tag == "hello",
    net' = if (not(net.cpReady))
             { ...net, toCp: net.toCp.tail(), cpReady: true,
               toW: net.toW.append({ tag: "hello_ok", s: 0, seq: 0, reason: "",
                                     cursors: net.helloSess.filter(s => cp.sessOpen.contains(s)).mapBy(s => cp.cursor.get(s)),
                                     live: SESSIONS.filter(s => cp.lease.get(s) == "live") }) }
           else
             { ...net, toCp: net.toCp.tail(),
               toW: net.toW.append({ tag: "error", s: 0, seq: 0, reason: "bad_frame", cursors: Map(), live: Set() }) },
    cp' = if (not(net.cpReady)) SESSIONS.fold(cp, (c, s) => recordExpiry(c, s)) else cp,
    w' = w, d' = d, env' = env, g' = g,
  }

  // session_events (server.ts:337-343, ingestEvents sessions.ts:71-119): one IMMEDIATE transaction, then the reply.
  // :83 a pure replay acks the cursor; :85-86 the holder guard and the running status, else nack; :87-95 the
  // contiguous prefix cut after the first result; :99-103 insert and cursor; :104-115 the result settles the
  // session, releases the lease and ends the task.
  action cp_ingest: bool = all {
    d.task == Set(), net.toCp.length() > 0, net.toCp.head().tag == "events",
    val f = net.toCp.head()
    val s = f.s
    val cur = cp.cursor.get(s)
    val fresh = freshItems(f.items, cur)
    val lease = cp.lease.get(s)
    val todo = U_takeContig(fresh, cur)
    val cur2 = cur + todo.length()
    val replayed = f.items.select(i => i.seq <= cur and i.seq <= g.lostAckMax.get(s)).length() > 0
    val g2 = { ...g, resentAfterLostAck: g.resentAfterLostAck.set(s, g.resentAfterLostAck.get(s) or replayed) }
    if (fresh.length() == 0) all {
      net' = { ...net, toCp: net.toCp.tail(), toW: net.toW.append(ackReply(s, cur)) },
      cp' = cp, g' = g2,
    }
    else if (not(G_holderOk(lease, cp.status.get(s)))) all {
      net' = { ...net, toCp: net.toCp.tail(), toW: net.toW.append(nackReply(s, nackReason(lease))) },
      cp' = recordExpiry(cp, s), g' = g2,
    }
    else all {
      net' = { ...net, toCp: net.toCp.tail(), toW: net.toW.append(ackReply(s, cur2)) },
      cp' = { ...cp,
              cursor: cp.cursor.set(s, cur2),
              events: cp.events.setBy(s, l => l.concat(todo)),
              status: if (hasResult(todo)) cp.status.set(s, "completed") else cp.status,
              lease: if (hasResult(todo)) cp.lease.set(s, "settled") else cp.lease },
      g' = g2,
    },
    w' = w, d' = d, env' = env,
  }

  // ---- session_open (S6-U03's extension spec/open, switch session_opened flipped to "session_open modelled"; S4-U08:
  // with F01 fixed in, no switch)
  // pumpSession of a session not yet opened calls maybeOpen (transport.ts:364, 327-357): a session_open request
  // unless one is in flight (c.opening) or the session is blocked. pumpSession runs at least on every housekeeping
  // tick (kickAll, transport.ts:413), so the action is weakly fair. A request ignores the socket buffer (no CHAN_CAP).
  action engine_open(s: int): bool = {
    val ws = w.sess.get(s)
    all {
      d.up, d.conn.phase == "ready", d.task == Set(), not(ws.opened), not(isFinal(ws)),
      not(d.opening.contains(s)), not(d.blocked.contains(s)),
      net' = { ...net, toCp: net.toCp.append({ tag: "open", s: s, items: List() }) },
      d' = { ...d, opening: d.opening.union(Set(s)) },
      w' = w, cp' = cp, env' = env, g' = g,
    }
  }
  // nirvanad's session_open (server.ts:325-335, openSession sessions.ts:22-63): the holder guard, else stale_lease /
  // lease_expired; idempotent by session id
  action cp_open: bool = all {
    d.task == Set(), net.toCp.length() > 0, net.toCp.head().tag == "open",
    val s = net.toCp.head().s
    val ok = G_holderOk(cp.lease.get(s), cp.status.get(s))
    all {
      net' = { ...net, toCp: net.toCp.tail(),
               toW: net.toW.append({ tag: "openRes", s: s, seq: 0, reason: if (ok) "" else nackReason(cp.lease.get(s)),
                                     cursors: Map(), live: Set() }) },
      cp' = if (ok) { ...cp, sessOpen: cp.sessOpen.union(Set(s)) } else recordExpiry(cp, s),
    },
    w' = w, d' = d, env' = env, g' = g,
  }
  // openSession's IMMEDIATE transaction throws (control.db busy past busy_timeout); the catch answers
  // {"t":"res","rid":..,"ok":false,"reason":"internal"} (server.ts:506-509). Nothing is written. S4-U08: an
  // environment choice under the LOSSES budget, as env_ingestError (same cause; S6-U03 had its own OPEN_ERRORS budget,
  // which would add a constant the frozen instance modules do not set).
  action env_openError: bool = all {
    env.loss > 0, d.task == Set(), net.toCp.length() > 0, net.toCp.head().tag == "open",
    val s = net.toCp.head().s
    net' = { ...net, toCp: net.toCp.tail(),
             toW: net.toW.append({ tag: "openRes", s: s, seq: 0, reason: "internal", cursors: Map(), live: Set() }) },
    env' = { ...env, loss: env.loss - 1 },
    w' = w, d' = d, cp' = cp, g' = g,
  }
  // the reply (transport.ts:339-356), matched by rid (:460-466): with no request of the session pending (d.opening)
  // it is a duplicate and ignored. ok -> opened (store.update), then pumpSession in the finally (the pump task);
  // internal (F01) -> nothing: not blocked and no pumpSession (`later`), so a later pumpSession (housekeeping tick,
  // enqueue, ack) asks again; any other reason (cp_open gives only stale_lease and lease_expired) -> c.blocked, then
  // leaseLost (:348-349), whose pumpSession in the finally returns at the blocked check.
  action engine_openRes: bool = all {
    d.up, d.conn.phase == "ready", d.task == Set(), net.toW.length() > 0, net.toW.head().tag == "openRes",
    val r = net.toW.head()
    val n2 = { ...net, toW: net.toW.tail() }
    val d1 = { ...d, opening: d.opening.exclude(Set(r.s)) }
    if (not(d.opening.contains(r.s))) all {
      w' = w, d' = d, net' = n2, g' = g,
    } else if (r.reason == "") {
      val w2 = { ...w, sess: w.sess.setBy(r.s, ws => { ...ws, opened: true }) }
      all { w' = w2, net' = n2, d' = { ...d1, task: taskOf(w2, d1, n2, Set(r.s)) }, g' = g }
    } else if (r.reason == "internal") all {
      w' = w, d' = d1, net' = n2, g' = g,
    } else {
      leaseLostIn({ ...d1, blocked: d1.blocked.union(Set(r.s)) }, r.s, n2.toW, g)
    },
    cp' = cp, env' = env,
  }
  // the request's timer (transport.ts:148-151, requestTimeoutMs): the request or its reply was lost; the promise
  // rejects and the finally clears c.opening (:353-355) and calls pumpSession, which asks again. Taken when no reply
  // can come any more.
  action engine_openTimeout(s: int): bool = all {
    d.up, d.conn.phase == "ready", d.task == Set(), d.opening.contains(s),
    net.toCp.select(f => f.tag == "open" and f.s == s).length() == 0,
    net.toW.select(r => r.tag == "openRes" and r.s == s).length() == 0,
    d' = { ...d, opening: d.opening.exclude(Set(s)) },
    w' = w, net' = net, cp' = cp, env' = env, g' = g,
  }
  action engine_openAny = { nondet s = SESSIONS.oneOf() engine_open(s) }
  action engine_openTimeoutAny = { nondet s = SESSIONS.oneOf() engine_openTimeout(s) }

  // ---- environment: finite budget, no fairness
  // Every environment and control-plane step waits for the end of a running worker task (d.task == Set()): a reduction
  // of interleavings that commute with the task's sends (NOTES.md, "The pump task").

  // nirvanad's ingest error (owner ruling 2026-12-18): control.db is busy past busy_timeout (db/src/sqlite.ts:16;
  // another writer holds its lock), ingestEvents' IMMEDIATE transaction throws (server.ts:338), the handler's catch
  // answers {"t":"error","reason":"internal"} without rid (server.ts:506-510). The frame is consumed and nothing is
  // stored. An environment choice under the LOSSES budget.
  action env_ingestError: bool = all {
    env.loss > 0, d.task == Set(), net.toCp.length() > 0, net.toCp.head().tag == "events",
    net' = { ...net, toCp: net.toCp.tail(),
                     toW: net.toW.append({ tag: "error", s: 0, seq: 0, reason: "internal", cursors: Map(), live: Set() }) },
    env' = { ...env, loss: env.loss - 1 },
    w' = w, d' = d, cp' = cp, g' = g,
  }

  // the socket closes (network, nirvanad's idleTimeout server.ts:482, superseded :254, backpressure :130,
  // nirvanad restart) or a timer fires early (connect timer transport.ts:523-526, watchdog :531-534); the worker
  // takes the close in finish (transport.ts:558, 507-521). Not inside onHelloOk: a close is handled only between
  // two tasks of the event loop.
  action env_disconnect: bool = all {
    env.disc > 0, d.task == Set(), d.conn.phase != "down", d.conn.phase != "sync",
    closeConn(d, w, g),
    cp' = cp, env' = { ...env, disc: env.disc - 1 },
  }

  // the daemon process dies between two committed steps
  action env_crash: bool = all {
    env.crash > 0, d.up,
    closeConn({ ...d, up: false, reconciled: Set() }, w, g),
    cp' = cp, env' = { ...env, crash: env.crash - 1 },
  }

  // the next frame or reply in flight is lost (switch lossy_live_connection; a cancel frame nirvanad's send drops
  // under backpressure, server.ts:123, is one)
  action env_lose: bool = all {
    env.loss > 0, d.task == Set(),
    any {
      all { net.toCp.length() > 0, net' = { ...net, toCp: net.toCp.tail() }, g' = g },
      all { net.toW.length() > 0, net' = { ...net, toW: net.toW.tail() }, g' = recordLostAcks(g, List(net.toW.head())) },
    },
    env' = { ...env, loss: env.loss - 1 },
    w' = w, d' = d, cp' = cp,
  }

  // the next frame or reply in flight is delivered twice (switch lossy_live_connection)
  action env_repeat: bool = all {
    env.loss > 0, d.task == Set(),
    any {
      all { net.toCp.length() > 0, net' = { ...net, toCp: List(net.toCp.head()).concat(net.toCp) } },
      all { net.toW.length() > 0, net' = { ...net, toW: List(net.toW.head()).concat(net.toW) } },
    },
    env' = { ...env, loss: env.loss - 1 },
    w' = w, d' = d, cp' = cp, g' = g,
  }

  // the control plane's clock passes the lease's expiresAt (holder.ts:26; no steady wall clock: any time)
  action env_expire(s: int): bool = all {
    env.lease > 0, d.task == Set(), cp.lease.get(s) == "live",
    cp' = { ...cp, lease: cp.lease.set(s, "expired") },
    g' = { ...g, leaseLostEver: g.leaseLostEver.set(s, true) },
    env' = { ...env, lease: env.lease - 1 },
    w' = w, d' = d, net' = net,
  }

  // a backward clock step makes an expired, unreleased lease live again (C-S015)
  action env_revive(s: int): bool = all {
    env.lease > 0, d.task == Set(), cp.lease.get(s) == "expired",
    cp' = { ...cp, lease: cp.lease.set(s, "live") },
    env' = { ...env, lease: env.lease - 1 },
    w' = w, d' = d, net' = net, g' = g,
  }

  // sweep (tasks.ts:182-205, run by the sweeper tick server.ts:218-220): an expired, unreleased lease released
  // expired (:194), the running session interrupted (:195-198)
  action env_sweep(s: int): bool = all {
    env.lease > 0, d.task == Set(), cp.lease.get(s) == "expired",
    cp' = { ...cp, lease: cp.lease.set(s, "swept"), status: cp.status.set(s, "interrupted") },
    env' = { ...env, lease: env.lease - 1 },
    w' = w, d' = d, net' = net, g' = g,
  }

  // admin cancel (server.ts:428-439, tasks.ts:158-187): a live lease released cancelled (:183), the session aborted
  // (:179-182); S4-U10 (RA'): an expired lease is recorded expired first (:170-175, expireLease: swept, the session
  // interrupted; one attempt, so the task is requeued and the cancel goes on). The cancel frame names the lease
  // unreleased before the cancel (server.ts:429, 433) and goes to the worker's current socket (server.ts:434-435),
  // which is this connection exactly when nirvanad has handled its hello: net.cpReady
  action env_cancel(s: int): bool = all {
    env.lease > 0, d.task == Set(), cp.lease.get(s) == "live" or cp.lease.get(s) == "expired",
    cp' = if (cp.lease.get(s) == "expired") recordExpiry(cp, s)
          else { ...cp, lease: cp.lease.set(s, "cancelled"), status: cp.status.set(s, "aborted") },
    g' = { ...g, leaseLostEver: g.leaseLostEver.set(s, true) },
    env' = { ...env, lease: env.lease - 1 },
    net' = if (net.cpReady) { ...net, toW: net.toW.append(cancelReply(s)) } else net,
    w' = w, d' = d,
  }

  // the legitimate idle step: the daemon waits for a timer or a frame
  action idle: bool = all { w' = w, d' = d, net' = net, cp' = cp, env' = env, g' = g }

  // Each per-session action is offered by step as "some session takes it" (argument-free, so that fairness can
  // name it; Veil's checker takes weakFair only of step's own disjuncts).
  action engine_enqueueAny = { nondet s = SESSIONS.oneOf() engine_enqueue(s) }
  action engine_enqueueResultAny = { nondet s = SESSIONS.oneOf() engine_enqueueResult(s) }
  action engine_syncAckAny = { nondet s = SESSIONS.oneOf() engine_syncAck(s) }
  action engine_syncCheckAny = { nondet s = SESSIONS.oneOf() engine_syncCheck(s) }
  action engine_sendAny = { nondet s = SESSIONS.oneOf() engine_send(s) }
  action engine_pumpEndAny = { nondet s = SESSIONS.oneOf() engine_pumpEnd(s) }
  action env_sendThrowsAny = { nondet s = SESSIONS.oneOf() env_sendThrows(s) }
  // a housekeeping tick in which some outstanding pumps have stalled, and one in which none has
  action engine_stallAny = { nondet R = SESSIONS.powerset().oneOf() all { R != Set(), engine_housekeep(R) } }
  action engine_tick = engine_housekeep(Set())
  action engine_leaseSignalAny = { nondet s = SESSIONS.oneOf() engine_leaseSignal(s) }
  action env_leaseAny = {
    nondet s = SESSIONS.oneOf()
    any { env_expire(s), env_revive(s), env_sweep(s), env_cancel(s) }
  }

  action step = any {
    engine_enqueueAny, engine_enqueueResultAny, engine_syncAckAny, engine_syncCheckAny, engine_sendAny,
    engine_pumpEndAny, engine_stallAny, engine_tick, engine_leaseSignalAny, engine_connect, engine_helloOk,
    engine_syncDone, engine_ack, engine_nack, engine_cancel, engine_dropUnready,
    engine_restart, engine_connectTimeout, engine_ignoreHelloOk, engine_ignoreError,
    cp_hello, cp_ingest,
    env_disconnect, env_crash, env_lose, env_repeat, env_ingestError, env_sendThrowsAny, env_leaseAny,
    engine_openAny, cp_open, env_openError, engine_openRes, engine_openTimeoutAny,
    idle,
  }

  // ---- fairness
  val vars = { w: w, d: d, net: net, cp: cp, env: env, g: g }
  // weak fairness of "some session takes it": with one session (the temporal instances) it is per-session.
  // the worker's own steps (enqueues excluded: they are U2a's input)
  temporal engineFair = all {
    engine_syncAckAny.weakFair(Set(vars)), engine_syncCheckAny.weakFair(Set(vars)),
    engine_sendAny.weakFair(Set(vars)), engine_pumpEndAny.weakFair(Set(vars)), engine_stallAny.weakFair(Set(vars)),
    engine_tick.weakFair(Set(vars)), engine_leaseSignalAny.weakFair(Set(vars)),
    engine_connect.weakFair(Set(vars)), engine_helloOk.weakFair(Set(vars)), engine_syncDone.weakFair(Set(vars)),
    engine_ack.weakFair(Set(vars)), engine_nack.weakFair(Set(vars)), engine_restart.weakFair(Set(vars)),
    engine_connectTimeout.weakFair(Set(vars)), engine_ignoreHelloOk.weakFair(Set(vars)),
    engine_cancel.weakFair(Set(vars)), engine_dropUnready.weakFair(Set(vars)), engine_ignoreError.weakFair(Set(vars)),
    engine_openAny.weakFair(Set(vars)), engine_openRes.weakFair(Set(vars)), engine_openTimeoutAny.weakFair(Set(vars)),
  }
  // named control: messages are eventually delivered and the control plane handles them
  temporal deliveryFair = all {
    cp_hello.weakFair(Set(vars)), cp_ingest.weakFair(Set(vars)), cp_open.weakFair(Set(vars)),
  }

  // ---- branch witnesses of this model (one --observation per run; see RESULTS.tsv)
  // leaseLost with a queued result: the once-per-process reconcile taken (transport.ts:171-173)
  val O_reconcileTaken: bool = SESSIONS.exists(s => d.reconciled.contains(s))
  // leaseLost with a queued result after the reconcile: blocked only, on a ready connection (transport.ts:170)
  val O_blockedOnReady: bool = d.conn.phase == "ready" and SESSIONS.exists(s => d.blocked.contains(s))
  // inside onHelloOk between the two transactions of one session (transport.ts:286 committed, :290 not yet)
  val O_syncBetweenCommits: bool = d.conn.phase == "sync" and d.conn.check != Set()
  // a lease-loss nack in flight to the worker (sessions.ts:85-86: holder guard or status)
  val O_nackInFlight: bool = net.toW.select(r => r.tag == "nack").length() > 0
  // T1: a repeated hello answered with error bad_frame, in flight to the worker (server.ts:297, 500)
  val O_errorInFlight: bool = net.toW.select(r => r.tag == "error" and r.reason == "bad_frame").length() > 0
  // T3: a cancel frame in flight while a second copy of the hello is still in flight (server.ts:253, 427-428)
  val O_cancelWithHelloInFlight: bool =
    net.toW.select(r => r.tag == "cancel").length() > 0 and net.toCp.select(f => f.tag == "hello").length() > 0
  // T2: onHelloOk reaches a session the hello_ok has no cursor for (transport.ts:284 false branch)
  val O_syncWithoutCursor: bool = d.conn.phase == "sync" and d.conn.todo.exists(s => not(d.conn.cursors.keys().contains(s)))
  // S4-U07 (R3): nirvanad's ingest error reply in flight to the worker (server.ts:506-510)
  val O_ingestErrorInFlight: bool = net.toW.select(r => r.tag == "error" and r.reason == "internal").length() > 0
  // S4-U07 (R2): a pump's send threw and was rewound (transport.ts:378-381)
  val O_sendThrew: bool = g.sendThrew
  // S4-U07 (R2): a pump stopped by the socket buffer (CHAN_CAP) with rows still to send (transport.ts:362)
  val O_pumpHeldByBuffer: bool =
    SESSIONS.exists(s => headOf(d.task, s) and d.conn.phase == "ready" and not(d.blocked.contains(s))
                         and not(isFinal(w.sess.get(s))) and G_room(d.pumps.get(s)) > 0
                         and pageAfter(w.outbox.get(s), d.pumps.get(s).sent).length() > 0
                         and net.toCp.length() + net.toW.length() >= CHAN_CAP)
}
