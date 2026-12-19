// S4-U08: S4-U07's campaigns over the fixed model (session_open modelled): every campaign also takes the session_open
// steps (engine_openAny, cp_open, engine_openRes, engine_openTimeoutAny), and three campaigns are new: openError
// (nirvanad's internal reply to session_open, F01's branch), openLost (a loss while a session_open is in flight: the
// request timer) and openRefused (the lease expires before the session is opened: a refused session_open).
// Trace generation for the directed replay campaigns of unit S4-U07 (not a model change). The random walk of the
// model's `step` on instance1 reaches several code branches rarely or never (S5-U03 R1: W_ResendAfterLostAck 0/400,
// O_blockedOnReady 0/400, renew only on a cancelled lease, nack only stale_lease, no reconnect after a close). Each
// action below takes some of the disjuncts of the model's `step`, some with an extra guard, with the constants of the
// named instance: every step is a step of the model's `step`, so every trace is a trace of the model. Nothing here is
// used by a property verdict.
//
// Module `campaign`: the constants of instance1.qnt. Module `campaignLease3`: the constants of controlLease3.qnt
// (instance1 with LEASE_EVENTS 3: the blocked-only branch needs a loss, a revive and a second loss).
module campaign {
  import props(
    SESSIONS = Set(1), EVENT_IDS = Set(1, 2), PAYLOADS = Set(0, 1), BATCH = 2, MAX_INFLIGHT = 2, CHAN_CAP = 3,
    DISCONNECTS = 1, CRASHES = 1, LOSSES = 1, LEASE_EVENTS = 2
  ).* from "./props"

  // the worker and the control plane without environment events
  action quiet = any {
    engine_enqueueAny, engine_enqueueResultAny, engine_syncAckAny, engine_syncCheckAny, engine_sendAny,
    engine_pumpEndAny, engine_stallAny, engine_tick, engine_connect, engine_helloOk, engine_syncDone, engine_ack,
    engine_nack, engine_cancel, engine_dropUnready, engine_ignoreHelloOk, engine_ignoreError, cp_hello, cp_ingest,
    idle, engine_openAny, cp_open, engine_openRes, engine_openTimeoutAny,
  }

  // F01: nirvanad answers a session_open internal (control.db busy); the session is asked again
  action openErrorStep = any { quiet, env_openError }

  // the one loss while a session_open is in flight (the request or its reply): the request timer ends it
  action openLostStep = any { quiet, all { SESSIONS.exists(s => d.opening.contains(s)), env_lose } }

  // the lease expires on a ready connection before the session is opened: session_open refused (lease_expired)
  action openRefusedStep = any {
    quiet,
    { nondet s = SESSIONS.oneOf() all { d.conn.phase == "ready", not(w.sess.get(s).opened), env_expire(s) } },
  }

  // W_ResendAfterLostAck: the one loss is an ack reply (nothing in flight to the control plane, so env_lose can only
  // take the reply); the stall rewind then sends the stored items again
  action lostAckStep = any {
    quiet,
    all { net.toCp.length() == 0, net.toW.length() > 0, net.toW.head().tag == "ack", env_lose },
  }

  // a renew and an ingest of an expired lease: the only lease event is an expiry on a ready connection
  action expiredStep = any {
    quiet,
    engine_leaseSignalAny,
    { nondet s = SESSIONS.oneOf() all { d.conn.phase == "ready", env_expire(s) } },
  }

  // a reconnect after the session closed: the one disconnect comes once every session is closed
  action closedStep = any {
    quiet,
    all { SESSIONS.forall(s => w.sess.get(s).state == "closed"), env_disconnect },
  }

  // a pump's send that throws, then the stall resend
  action sendThrowsStep = any { quiet, env_sendThrowsAny }

  // nirvanad's ingest error, then the stall resend
  action ingestErrorStep = any { quiet, env_ingestError }

  // S8-U01 (regression package; trace generation only, not a model change): the frames around hello_ok, which the
  // random walk reaches rarely (S4-U10's run: engine_dropUnready in 1 of 760 traces). nirvanad has handled the hello,
  // a cancel goes behind hello_ok, and the one loss takes hello_ok (the cancel then arrives before hello_ok and is
  // dropped, transport.ts:449) or repeats it (the second hello_ok is ignored); a cancel on a ready connection is
  // engine_cancel. While that loss is unspent, the worker does not take hello_ok.
  action helloRaceStep = any {
    all { not(d.conn.phase == "hello" and net.cpReady and env.loss > 0), quiet },
    { nondet s = SESSIONS.oneOf() all { net.cpReady, d.conn.phase == "hello" or d.conn.phase == "ready", env_cancel(s) } },
    all { d.conn.phase == "hello", net.toW.length() > 0, net.toW.head().tag == "hello_ok", any { env_lose, env_repeat } },
  }
}

module campaignLease3 {
  import props(
    SESSIONS = Set(1), EVENT_IDS = Set(1, 2), PAYLOADS = Set(0, 1), BATCH = 2, MAX_INFLIGHT = 2, CHAN_CAP = 3,
    DISCONNECTS = 1, CRASHES = 1, LOSSES = 1, LEASE_EVENTS = 3
  ).* from "./props"

  // O_blockedOnReady: the result is queued and in flight when the lease expires (nack lease_expired: the reconcile
  // close), revives while the worker is disconnected, and expires again (nack: blocked only). Only the result is
  // enqueued, it is not ingested while the lease is live, and a hello is handled only while the lease is live.
  action blockedStep = any {
    engine_enqueueResultAny, engine_syncAckAny, engine_syncCheckAny, engine_sendAny, engine_pumpEndAny,
    engine_connect, engine_helloOk, engine_syncDone, engine_ack, engine_nack, engine_dropUnready,
    engine_ignoreHelloOk, engine_ignoreError, idle, engine_openAny, engine_openRes, engine_openTimeoutAny,
    all { SESSIONS.forall(s => cp.lease.get(s) == "live"), cp_open },
    all { SESSIONS.forall(s => cp.lease.get(s) == "live"), cp_hello },
    all { net.toCp.length() > 0, net.toCp.head().tag == "events",
          not(hasResult(net.toCp.head().items)) or cp.lease.get(net.toCp.head().s) != "live", cp_ingest },
    { nondet s = SESSIONS.oneOf()
      all { w.sess.get(s).resultQueued, net.toCp.select(f => f.tag == "events").length() > 0, env_expire(s) } },
    { nondet s = SESSIONS.oneOf() all { d.conn.phase == "down", env_revive(s) } },
  }
}
