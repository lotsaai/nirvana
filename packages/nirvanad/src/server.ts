import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import type { ServerWebSocket } from "bun";
import { and, asc, count, eq, isNull } from "drizzle-orm";
import { leases, tasks, workers } from "@nirvana/db";
import {
  ADMIN_FRAME_TYPES,
  AdminFrame,
  CLOSE,
  HelloFrame,
  MAX_FRAME_BYTES,
  MAX_TOKEN_CHARS,
  WORKER_FRAME_TYPES,
  WorkerFrame,
  isUuidV7,
  newId,
  type Json,
} from "@nirvana/protocol";
import {
  cancel,
  claim,
  createTask,
  storedFor,
  getSession,
  getTask,
  ingestEvents,
  liveLeasesFor,
  listTasks,
  openSession,
  readTranscript,
  renew,
  sessionForTask,
  sweep,
} from "./index.ts";
import { must } from "./must.ts";
import type { Clock, Db, Fail } from "./types.ts";

export type ServerOptions = {
  db: Db;
  /** The admin token. Required: there is no unauthenticated mode. */
  adminToken: string;
  /** 0 picks a free port. The server always binds 127.0.0.1. */
  port?: number;
  now?: Clock;
  leaseTtlMs?: number;
  /** A connection must send `hello` within this long or it is closed (4401). */
  authTimeoutMs?: number;
  /** An unclaimed offer is repeated after this long. */
  offerRepeatMs?: number;
  /** Sweep + dispatch cadence; 0 disables the timer (tests call `tick()`). */
  sweepIntervalMs?: number;
  maxAttempts?: number;
  log?: (msg: string) => void;
  /** Test seam: return true to make a frame count as dropped by the socket (as Bun does past its backpressure limit). */
  dropFrame?: (frame: { t: string }) => boolean;
};

type Task = typeof tasks.$inferSelect;
/** A frame the server sends: a type tag plus JSON fields. */
type OutFrame = { t: string; [k: string]: Json | undefined };
/** `sent`: the id of the last event sent to this follower, null before the first. */
type Follower = { conn: Conn; sessionId: string; sent: string | null };
type Conn = {
  role: "pending" | "admin" | "worker";
  workerId?: string;
  ws?: ServerWebSocket<Conn>;
  authTimer?: ReturnType<typeof setTimeout>;
  followers: Set<Follower>;
};

const sha256 = (s: string) => createHash("sha256").update(s).digest();
const sha256hex = (s: string) => sha256(s).toString("hex");
const MAX_BUFFERED = 16 * 1024 * 1024; // a follower further behind than this is closed (4413) and re-follows after its last event id

/** The wire view of a task: what a worker needs to run it. */
export const taskSpec = (t: Task) => ({
  id: t.id,
  title: t.title,
  prompt: t.prompt,
  repo: t.repo,
  base_ref: t.baseRef,
  runner: t.runner,
  required_tags: t.requiredTags,
  limits: t.limits,
});
const taskView = (t: Task) => ({
  ...taskSpec(t),
  status: t.status,
  attempts: t.attempts,
  created_at: t.createdAt,
  updated_at: t.updatedAt,
});
const leaseView = (l: typeof leases.$inferSelect) => ({
  id: l.id,
  task_id: l.taskId,
  worker_id: l.workerId,
  expires_at: l.expiresAt,
  released_at: l.releasedAt,
  release_reason: l.releaseReason,
  placement_reason: l.placementReason,
  created_at: l.createdAt,
});

export function createControlServer(opts: ServerOptions) {
  if (!opts.adminToken) throw new Error("adminToken is required");
  if (opts.adminToken.length > MAX_TOKEN_CHARS) {
    throw new Error(`adminToken is longer than ${MAX_TOKEN_CHARS} characters; no hello could carry it`);
  }
  const { db } = opts;
  const now: Clock = opts.now ?? Date.now;
  const maxAttempts = opts.maxAttempts ?? 3;
  /** Record every lease dead by the clock before a read or an offer, so neither reports a dead lease as live. */
  const expire = () => sweep(db, { now, maxAttempts });
  const leaseTtlMs = opts.leaseTtlMs ?? 30_000;
  const offerRepeatMs = opts.offerRepeatMs ?? 10_000;
  const log = opts.log ?? ((m: string) => console.error(m));
  const adminDigest = sha256(opts.adminToken);

  /** The current socket of each worker. Only it may send worker frames or change the worker's presence. */
  const current = new Map<string, Conn>();
  const followers = new Map<string, Set<Follower>>();
  /** `${taskId}\n${workerId}` -> time of the last offer. */
  const offered = new Map<string, number>();
  /** Declines live here only: lost on restart, after which the worker simply declines again. */
  const declines = new Map<string, Map<string, string>>();
  const conns = new Set<Conn>();

  const send = (c: Conn, frame: OutFrame): number => (opts.dropFrame?.(frame) ? 0 : (c.ws?.send(JSON.stringify(frame)) ?? 0));
  /**
   * A reply the socket dropped (Bun returns 0 past its backpressure limit) would leave the client waiting forever, so
   * the connection is closed instead; the client's pending requests then reject and it reconnects and retries.
   */
  const reply = (c: Conn, frame: OutFrame): number => {
    const n = send(c, frame);
    if (n === 0) c.ws?.close(CLOSE.SLOW, "backpressure");
    return n;
  };
  const res = (c: Conn, rid: string, fields: { [k: string]: Json | undefined } = {}) => reply(c, { t: "res", rid, ok: true, ...fields });
  const fail = (c: Conn, rid: string, reason: string, detail?: string) =>
    reply(c, { t: "res", rid, ok: false, reason, ...(detail === undefined ? {} : { detail }) });
  const failOf = (c: Conn, rid: string, f: Fail) => fail(c, rid, f.reason, f.detail);

  // ---- followers

  /** Send every stored event after each follower's last one, and end followers whose session has settled. */
  function pump(sessionId: string): void {
    const set = followers.get(sessionId);
    if (!set?.size) return;
    const session = getSession(db, sessionId);
    for (const f of Array.from(set)) {
      const ws = must(f.conn.ws, "follower socket");
      let drained = false;
      for (;;) {
        const rows = readTranscript(db, { sessionId, afterId: f.sent, limit: 200 }) ?? [];
        let all = true;
        for (const e of rows) {
          if (ws.getBufferedAmount() > MAX_BUFFERED) {
            ws.close(CLOSE.SLOW, "slow follower");
            all = false;
            break;
          }
          if (send(f.conn, { t: "event", session_id: sessionId, id: e.id, ts: e.ts, type: e.type, payload: e.payload }) === 0) {
            all = false;
            break;
          }
          f.sent = e.id;
        }
        if (!all) break;
        if (rows.length < 200) {
          drained = true;
          break;
        }
      }
      if (session && session.status !== "running" && session.status !== "waiting" && drained) {
        reply(f.conn, { t: "follow_end", session_id: sessionId, reason: session.status });
        drop(f);
      }
    }
  }
  const pumpAll = () => [...followers.keys()].forEach(pump);
  function drop(f: Follower) {
    f.conn.followers.delete(f);
    const set = followers.get(f.sessionId);
    set?.delete(f);
    if (set && !set.size) followers.delete(f.sessionId);
  }

  // ---- dispatcher

  const declined = (taskId: string, workerId: string) => declines.get(taskId)?.has(workerId) ?? false;

  /**
   * Offer queued tasks to workers that can take them: tags and runner match, the pair was not declined, oldest first,
   * at most the worker's free slots. An offer is repeated only after `offerRepeatMs`. The worker decides (pull claim).
   */
  function dispatch(): void {
    expire();
    const t = now();
    const queued = db.select().from(tasks).where(eq(tasks.status, "queued")).orderBy(asc(tasks.createdAt), asc(tasks.id)).all();
    const queuedIds = new Set(queued.map((q) => q.id));
    for (const key of offered.keys()) if (!queuedIds.has(key.split("\n")[0] ?? key)) offered.delete(key);
    if (!queued.length) return;
    for (const [workerId, conn] of current) {
      const w = db.select().from(workers).where(eq(workers.id, workerId)).get();
      if (!w || w.status !== "online") continue;
      const used = must(
        db
          .select({ n: count() })
          .from(leases)
          .where(and(eq(leases.workerId, workerId), isNull(leases.releasedAt)))
          .get(),
        "lease count row",
      ).n;
      const free = w.capacity.slots - used;
      if (free <= 0) continue;
      const fits = queued.filter(
        (q) =>
          q.requiredTags.every((x) => w.tags.includes(x)) &&
          (q.runner === "any" ? w.runners.length > 0 : w.runners.includes(q.runner)) &&
          !declined(q.id, workerId),
      );
      for (const q of fits.slice(0, free)) {
        const key = `${q.id}\n${workerId}`;
        const last = offered.get(key);
        if (last !== undefined && t - last < offerRepeatMs) continue;
        if (send(conn, { t: "task_offer", task_id: q.id, title: q.title, runner: q.runner, required_tags: q.requiredTags }) !== 0) {
          offered.set(key, t);
        }
      }
    }
  }

  /** One sweeper step: expire dead leases (settling their sessions), end followers, offer work. */
  function tick(): void {
    try {
      expire();
      pumpAll();
      dispatch();
    } catch (e) {
      log(`sweeper: ${(e as Error).message}`);
    }
  }

  // ---- hello

  function hello(c: Conn, raw: Json): void {
    const ws = must(c.ws, "hello socket");
    const p = HelloFrame.safeParse(raw);
    if (!p.success) return void ws.close(CLOSE.AUTH, "auth");
    const h = p.data;
    if (h.role === "admin") {
      if (!timingSafeEqual(sha256(h.token), adminDigest)) return void ws.close(CLOSE.AUTH, "auth");
      c.role = "admin";
      clearTimeout(c.authTimer);
      send(c, { t: "hello_ok", role: "admin" });
      return;
    }
    const w = db
      .select()
      .from(workers)
      .where(eq(workers.tokenHash, sha256hex(h.token)))
      .get();
    if (!w) return void ws.close(CLOSE.AUTH, "auth");
    c.role = "worker";
    c.workerId = w.id;
    clearTimeout(c.authTimer);
    // A new authenticated hello supersedes the worker's older socket; the older one's close is then ignored.
    const old = current.get(w.id);
    current.set(w.id, c);
    old?.ws?.close(CLOSE.SUPERSEDED, "superseded");
    const t = now();
    db.update(workers)
      .set({ tags: h.tags, runners: h.runners, capacity: h.capacity, version: h.version, status: "online", lastSeenAt: t })
      .where(eq(workers.id, w.id))
      .run();
    send(c, {
      t: "hello_ok",
      role: "worker",
      worker_id: w.id,
      lease_ttl_ms: leaseTtlMs,
      stored: storedFor(db, { workerId: w.id, sessions: h.sessions }),
      leases: liveLeasesFor(db, { workerId: w.id, now }).map((l) => ({
        lease_id: l.leaseId,
        task_id: l.task.id,
        session_id: l.sessionId,
        expires_at: l.expiresAt,
        task: taskSpec(l.task),
      })),
    });
    dispatch();
  }

  // ---- frame parsing shared by both roles

  const issue = (e: { issues: { path: PropertyKey[]; message: string }[] }) =>
    e.issues
      .slice(0, 1)
      .map((i) => `${i.path.join(".") || "frame"}: ${i.message}`)
      .join("")
      .slice(0, 300);

  /** A field of a parsed frame, or undefined when the frame is not an object. */
  const fieldOf = (raw: Json, key: string): Json | undefined =>
    raw !== null && typeof raw === "object" && !Array.isArray(raw) ? raw[key] : undefined;

  function badFrame(c: Conn, raw: Json, detail: string): void {
    const rid = fieldOf(raw, "rid");
    const sessionId = fieldOf(raw, "session_id");
    if (typeof rid === "string" && isUuidV7(rid)) return void fail(c, rid, "bad_frame", detail);
    if (fieldOf(raw, "t") === "session_events" && typeof sessionId === "string" && isUuidV7(sessionId)) {
      return void send(c, { t: "nack", session_id: sessionId, reason: "bad_frame", detail });
    }
    send(c, { t: "error", reason: "bad_frame", detail });
  }

  // ---- worker frames

  function worker(c: Conn, raw: Json): void {
    const t = fieldOf(raw, "t");
    if (typeof t === "string" && ADMIN_FRAME_TYPES.has(t)) return void must(c.ws, "worker socket").close(CLOSE.FORBIDDEN, "forbidden");
    const p = WorkerFrame.safeParse(raw);
    if (!p.success) return badFrame(c, raw, issue(p.error));
    const f = p.data;
    const workerId = must(c.workerId, "worker id");
    switch (f.t) {
      case "heartbeat":
        db.update(workers).set({ lastSeenAt: now() }).where(eq(workers.id, workerId)).run();
        reply(c, { t: "hb_ack" });
        return;
      case "claim": {
        const r = claim(db, { taskId: f.task_id, workerId, ttlMs: leaseTtlMs, now, maxAttempts });
        if (!r.ok) return void failOf(c, f.rid, r);
        const task = must(db.select().from(tasks).where(eq(tasks.id, f.task_id)).get(), "claimed task");
        res(c, f.rid, { lease_id: r.leaseId, expires_at: r.expiresAt, task: taskSpec(task), replay: r.replay === true });
        return;
      }
      case "lease_renew": {
        const r = renew(db, { taskId: f.task_id, workerId, leaseId: f.lease_id, ttlMs: leaseTtlMs, now, maxAttempts });
        return void (r.ok ? res(c, f.rid, { expires_at: r.expiresAt }) : failOf(c, f.rid, r));
      }
      case "session_open": {
        const r = openSession(db, {
          sessionId: f.session_id,
          taskId: f.task_id,
          workerId,
          leaseId: f.lease_id,
          runner: f.runner,
          workspace: f.workspace,
          now,
          maxAttempts,
        });
        return void (r.ok ? res(c, f.rid, { replay: r.replay === true }) : failOf(c, f.rid, r));
      }
      case "session_events": {
        const r = ingestEvents(db, { sessionId: f.session_id, workerId, leaseId: f.lease_id, events: f.events, now, maxAttempts });
        if (!r.ok) return void reply(c, { t: "nack", session_id: f.session_id, reason: r.reason });
        reply(c, { t: "ack", session_id: f.session_id, ids: r.ack });
        if (r.inserted > 0) pump(f.session_id);
        if (r.settled) dispatch();
        return;
      }
      case "decline": {
        const m = declines.get(f.task_id) ?? new Map<string, string>();
        m.set(workerId, f.reason);
        declines.set(f.task_id, m);
        dispatch();
        return;
      }
    }
  }

  // ---- admin frames

  function resolveSession(target: { task_id?: string | undefined; session_id?: string | undefined }) {
    return target.session_id !== undefined
      ? getSession(db, target.session_id)
      : sessionForTask(db, must(target.task_id, "task_id or session_id"));
  }

  function admin(c: Conn, raw: Json): void {
    const t = fieldOf(raw, "t");
    if (typeof t === "string" && WORKER_FRAME_TYPES.has(t)) return void must(c.ws, "admin socket").close(CLOSE.FORBIDDEN, "forbidden");
    const p = AdminFrame.safeParse(raw);
    if (!p.success) return badFrame(c, raw, issue(p.error));
    const f = p.data;
    switch (f.t) {
      case "task.create": {
        const r = createTask(db, {
          ...(f.id === undefined ? {} : { id: f.id }),
          title: f.title,
          prompt: f.prompt,
          repo: f.repo,
          ...(f.base_ref === undefined ? {} : { baseRef: f.base_ref }),
          ...(f.required_tags === undefined ? {} : { requiredTags: f.required_tags }),
          ...(f.runner === undefined ? {} : { runner: f.runner }),
          now,
        });
        if (!r.ok) return void failOf(c, f.rid, r);
        res(c, f.rid, { id: r.id, replay: r.replay === true });
        if (!r.replay) dispatch();
        return;
      }
      case "task.get": {
        expire();
        const g = getTask(db, f.task_id);
        if (!g) return void fail(c, f.rid, "no_such_task");
        const s = sessionForTask(db, f.task_id);
        res(c, f.rid, {
          task: taskView(g.task),
          active_lease: g.activeLease ? leaseView(g.activeLease) : null,
          leases: g.leases.map(leaseView),
          session: s && {
            id: s.id,
            status: s.status,
            worker_id: s.workerId,
            runner: s.runner,
            workspace: s.workspace,
            result: s.result,
          },
          declines: [...(declines.get(f.task_id) ?? [])].map(([worker_id, reason]) => ({ worker_id, reason })),
        });
        return;
      }
      case "task.list": {
        expire();
        const limit = f.limit ?? 50;
        const rows = listTasks(db, {
          limit,
          ...(f.status === undefined ? {} : { status: f.status }),
          ...(f.after === undefined ? {} : { after: { createdAt: f.after.created_at, id: f.after.id } }),
        });
        const last = rows.at(-1);
        res(c, f.rid, {
          tasks: rows.map(taskView),
          next: rows.length === limit && last ? { created_at: last.createdAt, id: last.id } : null,
        });
        return;
      }
      case "task.cancel": {
        const before = getTask(db, f.task_id)?.activeLease ?? null;
        const r = cancel(db, { taskId: f.task_id, now, maxAttempts });
        if (!r.ok) return void failOf(c, f.rid, r);
        res(c, f.rid, { replay: r.replay === true });
        if (before && !r.replay) {
          const wc = current.get(before.workerId);
          if (wc) send(wc, { t: "cancel", task_id: f.task_id, lease_id: before.id });
        }
        pumpAll();
        dispatch();
        return;
      }
      case "worker.add": {
        const id = newId();
        const token = randomBytes(32).toString("hex");
        db.insert(workers)
          .values({ id, host: f.host ?? "localhost", tags: f.tags, runners: f.runners, capacity: f.capacity, tokenHash: sha256hex(token) })
          .run();
        res(c, f.rid, { worker_id: id, token });
        return;
      }
      case "transcript.read": {
        expire();
        const s = resolveSession(f);
        if (!s) return void fail(c, f.rid, "no_such_session");
        const rows = readTranscript(db, { sessionId: s.id, afterId: f.after_id ?? null, limit: f.limit ?? 500 });
        if (!rows) return void fail(c, f.rid, "no_such_event");
        res(c, f.rid, {
          session_id: s.id,
          task_id: s.taskId,
          status: s.status,
          events: rows.map((e) => ({ id: e.id, ts: e.ts, type: e.type, payload: e.payload })),
        });
        return;
      }
      case "transcript.follow": {
        expire();
        const s = resolveSession(f);
        if (!s) return void fail(c, f.rid, "no_such_session");
        if (f.after_id !== undefined && !readTranscript(db, { sessionId: s.id, afterId: f.after_id, limit: 1 }))
          return void fail(c, f.rid, "no_such_event");
        const fol: Follower = { conn: c, sessionId: s.id, sent: f.after_id ?? null };
        c.followers.add(fol);
        const set = followers.get(s.id) ?? new Set<Follower>();
        followers.set(s.id, set);
        set.add(fol);
        res(c, f.rid, { session_id: s.id, task_id: s.taskId, status: s.status });
        pump(s.id);
        return;
      }
    }
  }

  // ---- the socket

  const server = Bun.serve<Conn>({
    port: opts.port ?? 0,
    hostname: "127.0.0.1",
    fetch(req, srv) {
      if (new URL(req.url).pathname !== "/ws") return new Response("not found", { status: 404 });
      const data: Conn = { role: "pending", followers: new Set() };
      return srv.upgrade(req, { data }) ? undefined : new Response("websocket only", { status: 426 });
    },
    websocket: {
      idleTimeout: 30,
      maxPayloadLength: MAX_FRAME_BYTES,
      open(ws) {
        const c = ws.data;
        c.ws = ws;
        conns.add(c);
        c.authTimer = setTimeout(() => c.role === "pending" && ws.close(CLOSE.AUTH, "auth timeout"), opts.authTimeoutMs ?? 5000);
      },
      message(ws, message) {
        const c = ws.data;
        if (typeof message !== "string") return void ws.close(1003, "text frames only");
        let raw: Json;
        try {
          raw = JSON.parse(message);
        } catch {
          return void (c.role === "pending" ? ws.close(CLOSE.AUTH, "auth") : send(c, { t: "error", reason: "bad_json" }));
        }
        try {
          if (c.role === "pending") return hello(c, raw);
          if (c.role === "worker") {
            if (current.get(must(c.workerId, "worker id")) !== c) return; // superseded: closing, ignore whatever still arrives
            return worker(c, raw);
          }
          admin(c, raw);
        } catch (e) {
          log(`handler error: ${(e as Error).message}`);
          const rid = fieldOf(raw, "rid");
          if (typeof rid === "string" && isUuidV7(rid)) fail(c, rid, "internal");
          else send(c, { t: "error", reason: "internal" });
        }
      },
      close(ws) {
        const c = ws.data;
        clearTimeout(c.authTimer);
        conns.delete(c);
        for (const f of Array.from(c.followers)) drop(f);
        // Only the current socket of a worker changes its presence; a superseded socket's close is ignored.
        if (c.role === "worker" && c.workerId !== undefined && current.get(c.workerId) === c) {
          current.delete(c.workerId);
          // control.db can be busy past busy_timeout (another writer): an uncaught throw here ends the whole process
          try {
            db.update(workers).set({ status: "offline", lastSeenAt: now() }).where(eq(workers.id, c.workerId)).run();
          } catch (e) {
            log(`close: ${(e as Error).message}`);
          }
        }
      },
    },
  });

  // A restart forgets every socket: nobody is online until they say hello. Only after the bind succeeded: a second
  // launch that fails to listen must not knock out the workers of the server that is running.
  db.update(workers).set({ status: "offline" }).run();

  const interval = opts.sweepIntervalMs === 0 ? null : setInterval(tick, opts.sweepIntervalMs ?? 5000);
  interval?.unref();

  return {
    port: server.port as number,
    hostname: server.hostname as string,
    url: `ws://127.0.0.1:${server.port}/ws`,
    tick,
    dispatch,
    /** Decline reasons recorded for a task (worker id -> reason). */
    declinesFor: (taskId: string) => new Map(declines.get(taskId) ?? []),
    isOnline: (workerId: string) => current.has(workerId),
    /** Open sockets, including ones not yet authenticated. */
    connections: () => conns.size,
    async stop() {
      if (interval) clearInterval(interval);
      for (const c of conns) clearTimeout(c.authTimer);
      await server.stop(true);
    },
  };
}
export type ControlServer = ReturnType<typeof createControlServer>;
