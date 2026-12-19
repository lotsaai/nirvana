// U2b: delivery of a worker's outbox to the control plane (nirvana, source revision cd2e984).
// S2 design model, code-first route: written from the approved clauses C12-C15 and C17 and the settled census
// (s0/census/w and s0/census/cp); S3 anchors every action to source lines. Amendment S2-U13 of S2-U11 (itself an
// amendment of S2-U09, a rework of S2-U03): new ghosts interruptDropped and interruptAfterLoss record what the
// lease-loss interrupt deleted and whether the lease had been lost by then (C13 read-back); the observable cpStatus
// is gone (C17's stored-result branch dropped). No transition of the code changed.
//
// R2-U03 (rollback ticket ROLLBACK-S8-S2-seq.md; design docs/design/v0.md sections 3-5, `[D]` Ivan, 2026-12-20):
// there is no integer sequence number. Every item carries a UUID v7 event id made where the event is made; the
// model draws event ids from the abstract finite set EVENT_IDS and compares them only with `==` and set or list
// membership. The worker's outbox is a list in emit order; control.db's events a list in arrival order. The worker
// sends unacknowledged items in outbox order on its one connection and, after a reconnect, resends every
// unacknowledged item in that order; the control plane skips ids it already has, appends the rest in batch order,
// cuts the batch after its result and stores nothing after a stored result; the ack names the stored ids and the
// worker deletes exactly those. `hello` lists each session's unacknowledged ids and `hello_ok.stored` returns which
// of them are stored; the worker deletes exactly those, and a queued result among them closes the session (owner's
// option 2). The terminal item is identified by type `result`. Removed: lastSeq, terminalSeq, ackedSeq, the
// control plane's cursor and hello_ok's cursors, the ghost lostAckMax (now the ids of lost acks), MAX_SEQ.
// Two environment changes, each forced by dropping the cursor and each an owner question (QUESTIONS.md): a lost
// worker frame ends its connection (env_lose no longer drops one frame from a live connection), and the control
// plane's lease_expired refusal of session_events records the expiry (U1 C7c), so that lease cannot come back.
//
// Actors: the worker daemon (engine_* actions: its own steps), the control plane (cp_* actions: the code's
// handlers, the environment this unit's promises must survive; their fairness is the named control
// `deliveryFair`), and faults (env_* actions: disconnects, lost or repeated replies, repeated frames, daemon
// crashes, lease loss and clock steps; no fairness, finite budget).
// Atomicity: one SQLite transaction is one action; sending a frame, the control plane's handling of it and the
// worker's handling of the reply are separate actions. Frames on one connection are delivered in order
// (W-S010, C-S009); a disconnect drops every frame of the connection still in flight.
module model {
  // ---- constants, fixed by the instance modules
  const SESSIONS: Set[int]      // sessions this worker holds; each opened at the control plane (see NOTES)
  const EVENT_IDS: Set[int]     // event ids (UUID v7, made where the event is made); compared with == only
  const PAYLOADS: Set[int]      // abstract payload values
  const BATCH: int              // maxBatchEvents (transport.ts:38)
  const MAX_INFLIGHT: int       // maxInFlight (transport.ts:40)
  const CHAN_CAP: int           // registered bound: frames in flight on one connection, both directions
  const DISCONNECTS: int        // environment budget: socket closes (either side, nirvanad restart included)
  const CRASHES: int            // environment budget: daemon crashes
  const LOSSES: int             // environment budget: lost or repeated replies, repeated frames
  const LEASE_EVENTS: int       // environment budget: expiry, backward clock step, sweep, cancel

  // ---- types
  type Item = { id: int, typ: str, pay: int }
  // worker.db sessions row: state running (claimed..running, no result queued), settled (result queued), closed,
  // interrupted
  type WSess = { state: str }
  // the pump of a session on the current connection: ids sent and not acknowledged since
  type Pump = { sent: Set[int] }
  // worker -> control plane: "hello" (unacked: each session's unacknowledged ids) | "events"
  type Frame = { tag: str, s: int, items: List[Item], unacked: int -> Set[int] }
  // control plane -> worker: "hello_ok" (stored, live) | "ack" (ids) | "nack" | "cancel"
  type Reply = { tag: str, s: int, ids: Set[int], reason: str, stored: int -> Set[int], live: Set[int] }
  // connection phase: down | hello (hello sent) | sync (hello_ok being applied) | ready
  type Conn = { phase: str, stored: int -> Set[int], live: Set[int], todo: Set[int] }
  type WorkerDb = { sess: int -> WSess, outbox: int -> List[Item] }
  type Daemon = { up: bool, conn: Conn, pumps: int -> Pump, blocked: Set[int], reconciled: Set[int] }
  type Net = { toCp: List[Frame], toW: List[Reply] }
  // control.db: events rows (arrival order), sessions.status, lease of the session
  // lease: live | expired (unreleased, past expiresAt) | swept (released expired) | cancelled | settled (released
  // by the result)
  type ControlDb = { events: int -> List[Item], status: int -> str, lease: int -> str }
  type Budget = { disc: int, crash: int, loss: int, lease: int }
  // ghosts: no code state holds them
  type Ghost = {
    enqueued: int -> List[Item],     // every item ever inserted into the outbox (outbox.ts:133), in order
    leaseLostEver: int -> bool,      // the control plane's lease was once not live (expired or released, not by the result)
    lostAcked: int -> Set[int],      // ids named by an ack reply lost in transit
    resentAfterLostAck: int -> bool, // the control plane received an already stored item after its ack was lost
    connections: int,                // connections opened
    cancelRecv: int -> bool,         // the worker handled a cancel frame for the session (transport.ts:471-474)
    sentAfterCancel: int -> bool,    // a session_events frame of the session was sent after that
    // the worker processed a control-plane message saying the lease is gone while the session's result was not
    // stored: a hello_ok without the lease whose stored ids leave the session unclosed, or any lease-loss message
    // (cancel, nack, failed renew, hello_ok without the lease) for a session with no result queued
    notStoredConfirmed: int -> bool,
    // the lease-loss interrupt (leaseLost, transport.ts:164-178 with 180-183; hello_ok without the lease,
    // transport.ts:282-291): ids of the outbox rows it deleted, and whether the control plane's lease had been
    // lost (leaseLostEver) when it ran
    interruptDropped: int -> Set[int],
    interruptAfterLoss: int -> bool,
  }

  // ---- state
  var w: WorkerDb
  var d: Daemon
  var net: Net
  var cp: ControlDb
  var env: Budget
  var g: Ghost

  // ---- observable views read by the properties
  val workerSessions: int -> WSess = w.sess
  val outboxItems: int -> List[Item] = w.outbox
  val enqueuedItems: int -> List[Item] = g.enqueued
  val cpEvents: int -> List[Item] = cp.events
  val cpLease: int -> str = cp.lease
  val leaseLostEver: int -> bool = g.leaseLostEver
  val resentAfterLostAck: int -> bool = g.resentAfterLostAck
  val framesToCp: List[Frame] = net.toCp
  val connections: int = g.connections
  val cancelReceived: int -> bool = g.cancelRecv
  val sentAfterCancel: int -> bool = g.sentAfterCancel
  val notStoredConfirmed: int -> bool = g.notStoredConfirmed
  val interruptDropped: int -> Set[int] = g.interruptDropped
  val interruptAfterLoss: int -> bool = g.interruptAfterLoss

  // ---- functional layer
  pure val FINAL: Set[str] = Set("closed", "interrupted")
  pure val DOWN: Conn = { phase: "down", stored: Map(), live: Set(), todo: Set() }
  pure val NO_NET: Net = { toCp: List(), toW: List() }
  pure def isFinal(ws: WSess): bool = FINAL.contains(ws.state)
  pure def min(a: int, b: int): int = if (a < b) a else b
  pure def ackReply(s: int, ids: Set[int]): Reply =
    { tag: "ack", s: s, ids: ids, reason: "", stored: Map(), live: Set() }
  pure def nackReply(s: int, reason: str): Reply =
    { tag: "nack", s: s, ids: Set(), reason: reason, stored: Map(), live: Set() }
  pure def cancelReply(s: int): Reply = { tag: "cancel", s: s, ids: Set(), reason: "", stored: Map(), live: Set() }

  // the ids of a list of items
  pure def idsOf(l: List[Item]): Set[int] = l.foldl(Set(), (acc, i) => acc.union(Set(i.id)))
  // some item of `l` carries id `x`
  pure def hasId(l: List[Item], x: int): bool = l.select(i => i.id == x).length() > 0
  pure def hasResult(items: List[Item]): bool = items.select(i => i.typ == "result").length() > 0

  // the ids named by the ack replies for `s` among `replies`
  pure def droppedAckIds(replies: List[Reply], s: int, old: Set[int]): Set[int] =
    replies.foldl(old, (m, r) => if (r.tag == "ack" and r.s == s) m.union(r.ids) else m)
  pure def recordLostAcks(gh: Ghost, replies: List[Reply]): Ghost =
    { ...gh, lostAcked: gh.lostAcked.keys().mapBy(s => droppedAckIds(replies, s, gh.lostAcked.get(s))) }
  pure def confirmIf(gh: Ghost, s: int, c: bool): Ghost =
    if (c) { ...gh, notStoredConfirmed: gh.notStoredConfirmed.set(s, true) } else gh
  // the lease-loss interrupt of `s` deletes the rows `ob`
  pure def recordLossInterrupt(gh: Ghost, s: int, ob: List[Item]): Ghost =
    { ...gh, interruptDropped: gh.interruptDropped.set(s, idsOf(ob)),
             interruptAfterLoss: gh.interruptAfterLoss.set(s, gh.leaseLostEver.get(s)) }

  // the worker deletes exactly the outbox rows whose ids are in `ids`; a queued result among them closes the row
  pure def ackSess(ws: WSess, ob: List[Item], ids: Set[int]): WSess =
    if (not(isFinal(ws)) and ob.select(i => ids.contains(i.id) and i.typ == "result").length() > 0)
      { ...ws, state: "closed" }
    else ws
  pure def ackOutbox(ob: List[Item], ids: Set[int]): List[Item] = ob.select(i => not(ids.contains(i.id)))

  // session_events: the batch's items, in batch order, whose id is not stored yet and not taken earlier in the
  // frame, cut after the first result item taken
  pure def newItems(items: List[Item], stored: List[Item]): List[Item] =
    items.foldl({ out: List(), stop: false }, (acc, e) =>
      if (acc.stop or hasId(stored, e.id) or hasId(acc.out, e.id)) acc
      else { out: acc.out.append(e), stop: e.typ == "result" }
    ).out

  // ---- init
  action init = all {
    w' = { sess: SESSIONS.mapBy(_ => { state: "running" }), outbox: SESSIONS.mapBy(_ => List()) },
    d' = { up: true, conn: DOWN, pumps: SESSIONS.mapBy(_ => { sent: Set() }), blocked: Set(), reconciled: Set() },
    net' = NO_NET,
    cp' = { events: SESSIONS.mapBy(_ => List()), status: SESSIONS.mapBy(_ => "running"),
            lease: SESSIONS.mapBy(_ => "live") },
    env' = { disc: DISCONNECTS, crash: CRASHES, loss: LOSSES, lease: LEASE_EVENTS },
    g' = { enqueued: SESSIONS.mapBy(_ => List()), leaseLostEver: SESSIONS.mapBy(_ => false),
           lostAcked: SESSIONS.mapBy(_ => Set()), resentAfterLostAck: SESSIONS.mapBy(_ => false), connections: 0,
           cancelRecv: SESSIONS.mapBy(_ => false), sentAfterCancel: SESSIONS.mapBy(_ => false),
           notStoredConfirmed: SESSIONS.mapBy(_ => false), interruptDropped: SESSIONS.mapBy(_ => Set()),
           interruptAfterLoss: SESSIONS.mapBy(_ => false) },
  }

  // ---- shared effects

  // interrupt (outbox.ts:187-199 with transport.ts:180-183): state interrupted and outbox dropped, one transaction
  action interruptWith(s: int, rest: List[Reply], gg: Ghost): bool = all {
    w' = { sess: w.sess.setBy(s, ws => { ...ws, state: "interrupted" }), outbox: w.outbox.set(s, List()) },
    d' = d,
    net' = { ...net, toW: rest },
    g' = gg,
  }

  // the connection ends: in-flight frames and replies are lost; per-connection memory is cleared
  action closeConn(dd: Daemon, ww: WorkerDb, gg: Ghost): bool = all {
    w' = ww,
    d' = { ...dd, conn: DOWN, blocked: Set() },
    net' = NO_NET,
    g' = recordLostAcks(gg, net.toW),
  }

  // leaseLost (transport.ts:164-178), applied with the remaining replies `rest`; `gg` carries the caller's ghost
  // updates. Without a queued result the lease-loss message is the confirmation (nothing to store).
  action leaseLost(s: int, rest: List[Reply], gg: Ghost): bool = {
    val ws = w.sess.get(s)
    val gc = confirmIf(gg, s, not(isFinal(ws)) and ws.state == "running")
    if (isFinal(ws)) {
      all { w' = w, d' = d, net' = { ...net, toW: rest }, g' = gc }
    } else if (ws.state == "running") {
      interruptWith(s, rest, recordLossInterrupt(gc, s, w.outbox.get(s)))
    } else if (d.reconciled.contains(s)) {
      all { w' = w, d' = { ...d, blocked: d.blocked.union(Set(s)) }, net' = { ...net, toW: rest }, g' = gc }
    } else {
      closeConn({ ...d, reconciled: d.reconciled.union(Set(s)) }, w, gc)
    }
  }

  // ---- worker engine actions

  // enqueueIn (outbox.ts:97-139), called by the tail (U2a): one item with a new event id
  action engine_enqueue(s: int): bool = {
    val ws = w.sess.get(s)
    val free = EVENT_IDS.filter(x => not(hasId(g.enqueued.get(s), x)))
    all {
      d.up, ws.state == "running", free != Set(),
      nondet id = free.oneOf()
      nondet pay = PAYLOADS.oneOf()
      val it = { id: id, typ: "event", pay: pay }
      all {
        w' = { sess: w.sess, outbox: w.outbox.setBy(s, ob => ob.append(it)) },
        g' = { ...g, enqueued: g.enqueued.setBy(s, l => l.append(it)) },
      },
      d' = d, net' = net, cp' = cp, env' = env,
    }
  }

  // enqueueResult (outbox.ts:153-161): the result item and state settled in one transaction
  action engine_enqueueResult(s: int): bool = {
    val ws = w.sess.get(s)
    val free = EVENT_IDS.filter(x => not(hasId(g.enqueued.get(s), x)))
    all {
      d.up, ws.state == "running", free != Set(),
      nondet id = free.oneOf()
      nondet pay = PAYLOADS.oneOf()
      val it = { id: id, typ: "result", pay: pay }
      all {
        w' = { sess: w.sess.set(s, { state: "settled" }), outbox: w.outbox.setBy(s, ob => ob.append(it)) },
        g' = { ...g, enqueued: g.enqueued.setBy(s, l => l.append(it)) },
      },
      d' = d, net' = net, cp' = cp, env' = env,
    }
  }

  // connectOnce + onopen (transport.ts:483-550): a new socket and its hello, listing each session's
  // unacknowledged ids
  action engine_connect: bool = all {
    d.up, d.conn.phase == "down",
    d' = { ...d, conn: { ...DOWN, phase: "hello" } },
    net' = { toCp: List({ tag: "hello", s: 0, items: List(), unacked: SESSIONS.mapBy(s => idsOf(w.outbox.get(s))) }),
             toW: List() },
    g' = { ...g, connections: g.connections + 1 },
    w' = w, cp' = cp, env' = env,
  }

  // connect timer (transport.ts:523-526): hello_ok never arrives, the socket is closed and the loop reconnects.
  // Enabled once the hello or its reply is lost; a timer that fires early is a timing freedom, which
  // env_disconnect covers.
  action engine_connectTimeout: bool = all {
    d.up, d.conn.phase == "hello", net.toCp.length() == 0, net.toW.length() == 0,
    closeConn(d, w, g),
    cp' = cp, env' = env,
  }

  // a hello_ok on a ready connection is ignored (transport.ts:448)
  action engine_ignoreHelloOk: bool = all {
    d.up, d.conn.phase == "ready", net.toW.length() > 0, net.toW.head().tag == "hello_ok",
    net' = { ...net, toW: net.toW.tail() },
    w' = w, d' = d, cp' = cp, env' = env, g' = g,
  }

  // onHelloOk (transport.ts:259-265): the reply's stored ids and live leases, applied per live session below
  action engine_helloOk: bool = all {
    d.up, d.conn.phase == "hello", net.toW.length() > 0, net.toW.head().tag == "hello_ok",
    val r = net.toW.head()
    all {
      d' = { ...d, conn: { phase: "sync", stored: r.stored, live: r.live,
                           todo: SESSIONS.filter(s => not(isFinal(w.sess.get(s)))) } },
      net' = { ...net, toW: net.toW.tail() },
    },
    w' = w, cp' = cp, env' = env, g' = g,
  }

  // onHelloOk per live session (transport.ts:282-291): delete exactly the stored ids (a queued result among them
  // closes the session; one transaction), then interrupt the session if its lease is not live (another
  // transaction). The ghost records the confirmation the reply carries: lease not live and the session left
  // unclosed by the stored ids (or no result queued).
  action engine_syncSession(s: int): bool = all {
    d.up, d.conn.phase == "sync", d.conn.todo.contains(s),
    val ws = w.sess.get(s)
    val st = d.conn.stored.get(s)
    val acked = ackSess(ws, w.outbox.get(s), st)
    val ob = ackOutbox(w.outbox.get(s), st)
    val saysNotStored = not(isFinal(ws)) and not(d.conn.live.contains(s)) and acked.state != "closed"
    val lost = not(isFinal(acked)) and not(d.conn.live.contains(s))
    all {
      w' = { sess: w.sess.set(s, if (lost) { ...acked, state: "interrupted" } else acked),
             outbox: w.outbox.set(s, if (lost) List() else ob) },
      d' = { ...d, conn: { ...d.conn, todo: d.conn.todo.exclude(Set(s)) } },
      g' = if (lost) recordLossInterrupt(confirmIf(g, s, saysNotStored), s, ob) else confirmIf(g, s, saysNotStored),
    },
    net' = net, cp' = cp, env' = env,
  }

  // onHelloOk end (transport.ts:297-306): ready; each pump starts with nothing sent, so every unacknowledged item
  // is sent again in outbox order
  action engine_syncDone: bool = all {
    d.up, d.conn.phase == "sync", d.conn.todo == Set(),
    d' = { ...d, conn: { ...d.conn, phase: "ready" }, pumps: SESSIONS.mapBy(_ => { sent: Set() }), blocked: Set() },
    w' = w, net' = net, cp' = cp, env' = env, g' = g,
  }

  // pumpSession (transport.ts:352-387): one session_events batch of the next outbox rows not sent on this
  // connection, in outbox order. A closed session still sends rows left unacknowledged (a lost ack).
  action engine_send(s: int): bool = {
    val ws = w.sess.get(s)
    val p = d.pumps.get(s)
    val ob = w.outbox.get(s)
    val room = MAX_INFLIGHT - ob.select(i => p.sent.contains(i.id)).length()
    val page = ob.select(i => not(p.sent.contains(i.id)))
    all {
      d.up, d.conn.phase == "ready", not(d.blocked.contains(s)), ws.state != "interrupted",
      room > 0, page.length() > 0,
      net.toCp.length() + net.toW.length() < CHAN_CAP,
      nondet k = 1.to(min(BATCH, min(room, page.length()))).oneOf()
      val items = page.slice(0, k)
      all {
        net' = { ...net, toCp: net.toCp.append({ tag: "events", s: s, items: items, unacked: Map() }) },
        d' = { ...d, pumps: d.pumps.set(s, { sent: p.sent.union(idsOf(items)) }) },
        g' = { ...g, sentAfterCancel: g.sentAfterCancel.set(s, g.sentAfterCancel.get(s) or g.cancelRecv.get(s)) },
      },
      w' = w, cp' = cp, env' = env,
    }
  }

  // housekeeping stall rule (transport.ts:396-407): no ack progress, send every unacknowledged row again. Its guard
  // reads the wall clock (stallMs); without a steady clock it may fire whenever sent rows are unacknowledged.
  action engine_stall(s: int): bool = {
    val p = d.pumps.get(s)
    all {
      d.up, d.conn.phase == "ready", w.outbox.get(s).select(i => p.sent.contains(i.id)).length() > 0,
      d' = { ...d, pumps: d.pumps.set(s, { sent: Set() }) },
      w' = { sess: w.sess.setBy(s, x => if (isFinal(x)) x else { ...x, state: "interrupted" }),
             outbox: w.outbox.set(s, List()) },
      net' = net, cp' = cp, env' = env, g' = g,
    }
  }

  // onAck (transport.ts:411-421): delete exactly the acknowledged ids, then the pump forgets them
  action engine_ack: bool = all {
    d.up, d.conn.phase == "ready", net.toW.length() > 0, net.toW.head().tag == "ack",
    val r = net.toW.head()
    val ob = w.outbox.get(r.s)
    all {
      w' = { sess: w.sess.set(r.s, ackSess(w.sess.get(r.s), ob, r.ids)), outbox: w.outbox.set(r.s, ackOutbox(ob, r.ids)) },
      d' = { ...d, pumps: d.pumps.setBy(r.s, p => { sent: p.sent.exclude(r.ids) }) },
      net' = { ...net, toW: net.toW.tail() },
    },
    cp' = cp, env' = env, g' = g,
  }

  // onNack (transport.ts:423-424): stale_lease and lease_expired are lease loss
  action engine_nack: bool = all {
    d.up, d.conn.phase == "ready", net.toW.length() > 0, net.toW.head().tag == "nack",
    leaseLost(net.toW.head().s, net.toW.tail(), g),
    cp' = cp, env' = env,
  }

  // a renew reply stale_lease or lease_expired (transport.ts:316-319, only without a queued result,
  // transport.ts:315): leaseLost. Request and reply are one step here. A cancelled lease also answers stale_lease.
  action engine_leaseSignal(s: int): bool = {
    val ws = w.sess.get(s)
    all {
      d.up, d.conn.phase == "ready", not(isFinal(ws)), not(d.blocked.contains(s)),
      ws.state == "running", cp.lease.get(s) != "live",
      leaseLost(s, net.toW, g),
      cp' = cp, env' = env,
    }
  }

  // a cancel frame on a ready connection (transport.ts:471-474): leaseLost. Without a queued result the session is
  // interrupted at once; with one it is blocked and the worker reconnects once, so that the next hello_ok's stored
  // ids settle it: closed if the result is stored, interrupted if not (transport.ts:167-175, 282-291).
  action engine_cancel: bool = all {
    d.up, d.conn.phase == "ready", net.toW.length() > 0, net.toW.head().tag == "cancel",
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

  // the daemon starts again (main.ts); worker.db is kept, memory is not
  action engine_restart: bool = all {
    not(d.up),
    d' = { up: true, conn: DOWN, pumps: d.pumps, blocked: Set(), reconciled: Set() },
    w' = w, net' = net, cp' = cp, env' = env, g' = g,
  }

  // ---- control plane (environment, code behaviour)

  // hello (server.ts:230-273): for each listed session, which of its unacknowledged ids are stored; live leases
  action cp_hello: bool = all {
    net.toCp.length() > 0, net.toCp.head().tag == "hello",
    val f = net.toCp.head()
    net' = { toCp: net.toCp.tail(),
             toW: net.toW.append({ tag: "hello_ok", s: 0, ids: Set(), reason: "",
                                   stored: SESSIONS.mapBy(s => f.unacked.get(s).filter(x => hasId(cp.events.get(s), x))),
                                   live: SESSIONS.filter(s => cp.lease.get(s) == "live") }) },
    w' = w, d' = d, cp' = cp, env' = env, g' = g,
  }

  // session_events (server.ts:337-343, ingestEvents sessions.ts:71-119): one IMMEDIATE transaction, then the reply.
  // The ack names the frame's ids that are stored. A lease_expired refusal records the expiry (U1 C7c): the lease
  // is released expired, as the sweep would.
  action cp_ingest: bool = all {
    net.toCp.length() > 0, net.toCp.head().tag == "events",
    val f = net.toCp.head()
    val s = f.s
    val stored = cp.events.get(s)
    val fresh = newItems(f.items, stored)
    val lease = cp.lease.get(s)
    val replayed = f.items.select(i => hasId(stored, i.id) and g.lostAcked.get(s).contains(i.id)).length() > 0
    val g2 = { ...g, resentAfterLostAck: g.resentAfterLostAck.set(s, g.resentAfterLostAck.get(s) or replayed) }
    if (fresh.length() == 0) all {
      net' = { toCp: net.toCp.tail(), toW: net.toW.append(ackReply(s, idsOf(f.items.select(i => hasId(stored, i.id))))) },
      cp' = cp, g' = g2,
    }
    else if (lease != "live" or cp.status.get(s) != "running") all {
      net' = { toCp: net.toCp.tail(),
               toW: net.toW.append(nackReply(s, if (lease == "expired") "lease_expired" else "stale_lease")) },
      cp' = if (lease == "expired") { ...cp, lease: cp.lease.set(s, "swept"), status: cp.status.set(s, "interrupted") }
            else cp,
      g' = g2,
    }
    else {
      val stored2 = stored.concat(fresh)
      all {
        net' = { toCp: net.toCp.tail(),
                 toW: net.toW.append(ackReply(s, idsOf(f.items.select(i => hasId(stored2, i.id))))) },
        cp' = { events: cp.events.set(s, stored2),
                status: if (hasResult(fresh)) cp.status.set(s, "completed") else cp.status,
                lease: if (hasResult(fresh)) cp.lease.set(s, "settled") else cp.lease },
        g' = g2,
      }
    },
    w' = w, d' = d, env' = env,
  }

  // ---- environment: faults with a finite budget and no fairness

  // the socket closes (network, idle timeout, superseded, nirvanad restart): in-flight frames and replies are lost.
  // A worker frame lost in transit is this action: one connection delivers its frames in order or closes.
  action env_disconnect: bool = all {
    env.disc > 0, d.conn.phase != "down",
    closeConn(d, w, g),
    cp' = cp, env' = { ...env, disc: env.disc - 1 },
  }

  // the daemon process dies between two committed steps
  action env_crash: bool = all {
    env.crash > 0, d.up,
    closeConn({ ...d, up: false, reconciled: Set() }, w, g),
    cp' = cp, env' = { ...env, crash: env.crash - 1 },
  }

  // the next reply in flight is lost
  action env_lose: bool = all {
    env.loss > 0, net.toW.length() > 0,
    net' = { ...net, toW: net.toW.tail() },
    g' = recordLostAcks(g, List(net.toW.head())),
    env' = { ...env, loss: env.loss - 1 },
    w' = w, d' = d, cp' = cp,
  }

  // the next frame or reply in flight is delivered twice
  action env_repeat: bool = all {
    env.loss > 0,
    any {
      all { net.toCp.length() > 0, net' = { ...net, toCp: List(net.toCp.head()).concat(net.toCp) } },
      all { net.toW.length() > 0, net' = { ...net, toW: List(net.toW.head()).concat(net.toW) } },
    },
    env' = { ...env, loss: env.loss - 1 },
    w' = w, d' = d, cp' = cp, g' = g,
  }

  // the control plane's clock passes the lease's expiresAt (no steady wall clock: any time)
  action env_expire(s: int): bool = all {
    env.lease > 0, cp.lease.get(s) == "live",
    cp' = { ...cp, lease: cp.lease.set(s, "expired") },
    g' = { ...g, leaseLostEver: g.leaseLostEver.set(s, true) },
    env' = { ...env, lease: env.lease - 1 },
    w' = w, d' = d, net' = net,
  }

  // a backward clock step makes an expired, unreleased lease live again (C-S015)
  action env_revive(s: int): bool = all {
    env.lease > 0, cp.lease.get(s) == "expired",
    cp' = { ...cp, lease: cp.lease.set(s, "live") },
    env' = { ...env, lease: env.lease - 1 },
    w' = w, d' = d, net' = net, g' = g,
  }

  // sweep (tasks.ts:184-200): an expired lease released expired, the session interrupted
  action env_sweep(s: int): bool = all {
    env.lease > 0, cp.lease.get(s) == "expired",
    cp' = { ...cp, lease: cp.lease.set(s, "swept"), status: cp.status.set(s, "interrupted") },
    env' = { ...env, lease: env.lease - 1 },
    w' = w, d' = d, net' = net, g' = g,
  }

  // admin cancel (tasks.ts:153-172): the unreleased lease released cancelled, the session aborted; the cancel frame
  // goes to the worker's current connection once the control plane has handled its hello (server.ts:426-429)
  action env_cancel(s: int): bool = all {
    env.lease > 0, cp.lease.get(s) == "live" or cp.lease.get(s) == "expired",
    cp' = { ...cp, lease: cp.lease.set(s, "cancelled"), status: cp.status.set(s, "aborted") },
    g' = { ...g, leaseLostEver: g.leaseLostEver.set(s, true) },
    env' = { ...env, lease: env.lease - 1 },
    net' = if (d.conn.phase != "down" and net.toCp.select(f => f.tag == "hello").length() == 0)
             { ...net, toW: net.toW.append(cancelReply(s)) }
           else net,
    w' = w, d' = d,
  }

  // the legitimate idle step: the daemon waits for a timer or a frame
  action idle: bool = all { w' = w, d' = d, net' = net, cp' = cp, env' = env, g' = g }

  // Each per-session action is offered by step as "some session takes it" (argument-free, so that fairness can
  // name it; Veil's checker takes weakFair only of step's own disjuncts).
  action engine_enqueueAny = { nondet s = SESSIONS.oneOf() engine_enqueue(s) }
  action engine_enqueueResultAny = { nondet s = SESSIONS.oneOf() engine_enqueueResult(s) }
  action engine_syncAny = { nondet s = SESSIONS.oneOf() engine_syncSession(s) }
  action engine_sendAny = { nondet s = SESSIONS.oneOf() engine_send(s) }
  action engine_stallAny = { nondet s = SESSIONS.oneOf() engine_stall(s) }
  action engine_leaseSignalAny = { nondet s = SESSIONS.oneOf() engine_leaseSignal(s) }
  action env_leaseAny = {
    nondet s = SESSIONS.oneOf()
    any { env_expire(s), env_revive(s), env_sweep(s), env_cancel(s) }
  }

  action step = any {
    engine_enqueueAny, engine_enqueueResultAny, engine_syncAny, engine_sendAny, engine_stallAny,
    engine_leaseSignalAny, engine_connect, engine_helloOk, engine_syncDone, engine_ack, engine_nack,
    engine_cancel, engine_dropUnready,
    engine_restart, engine_connectTimeout, engine_ignoreHelloOk,
    cp_hello, cp_ingest,
    env_disconnect, env_crash, env_lose, env_repeat, env_leaseAny,
    idle,
  }

  // ---- fairness
  val vars = { w: w, d: d, net: net, cp: cp, env: env, g: g }
  // weak fairness of "some session takes it": with one session (the temporal instances) it is per-session.
  // the worker's own steps (enqueues excluded: they are U2a's input)
  temporal engineFair = all {
    engine_syncAny.weakFair(Set(vars)), engine_sendAny.weakFair(Set(vars)), engine_stallAny.weakFair(Set(vars)),
    engine_leaseSignalAny.weakFair(Set(vars)),
    engine_connect.weakFair(Set(vars)), engine_helloOk.weakFair(Set(vars)), engine_syncDone.weakFair(Set(vars)),
    engine_ack.weakFair(Set(vars)), engine_nack.weakFair(Set(vars)), engine_restart.weakFair(Set(vars)),
    engine_connectTimeout.weakFair(Set(vars)), engine_ignoreHelloOk.weakFair(Set(vars)),
    engine_cancel.weakFair(Set(vars)), engine_dropUnready.weakFair(Set(vars)),
  }
  // named control: messages are eventually delivered and the control plane handles them
  temporal deliveryFair = all {
    cp_hello.weakFair(Set(vars)), cp_ingest.weakFair(Set(vars)),
  }
}
