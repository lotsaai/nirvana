import { ServerFrame, isUuidV7, newId, type Json } from "@nirvana/protocol";
import { sessionDir, type Runner, type WorkspacedConfig } from "./config.ts";
import type { Outbox } from "./outbox.ts";
import { must } from "./must.ts";
import { FINAL_STATES, type SessionState } from "./schema.ts";
import type { SessionRow, SessionStore } from "./store.ts";

type Frame = { t: string } & { [key: string]: Json };

export type Timing = {
  backoffMinMs: number;
  backoffMaxMs: number;
  /** Connecting and getting `hello_ok` must take less than this. */
  connectTimeoutMs: number;
  heartbeatMs: number;
  /** No frame at all from the server for this long: reconnect. */
  watchdogMs: number;
  /** Events outstanding and `acked` not advanced for this long: rewind `sent` to `acked`. */
  stallMs: number;
  requestTimeoutMs: number;
  /** Lease renewal period; default a third of the server's lease TTL. */
  renewEveryMs: number | null;
  maxBatchEvents: number;
  maxBatchBytes: number;
  maxInFlight: number;
  /** Do not send while the socket has more than this buffered. */
  maxBufferedBytes: number;
};
export const DEFAULT_TIMING: Timing = {
  backoffMinMs: 250,
  backoffMaxMs: 10_000,
  connectTimeoutMs: 5000,
  heartbeatMs: 5000,
  watchdogMs: 15_000,
  stallMs: 5000,
  requestTimeoutMs: 10_000,
  renewEveryMs: null,
  maxBatchEvents: 100,
  maxBatchBytes: 512 * 1024,
  maxInFlight: 500,
  maxBufferedBytes: 4 * 1024 * 1024,
};

/** What the supervisor (PR4b) plugs in. */
export type TransportHooks = {
  /** A claim or an adoption created a row (state `claimed`): the supervisor takes it from here. */
  onSession?(row: SessionRow): void;
  /**
   * The session lost its lease before it had a result queued. The transport has already set it `interrupted` and
   * dropped its outbox (one transaction); this is the supervisor's cue to kill the process group. `row` is the
   * session as it was just before.
   */
  onInterrupt?(row: SessionRow, reason: string): void | Promise<void>;
  /**
   * A `hello_ok` was processed: every local session whose lease the control plane no longer holds has been interrupted.
   * The supervisor starts recovered work (a workspace, a child) only after the first one.
   */
  onReady?(): void;
};

/** The part of the WebSocket API the transport uses (tests wrap it to inject failures). */
export type SocketLike = {
  send(data: string): void;
  close(code?: number, reason?: string): void;
  readonly bufferedAmount: number;
  onopen: ((ev: Event) => void) | null;
  onmessage: ((ev: MessageEvent) => void) | null;
  onclose: ((ev: CloseEvent) => void) | null;
  onerror: ((ev: Event) => void) | null;
};

export type TransportOptions = {
  config: WorkspacedConfig;
  store: SessionStore;
  outbox: Outbox;
  hooks?: TransportHooks;
  timing?: Partial<Timing>;
  now?: () => number;
  random?: () => number;
  createSocket?: (url: string) => SocketLike;
  log?: (msg: string) => void;
};

/** Sessions the supervisor has prepared far enough for the control plane to hear about. */
const OPENABLE: readonly SessionState[] = ["spawning", "running", "settled"];
const LOST = new Set(["stale_lease", "lease_expired"]);

/**
 * `sent`: ids sent on this connection and not acknowledged since. `gen` counts reopens of the session. `fifo` holds
 * the generation each unanswered batch was sent in: the server answers every batch in order, so the head belongs to
 * the next ack or nack. A nack from an earlier generation is stale.
 */
type Pump = { sent: Set<string>; progressAt: number; gen: number; fifo: number[] };
type Pending = { resolve: (f: Frame) => void; reject: (e: Error) => void; timer: ReturnType<typeof setTimeout> };
type Conn = {
  ws: SocketLike;
  ready: boolean;
  lastFrameAt: number;
  pending: Map<string, Pending>;
  timers: ReturnType<typeof setInterval>[];
  connectTimer: ReturnType<typeof setTimeout> | null;
  leaseTtlMs: number;
  /** Per-connection state: cleared by reconnecting. */
  pumps: Map<string, Pump>;
  blocked: Set<string>;
  opening: Set<string>;
  reopened: Set<string>;
};

/**
 * The daemon's side of the WebSocket: reconnect loop, hello/hello_ok with the server's stored ids as truth, offer ->
 * claim -> journal, lease renewal, session_open before pumping, the outbox pump with batching, an in-flight cap and
 * the stall rule, and terminal reconciliation. Everything it learns is written to worker.db before it acts on it.
 */
export function createTransport(opts: TransportOptions) {
  const { config, store, outbox } = opts;
  const t: Timing = { ...DEFAULT_TIMING, ...opts.timing };
  const now = opts.now ?? Date.now;
  const random = opts.random ?? Math.random;
  const log = opts.log ?? ((m: string) => console.error(m));
  const createSocket = opts.createSocket ?? ((url: string): SocketLike => new WebSocket(url));
  const hooks = opts.hooks ?? {};

  let stopped = true;
  let conn: Conn | null = null;
  let wake: (() => void) | null = null;
  let loop: Promise<void> = Promise.resolve();
  let unsubscribe: (() => void) | null = null;
  /** Task ids with a claim in flight. */
  const claiming = new Set<string>();
  /** Terminal sessions that already forced one reconnect to be reconciled (never a reconnect loop). */
  const reconciled = new Set<string>();

  // ---- sending

  const rawSend = (c: Conn, text: string): boolean => {
    try {
      c.ws.send(text);
      return true;
    } catch {
      return false;
    }
  };
  const send = (c: Conn, frame: object) => rawSend(c, JSON.stringify(frame));

  function request(c: Conn, frame: { t: string } & { [key: string]: Json }): Promise<Frame> {
    const rid = newId();
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        c.pending.delete(rid);
        reject(new Error(`${frame.t} timed out`));
      }, t.requestTimeoutMs);
      c.pending.set(rid, { resolve, reject, timer });
      if (!send(c, { ...frame, rid })) {
        clearTimeout(timer);
        c.pending.delete(rid);
        reject(new Error("socket is closed"));
      }
    });
  }

  // ---- session decisions

  /** The lease is gone. Without a queued result the session is interrupted; with one, the next hello_ok decides. */
  function leaseLost(sessionId: string, reason: string): void {
    const row = store.get(sessionId);
    if (!row || FINAL_STATES.includes(row.state)) return;
    if (row.resultQueued) {
      // A stale reply could just mean the result was committed and its ack lost (the lease is released by it). Do not
      // act on it: stop sending, and reconnect once so hello_ok's stored ids settle it (closed, or interrupted).
      conn?.blocked.add(sessionId);
      if (!reconciled.has(sessionId)) {
        reconciled.add(sessionId);
        conn?.ws.close();
      }
      return;
    }
    interrupt(row.id, reason);
  }

  function interrupt(sessionId: string, reason: string): void {
    const before = outbox.interrupt(sessionId);
    if (!before) return;
    conn?.pumps.delete(sessionId);
    log(`session ${sessionId} interrupted: ${reason}`);
    try {
      Promise.resolve(hooks.onInterrupt?.(before, reason)).catch((e) => log(`onInterrupt: ${(e as Error).message}`));
    } catch (e) {
      log(`onInterrupt: ${(e as Error).message}`);
    }
  }

  /** The runner a task runs under here: the one it names if this worker runs it, the first configured one for `any` (or none named); null if it names one this worker does not run. */
  const runnerFor = (task: object): Runner | null => {
    const r = "runner" in task ? task.runner : undefined;
    if (r === "claude" || r === "pi") return config.runners.includes(r) ? r : null;
    return config.runners[0] ?? null;
  };

  function journal(lease: { leaseId: string; taskId: string; task: object; sessionId?: string | null }): void {
    // Never journal a substitute runner: the control plane rejects a session whose runner differs from the task's. There is
    // no release frame for a held lease, so it is neither journaled nor renewed and simply expires back to the queue.
    const runner = runnerFor(lease.task);
    if (runner === null) {
      log(
        `lease ${lease.leaseId}: task ${lease.taskId} needs runner ${String("runner" in lease.task ? lease.task.runner : undefined)}, which this worker does not run: left to expire`,
      );
      return;
    }
    const { row, created } = store.journalClaim({
      leaseId: lease.leaseId,
      taskId: lease.taskId,
      task: lease.task,
      runner,
      sessionId: lease.sessionId ?? null,
      opened: lease.sessionId != null,
      dirFor: (id) => sessionDir(config, id),
    });
    if (created) {
      log(`session ${row.id} claimed task ${row.taskId}`);
      hooks.onSession?.(row);
    }
  }

  // ---- offers and claims

  // Every unresolved session holds a slot, one with a queued result included: that keeps them all within the hello's id list.
  const freeSlots = () => config.slots - store.live().length - claiming.size;

  function onOffer(c: Conn, f: Frame): void {
    const taskId = f.task_id;
    const runner = f.runner;
    const tags = f.required_tags;
    if (typeof taskId !== "string" || !Array.isArray(tags)) return;
    const decline = (reason: string) => send(c, { t: "decline", task_id: taskId, reason });
    // A task that already has a local session keeps its workspace here; re-claiming into it is not supported.
    if (store.forTask(taskId).length > 0) return void decline("workspace retained by an earlier session on this worker");
    if (claiming.has(taskId)) return;
    if (runner !== "any" && !config.runners.some((r) => r === runner))
      return void decline(`runner ${runner} is not offered by this worker`);
    if (!tags.every((x) => typeof x === "string" && config.tags.includes(x))) return void decline("missing required tags");
    if (freeSlots() <= 0) return; // the server repeats an unclaimed offer
    claiming.add(taskId);
    request(c, { t: "claim", task_id: taskId })
      .then((r) => {
        if (!r.ok) return;
        // Journaled before anything else. A duplicate reply finds the row by its lease id and reuses it.
        if (!isUuidV7(r.lease_id) || r.task === null || typeof r.task !== "object") return;
        journal({ leaseId: r.lease_id, taskId, task: r.task });
      })
      .catch(() => {}) // the reply was lost: the committed lease is adopted from the next hello_ok
      .finally(() => {
        claiming.delete(taskId);
        if (conn === c) kickAll();
      });
  }

  // ---- hello_ok

  function onHelloOk(c: Conn, f: Frame): void {
    const parsed = ServerFrame.safeParse(f);
    if (!parsed.success || parsed.data.t !== "hello_ok") return void c.ws.close();
    const ok = parsed.data;
    const leases = ok.leases ?? [];
    const stored = ok.stored ?? {};
    c.leaseTtlMs = ok.lease_ttl_ms ?? 30_000;
    // 1. adopt every live lease with no local row (a claim reply that never reached us). A lease whose session the
    //    control plane already has is NOT adopted: only this daemon generates session ids and it journals a row before
    //    it ever sends session_open, so this can only happen if worker.db was lost. Its events were never in this
    //    outbox, so this worker cannot tell which ones the server holds. The lease is left to expire instead.
    for (const l of leases) {
      if (store.byLease(l.lease_id)) continue;
      if (l.session_id !== null) {
        log(`lease ${l.lease_id} has a nirvanad session this worker has no record of: not adopting it`);
        continue;
      }
      journal({ leaseId: l.lease_id, taskId: l.task_id, task: l.task });
    }
    // 2. the server's stored ids are the truth: delete exactly those rows in one transaction; a queued result among
    //    them closes the session. 3. a session whose lease is no longer live and whose result is not in is lost.
    const live = new Set(leases.map((l) => l.lease_id));
    for (const id of reported()) {
      const ids = stored[id];
      if (ids !== undefined) {
        if (!must(store.get(id), "the session").opened) store.update(id, { opened: true });
        outbox.ack(id, ids);
      }
      const after = must(store.get(id), "the session");
      if (FINAL_STATES.includes(after.state)) continue;
      if (!live.has(after.leaseId)) interrupt(after.id, "lease is no longer held");
    }
    try {
      hooks.onReady?.();
    } catch (e) {
      log(`onReady: ${(e as Error).message}`);
    }
    c.ready = true;
    if (c.connectTimer) clearTimeout(c.connectTimer);
    c.connectTimer = null;
    attempts = 0;
    const renewEvery = Math.max(20, t.renewEveryMs ?? Math.floor(c.leaseTtlMs / 3));
    // The lease may have less than one interval left (a reconnect after an outage): renew now, then periodically.
    renewAll(c);
    c.timers.push(setInterval(() => renewAll(c), renewEvery));
    c.timers.push(setInterval(() => housekeeping(c), Math.max(10, Math.floor(t.stallMs / 4))));
    kickAll();
  }

  // ---- renewal

  function renewAll(c: Conn): void {
    if (conn !== c || !c.ready) return;
    // A session with a queued result no longer renews: the result's own commit releases the lease.
    for (const s of store.live()) {
      if (s.resultQueued) continue;
      request(c, { t: "lease_renew", task_id: s.taskId, lease_id: s.leaseId })
        .then((r) => {
          const reason = typeof r.reason === "string" ? r.reason : "";
          if (!r.ok && (LOST.has(reason) || reason === "no_such_task")) leaseLost(s.id, reason);
        })
        .catch(() => {});
    }
  }

  // ---- opening and pumping

  function maybeOpen(c: Conn, s: SessionRow): void {
    if (s.opened || !OPENABLE.includes(s.state) || c.opening.has(s.id) || c.blocked.has(s.id)) return;
    c.opening.add(s.id);
    let later = false;
    request(c, {
      t: "session_open",
      session_id: s.id,
      task_id: s.taskId,
      lease_id: s.leaseId,
      runner: s.runner,
      workspace: s.workspace ?? null,
    })
      .then((r) => {
        if (r.ok) return void store.update(s.id, { opened: true });
        const reason = typeof r.reason === "string" ? r.reason : "";
        // `internal`: nirvanad's handler threw (control.db busy past busy_timeout) and decided nothing. Ask again
        // from the next housekeeping tick instead of holding the session until a reconnect that may never come.
        if (reason === "internal") {
          later = true;
          return void log(`session_open for ${s.id} failed: internal; asking again on the next tick`);
        }
        c.blocked.add(s.id);
        if (LOST.has(reason)) leaseLost(s.id, reason);
        else log(`session_open for ${s.id} refused: ${String(r.reason)}`);
      })
      .catch(() => {})
      .finally(() => {
        c.opening.delete(s.id);
        if (conn === c && !later) pumpSession(s.id);
      });
  }

  function pumpSession(sessionId: string): void {
    const c = conn;
    if (!c?.ready || c.blocked.has(sessionId)) return;
    const s = store.get(sessionId);
    // A closed session still sends the rows left unacknowledged (its ack was lost).
    if (!s || s.state === "interrupted") return;
    if (!s.opened) return void maybeOpen(c, s);
    let p = c.pumps.get(sessionId);
    if (!p) c.pumps.set(sessionId, (p = { sent: new Set(), progressAt: now(), gen: 0, fifo: [] }));
    for (;;) {
      const room = t.maxInFlight - p.sent.size;
      if (room <= 0 || c.ws.bufferedAmount > t.maxBufferedBytes) return;
      const sent = p.sent;
      // Rows in emit order; the ones already sent on this connection are skipped.
      const page = outbox.page(sessionId, sent.size + Math.min(t.maxBatchEvents, room)).filter((e) => !sent.has(e.id));
      if (page.length === 0) return;
      // The limit is on the frame as sent: UTF-8 bytes of the whole text (envelope and commas included).
      const head = `{"t":"session_events","session_id":"${sessionId}","lease_id":"${s.leaseId}","events":[`;
      const tailText = "]}";
      const encoded: string[] = [];
      let bytes = Buffer.byteLength(head) + tailText.length;
      for (const e of page) {
        const text = JSON.stringify(e);
        const add = Buffer.byteLength(text) + (encoded.length > 0 ? 1 : 0);
        if (encoded.length > 0 && bytes + add > t.maxBatchBytes) break; // an event fits one batch by the enqueue bound
        encoded.push(text);
        bytes += add;
      }
      const frame = head + encoded.join(",") + tailText;
      if (!rawSend(c, frame)) {
        p.sent.clear(); // a send that throws rewinds: whatever was lost is sent again
        p.fifo = [];
        return;
      }
      if (p.sent.size === 0) p.progressAt = now();
      p.fifo.push(p.gen);
      for (const e of page.slice(0, encoded.length)) p.sent.add(e.id);
    }
  }

  /** Every session the control plane must hear about: the live ones and any with rows left unacknowledged. */
  const reported = (): string[] => [...new Set([...store.live().map((s) => s.id), ...outbox.pending()])];

  const kickAll = () => {
    const c = conn;
    if (!c?.ready) return;
    for (const id of reported()) pumpSession(id);
  };

  /** Periodic: the stall rule, and a pump of everything (picks up what a full socket buffer held back). */
  function housekeeping(c: Conn): void {
    if (conn !== c || !c.ready) return;
    for (const [id, p] of c.pumps) {
      if (p.sent.size > 0 && now() - p.progressAt >= t.stallMs) {
        log(`stall: no ack progress for ${t.stallMs} ms on ${id}, sending ${p.sent.size} unacknowledged events again`);
        p.sent.clear();
        p.fifo = []; // whatever was in flight is written off
        p.progressAt = now();
      }
    }
    kickAll();
  }

  // ---- frames

  function onAck(c: Conn, sessionId: string, ids: string[]): void {
    outbox.ack(sessionId, ids);
    const p = c.pumps.get(sessionId);
    p?.fifo.shift();
    // Delete every acked id: `some` would stop at the first one and leave the rest counted as in flight.
    const moved = p ? ids.filter((id) => p.sent.delete(id)).length > 0 : false;
    if (p && moved) p.progressAt = now();
    pumpSession(sessionId);
  }

  function onNack(c: Conn, sessionId: string, reason: string): void {
    if (LOST.has(reason)) return void leaseLost(sessionId, reason);
    const p = c.pumps.get(sessionId);
    // A nack answering a batch sent before the last reopen says nothing about the reopened session.
    if (p && (p.fifo.shift() ?? p.gen) < p.gen) return;
    if (p) p.sent.clear();
    if (reason === "no_such_session" && !c.reopened.has(sessionId)) {
      c.reopened.add(sessionId); // the server lost the session: open it again (once per connection)
      if (p) p.gen++;
      store.update(sessionId, { opened: false });
      return void pumpSession(sessionId);
    }
    log(`nack ${reason} for ${sessionId}: holding it until the next connection`);
    c.blocked.add(sessionId);
  }

  function onFrame(c: Conn, raw: string | ArrayBuffer | Uint8Array | Blob): void {
    c.lastFrameAt = now();
    let f: Frame;
    try {
      f = JSON.parse(String(raw));
    } catch {
      return;
    }
    if (f === null || typeof f !== "object" || typeof f.t !== "string") return;
    if (f.t === "hello_ok") return c.ready ? undefined : onHelloOk(c, f);
    if (!c.ready) return;
    switch (f.t) {
      case "res":
      case "error": {
        const rid = typeof f.rid === "string" ? f.rid : undefined;
        const p = rid === undefined ? undefined : c.pending.get(rid);
        if (rid !== undefined && p) {
          clearTimeout(p.timer);
          c.pending.delete(rid);
          p.resolve(f.t === "res" ? f : { ...f, ok: false });
        }
        return;
      }
      case "ack":
        if (typeof f.session_id === "string" && Array.isArray(f.ids) && f.ids.every((id) => typeof id === "string"))
          onAck(
            c,
            f.session_id,
            f.ids.filter((id) => typeof id === "string"),
          );
        return;
      case "nack":
        if (typeof f.session_id === "string") onNack(c, f.session_id, String(f.reason));
        return;
      case "task_offer":
        if (isUuidV7(f.task_id) && Array.isArray(f.required_tags)) onOffer(c, f);
        return;
      case "cancel": {
        const s = typeof f.lease_id === "string" ? store.byLease(f.lease_id) : null;
        if (s) leaseLost(s.id, "cancelled");
        return;
      }
    }
  }

  // ---- connection loop

  let attempts = 0;

  function connectOnce(): Promise<void> {
    return new Promise((done) => {
      let c: Conn;
      try {
        const ws = createSocket(config.cpUrl);
        c = {
          ws,
          ready: false,
          lastFrameAt: now(),
          pending: new Map(),
          timers: [],
          connectTimer: null,
          leaseTtlMs: 30_000,
          pumps: new Map(),
          blocked: new Set(),
          opening: new Set(),
          reopened: new Set(),
        };
      } catch (e) {
        log(`connect: ${(e as Error).message}`);
        return done();
      }
      conn = c;
      let finished = false;
      const finish = () => {
        if (finished) return;
        finished = true;
        if (c.connectTimer) clearTimeout(c.connectTimer);
        for (const x of c.timers) clearInterval(x);
        for (const p of c.pending.values()) {
          clearTimeout(p.timer);
          p.reject(new Error("connection closed"));
        }
        c.pending.clear();
        if (conn === c) conn = null;
        try {
          c.ws.close();
        } catch {}
        done();
      };
      c.connectTimer = setTimeout(() => {
        log("connect timed out");
        finish();
      }, t.connectTimeoutMs);
      c.timers.push(
        setInterval(
          () => {
            if (c.ready) send(c, { t: "heartbeat" });
            if (now() - c.lastFrameAt > t.watchdogMs) {
              log(`no frame for ${t.watchdogMs} ms: reconnecting`);
              finish();
            }
          },
          Math.max(10, Math.min(t.heartbeatMs, Math.floor(t.watchdogMs / 3))),
        ),
      );
      c.ws.onopen = () => {
        send(c, {
          t: "hello",
          role: "worker",
          token: config.token,
          tags: config.tags,
          runners: config.runners,
          capacity: { slots: config.slots },
          version: config.version,
          sessions: reported().map((id) => ({ session_id: id, unacked: outbox.unacked(id) })),
        });
      };
      c.ws.onmessage = (ev) => {
        try {
          onFrame(c, ev.data);
        } catch (e) {
          log(`frame handler: ${(e as Error).message}`);
        }
      };
      c.ws.onclose = finish;
      c.ws.onerror = () => {}; // an error is always followed by close
    });
  }

  const sleep = (ms: number) =>
    new Promise<void>((r) => {
      const timer = setTimeout(r, ms);
      wake = () => {
        clearTimeout(timer);
        r();
      };
    });

  async function run(): Promise<void> {
    while (!stopped) {
      await connectOnce();
      if (stopped) return;
      const base = Math.min(t.backoffMaxMs, t.backoffMinMs * 2 ** Math.min(attempts, 20));
      attempts++;
      await sleep(Math.round(base * (0.5 + random() / 2)));
    }
  }

  return {
    start(): void {
      if (!stopped) return;
      stopped = false;
      unsubscribe = outbox.onEnqueue((id) => pumpSession(id));
      loop = run();
    },
    async stop(): Promise<void> {
      stopped = true;
      unsubscribe?.();
      wake?.();
      const c = conn;
      if (c) {
        try {
          c.ws.close();
        } catch {}
      }
      await Promise.race([loop, new Promise((r) => setTimeout(r, 1000))]);
    },
    /** Something changed for a session (its state, workspace or a new event): open it if needed and send what is queued. */
    kick(sessionId?: string): void {
      if (sessionId === undefined) kickAll();
      else pumpSession(sessionId);
    },
    /** True between a processed `hello_ok` and the connection's end. */
    isReady: () => conn?.ready === true,
    /** Close the current socket (the loop reconnects). */
    reconnect: () => void conn?.ws.close(),
  };
}
export type Transport = ReturnType<typeof createTransport>;
