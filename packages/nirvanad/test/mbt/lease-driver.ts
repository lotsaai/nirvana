// The real side of the lease model-based test: each action of verification/lease/LeaseMbt.qnt becomes a call to the real
// nirvanad function on a real (in-memory) SQLite database, and after every step the real tables are mapped to the
// model's vocabulary and compared with the model state. Lease and session ids are UUID v7 on the real side and small
// integers in the model; a table built as the run goes maps one to the other (equality only, never order).
import { defineDriver, stateCheck } from "@firfi/quint-connect";
import { events, leases, sessions, tasks } from "@nirvana/db";
import { newId, type Json } from "@nirvana/protocol";
import { eq } from "drizzle-orm";
import { z } from "zod";
import { cancel, claim, ingestEvents, openSession, renew, sweep } from "../../src/index.ts";
import type { InEvent } from "../../src/index.ts";
import { addTask, addWorker, memDb } from "../helpers.ts";

const TASKS = ["t1", "t2"];
const WORKERS = ["w1", "w2"];
const MAX_ATTEMPTS = 2; // LeaseMbt's MaxAttempts, passed to the real sweep
const TTL = 1e12; // a lease only expires when the model says so (the `expireStep` seam below)

const Lease = z.object({
  id: z.bigint(),
  task: z.string(),
  worker: z.string(),
  att: z.bigint(),
  released: z.boolean(),
  expired: z.boolean(),
});
const Msg = z.object({
  kind: z.object({ tag: z.string() }),
  sid: z.bigint(),
  lease: z.bigint(),
  from: z.string(),
  seq: z.bigint(),
  ok: z.boolean(),
});
const World = z.object({
  att: z.map(z.string(), z.bigint()),
  st: z.map(z.string(), z.object({ tag: z.string() })),
  leases: z.set(Lease),
  sessions: z.set(z.object({ id: z.bigint(), lease: z.bigint(), open: z.boolean() })),
  stored: z.array(z.object({ sid: z.bigint(), seq: z.bigint(), kind: z.object({ tag: z.string() }), ok: z.boolean() })),
});
const SpecState = z.object({ "LeaseMbt::LeaseProtocol::w": World, meta: z.object({ outcome: z.string(), ack: z.bigint() }) });

/** The part of the state both sides must agree on, in the model's vocabulary. */
export type Proj = {
  outcome: string;
  /** the cursor a delivery was acked with, -1 when it was refused or was not a delivery */
  ack: number;
  tasks: Record<string, { status: string; running: boolean; attempts: number; active: { lease: number; worker: string } | null }>;
  leases: { id: number; task: string; worker: string; released: boolean; expired: boolean | null }[];
  sessions: { id: number; open: boolean; cursor: number; events: string[] }[];
};

/** What the model's own states exercised, summed over the run: "action:outcome". */
export const coverage = new Map<string, number>();
export const steps = { count: 0 };
export const hit = (key: string) => coverage.set(key, (coverage.get(key) ?? 0) + 1);

/** The first place two JSON values differ, as `path: model=… real=…`, or null. */
export function firstDiff(model: Json | undefined, real: Json | undefined, path = ""): string | null {
  if (JSON.stringify(model) === JSON.stringify(real)) return null;
  if (Array.isArray(model) && Array.isArray(real) && model.length === real.length) {
    for (let i = 0; i < model.length; i++) {
      const d = firstDiff(model[i], real[i], `${path}[${i}]`);
      if (d) return d;
    }
  }
  if (model && real && typeof model === "object" && typeof real === "object" && !Array.isArray(model) && !Array.isArray(real)) {
    for (const k of new Set([...Object.keys(model), ...Object.keys(real)])) {
      const d = firstDiff(model[k], real[k], path ? `${path}.${k}` : k);
      if (d) return d;
    }
  }
  return `${path || "state"}: model=${JSON.stringify(model)} real=${JSON.stringify(real)}`;
}

function modelProj(raw: z.infer<typeof SpecState>): Proj {
  const w = raw["LeaseMbt::LeaseProtocol::w"];
  const ls = [...w.leases];
  const taskProj: Proj["tasks"] = {};
  for (const [t, st] of w.st) {
    const active = ls.find((l) => l.task === t && !l.released) ?? null;
    const status = st.tag.toLowerCase();
    taskProj[t] = {
      status,
      running: status === "leased" && active !== null && [...w.sessions].some((s) => s.lease === active.id),
      attempts: Number(w.att.get(t)),
      active: active ? { lease: Number(active.id), worker: active.worker } : null,
    };
  }
  const sessionProj: Proj["sessions"] = [...w.sessions].map((s) => {
    const mine = w.stored.filter((e) => e.sid === s.id);
    return {
      id: Number(s.id),
      open: s.open,
      cursor: mine.length,
      events: mine.map((e, i) => (e.kind.tag === "WriteK" ? `${e.seq}:msg` : `${i + 1}:result:${e.ok ? "completed" : "failed"}`)),
    };
  });
  return {
    outcome: raw.meta.outcome,
    ack: Number(raw.meta.ack),
    tasks: taskProj,
    leases: ls
      .map((l) => ({ id: Number(l.id), task: l.task, worker: l.worker, released: l.released, expired: l.released ? null : l.expired }))
      .sort((a, b) => a.id - b.id),
    sessions: sessionProj.sort((a, b) => a.id - b.id),
  };
}

/** The step the run is on, for the message of a failure; module state because the state check runs outside the driver. */
const current = { action: "init", text: "init", detail: "" };
export const describeStep = () => `${current.text}${current.detail ? ` -> real: ${current.detail}` : ""}`;

const picks = {
  mbtInit: {},
  claimLease: { t: z.string(), x: z.string() },
  claimAgain: { t: z.string(), x: z.string() },
  claimRefused: { t: z.string(), x: z.string() },
  openSessionStep: { l: Lease },
  renewStep: { l: Lease },
  expireStep: { l: Lease },
  sweepAll: {},
  cancelStep: { t: z.string() },
  deliverStep: { m: Msg },
  discardStep: { x: z.string(), l: Lease },
  honestWrite: {},
  honestResult: {},
  stepLearn: {},
  stepCrash: {},
  stepWrite: {},
  stepProduce: {},
  stepSendResult: {},
  stepRogue: {},
};

/** One real database and one set of id tables per trace. */
export const leaseDriver = defineDriver(picks, () => {
  const { db } = memDb();
  const workerReal = new Map(WORKERS.map((w) => [w, addWorker(db, { capacity: { slots: 100 } })]));
  const taskReal = new Map(TASKS.map((t) => [t, addTask(db)]));
  const leaseReal = new Map<number, string>(); // model lease id -> real UUID v7
  const sessionReal = new Map<number, string>(); // model session id (= its lease id) -> real UUID v7
  const resultSeq = new Map<number, number>(); // model session id -> the seq the stored result took
  let clock = 1000;
  const now = () => clock;
  let claims = 0;
  let outcome = "init";
  let ack = -1;

  const need = <K, T>(m: Map<K, T>, k: K, what: string): T => {
    const v = m.get(k);
    if (v === undefined) throw new Error(`the model names ${what} ${String(k)}, which the run never created`);
    return v;
  };
  const taskId = (t: string) => need(taskReal, t, "task");
  const workerId = (w: string) => need(workerReal, w, "worker");
  const leaseId = (id: bigint) => need(leaseReal, Number(id), "lease");
  const done = (o: string, d = "") => {
    outcome = o;
    current.detail = d;
  };
  const failOutcome = (r: { reason: string; detail?: string }, map: Record<string, string>) =>
    done(map[r.reason] ?? `unexpected:${r.reason}`, `${r.reason}${r.detail ? ` (${r.detail})` : ""}`);
  const step = (name: string, picks: object) => {
    clock++;
    ack = -1;
    steps.count++;
    current.action = name;
    current.detail = "";
    current.text = `${name} ${JSON.stringify(picks, (_key, v) => (typeof v === "bigint" ? Number(v) : v))}`;
  };
  const leaseRow = (id: string) => db.select().from(leases).where(eq(leases.id, id)).get();

  const noop = (name: string) => () => {
    step(name, {});
    done("ok");
  };
  const modelId = (real: string): number => {
    for (const [m, r] of leaseReal) if (r === real) return m;
    throw new Error(`the real tables hold lease ${real}, which the model never made`);
  };
  const sessionModelId = (real: string): number => {
    for (const [m, r] of sessionReal) if (r === real) return m;
    throw new Error(`the real tables hold session ${real}, which the model never opened`);
  };

  function realProj(): Proj {
    const taskProj: Proj["tasks"] = {};
    for (const [name, id] of taskReal) {
      const t = db.select().from(tasks).where(eq(tasks.id, id)).get();
      if (!t) throw new Error(`task ${name} vanished`);
      const active = db
        .select()
        .from(leases)
        .where(eq(leases.taskId, id))
        .all()
        .find((l) => l.releasedAt === null);
      taskProj[name] = {
        status: t.status === "running" ? "leased" : t.status,
        running: t.status === "running",
        attempts: t.attempts,
        active: active ? { lease: modelId(active.id), worker: [...workerReal].find(([, r]) => r === active.workerId)?.[0] ?? "?" } : null,
      };
    }
    const rows = db.select().from(leases).all();
    const sessionRows = db.select().from(sessions).all();
    return {
      outcome,
      ack,
      tasks: taskProj,
      leases: rows
        .map((l) => ({
          id: modelId(l.id),
          task: TASKS.find((t) => taskReal.get(t) === l.taskId) ?? "?",
          worker: WORKERS.find((w) => workerReal.get(w) === l.workerId) ?? "?",
          released: l.releasedAt !== null,
          expired: l.releasedAt !== null ? null : l.expiresAt <= clock,
        }))
        .sort((a, b) => a.id - b.id),
      sessions: sessionRows
        .map((s) => ({
          id: sessionModelId(s.id),
          open: s.status === "running",
          cursor: s.lastEventSeq,
          events: db
            .select()
            .from(events)
            .where(eq(events.sessionId, s.id))
            .orderBy(events.seq)
            .all()
            .map((e) => (e.type === "result" ? `${e.seq}:result:${resultStatus(e.payload)}` : `${e.seq}:${e.type}`)),
        }))
        .sort((a, b) => a.id - b.id),
    };
  }

  return {
    mbtInit: () => {
      current.text = "init";
      done("init");
    },
    // model: claimLease. The real claim is one transaction that makes the lease and moves the task to leased.
    claimLease: (p) => {
      step("claimLease", p);
      const r = claim(db, { taskId: taskId(p.t), workerId: workerId(p.x), ttlMs: TTL, now });
      if (r.ok && !r.replay) {
        leaseReal.set(++claims, r.leaseId);
        done("ok");
      } else done(r.ok ? "replay" : "refused", r.ok ? "replayed a claim the model says is new" : r.reason);
    },
    // a retried claim: replays the live lease, never an expired one
    claimAgain: (p) => {
      step("claimAgain", p);
      const r = claim(db, { taskId: taskId(p.t), workerId: workerId(p.x), ttlMs: TTL, now });
      if (!r.ok) return failOutcome(r, { lease_expired: "expired" });
      const active = db
        .select()
        .from(leases)
        .where(eq(leases.taskId, taskId(p.t)))
        .all()
        .find((l) => l.releasedAt === null);
      done(r.replay && active?.id === r.leaseId ? "replay" : "wrong-replay", `lease ${r.leaseId}, the active lease is ${active?.id}`);
    },
    claimRefused: (p) => {
      step("claimRefused", p);
      const r = claim(db, { taskId: taskId(p.t), workerId: workerId(p.x), ttlMs: TTL, now });
      if (r.ok) done("ok", "claimed a task the model says is not claimable");
      else failOutcome(r, { not_queued: "refused" });
    },
    // model: openSessionStep. The session open is its own transaction, after the claim.
    openSessionStep: (p) => {
      step("openSessionStep", p);
      const known = sessionReal.get(Number(p.l.id));
      const sessionId = known ?? newId();
      const r = openSession(db, {
        sessionId,
        taskId: taskId(p.l.task),
        workerId: workerId(p.l.worker),
        leaseId: leaseId(p.l.id),
        runner: "claude",
        now,
      });
      if (!r.ok) return failOutcome(r, { stale_lease: "stale", lease_expired: "expired" });
      if (!known) sessionReal.set(Number(p.l.id), sessionId);
      done(r.replay ? "replay" : "ok");
    },
    renewStep: (p) => {
      step("renewStep", p);
      const before = leaseRow(leaseId(p.l.id))?.expiresAt;
      const r = renew(db, { taskId: taskId(p.l.task), workerId: workerId(p.l.worker), leaseId: leaseId(p.l.id), ttlMs: TTL, now });
      const after = leaseRow(leaseId(p.l.id))?.expiresAt;
      if (!r.ok) {
        if (before !== after) done("moved", "a refused renew changed the expiry");
        else failOutcome(r, { stale_lease: "stale", lease_expired: "expired" });
      } else done(after !== undefined && before !== undefined && after >= before ? "ok" : "shortened", `expiry ${before} -> ${after}`);
    },
    // The model's `expire` is the abstract passing of time for one lease. Time is one clock in the code, so this
    // is the one place the driver writes a table itself: it sets that lease's expiry to the current clock reading.
    expireStep: (p) => {
      step("expireStep", p);
      db.update(leases)
        .set({ expiresAt: clock })
        .where(eq(leases.id, leaseId(p.l.id)))
        .run();
      done("ok");
    },
    sweepAll: () => {
      step("sweepAll", {});
      const r = sweep(db, { now, maxAttempts: MAX_ATTEMPTS });
      if (r.requeued.length) hit("sweep:requeued");
      if (r.failed.length) hit("sweep:failed");
      done("ok");
    },
    cancelStep: (p) => {
      step("cancelStep", p);
      const r = cancel(db, { taskId: taskId(p.t), now });
      if (r.ok) done("ok");
      else failOutcome(r, { bad_state: "refused" });
    },
    // model: deliverStep. A write is event `seq`; a result takes the next seq (the worker numbers its events in one run).
    deliverStep: (p) => {
      step("deliverStep", p);
      const m = p.m;
      const sessionId = need(sessionReal, Number(m.sid), "session");
      const row = db.select().from(sessions).where(eq(sessions.id, sessionId)).get();
      const cursor = row?.lastEventSeq ?? 0;
      const isResult = m.kind.tag === "ResultK";
      const seq = isResult ? (resultSeq.get(Number(m.sid)) ?? cursor + 1) : Number(m.seq);
      if (!isResult && resultSeq.has(Number(m.sid)) && seq > cursor) hit("deliver:write-after-result");
      const ev: InEvent = isResult
        ? { seq, ts: "t", type: "result", payload: { status: m.ok ? "completed" : "failed", summary: "s" } }
        : { seq, ts: "t", type: "msg", payload: { n: seq } };
      const r = ingestEvents(db, { sessionId, workerId: workerId(m.from), leaseId: leaseId(m.lease), events: [ev], now });
      const kind = isResult ? `result:${m.ok ? "completed" : "failed"}` : "write";
      if (!r.ok) {
        hit(`deliver:nack:${isResult ? "result" : "write"}:${r.reason}`);
        return done(`nack:${r.reason}`, `${kind} refused: ${r.reason}${r.detail ? ` (${r.detail})` : ""}`);
      }
      ack = r.ack;
      if (r.inserted > 0) {
        if (isResult) resultSeq.set(Number(m.sid), seq);
        hit(`deliver:accept:${kind}`);
        return done("accept", `${kind} stored as event ${seq}`);
      }
      done(seq <= cursor ? "replay" : "gap", `${kind} seq ${seq} acked at ${r.ack}, nothing stored (cursor ${cursor})`);
    },
    // The model lets a worker discard a queued result whenever a nack or its own clock says the lease is gone. The worker
    // is not nirvanad, so nothing is called: the driver checks the claim is true in the real tables (discardsJustified).
    discardStep: (p) => {
      step("discardStep", p);
      const row = leaseRow(leaseId(p.l.id));
      const gone = row !== undefined && (row.releasedAt !== null || row.expiresAt <= clock);
      done(gone ? "ok" : "unjustified", `lease ${p.l.id} is live in the real tables`);
    },
    honestWrite: noop("honestWrite"),
    honestResult: noop("honestResult"),
    stepLearn: noop("stepLearn"),
    stepCrash: noop("stepCrash"),
    stepWrite: noop("stepWrite"),
    stepProduce: noop("stepProduce"),
    stepSendResult: noop("stepSendResult"),
    stepRogue: noop("stepRogue"),
    getState: realProj,
  };
});

function resultStatus(payload: Json): string {
  return z.object({ status: z.string() }).parse(payload).status;
}

export const leaseStateCheck = stateCheck(
  (raw) => modelProj(SpecState.parse(raw)),
  (model, real) => {
    const diff = firstDiff(model, real);
    if (diff) throw new Error(`${diff}\n  step: ${describeStep()}`);
    for (const t of Object.values(model.tasks)) hit(`state:${t.status}${t.attempts === MAX_ATTEMPTS ? ":last-attempt" : ""}`);
    if (model.outcome !== "init") hit(`${current.action}:${model.outcome}`);
    return true;
  },
);
