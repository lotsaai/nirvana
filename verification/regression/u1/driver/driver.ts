/**
 * R4-U01 (seq-free code, ROLLBACK-S8-S2-seq.md): events carry worker-made UUID v7 ids; the model's EVENT_IDS map to
 * one UUID each per trace (the same UUID whichever session a frame names, so an id reused across sessions reaches the
 * code as such), `events` is the list of rows in storage order (rowid), `lastBatch` the frame's ids in batch order,
 * sessions have no cursor. session_events' reply check: `ack` = the batch's ids (first occurrence order) stored for
 * the session after the step, `inserted`, `settled`; and the hello_ok.stored read (storedFor) with the batch's ids as
 * the worker's unacked ids = the ids of the batch stored for that session, for the worker that owns it, else nothing.
 * zod is loaded from $S4_PACKAGES like the code, so the driver runs from any directory.
 */
/**
 * S4-U09 quint-connect driver: S4-U05's driver moved to the RA' code model (spec/model.qnt = S2-U17's code model,
 * spec/props.qnt, instance spec/rap_min.qnt). It replays ITF traces against the real nirvanad code: claim, renew,
 * cancel, sweep (packages/nirvanad/src/tasks.ts), openSession, ingestEvents (packages/nirvanad/src/sessions.ts) on a
 * real control.db file (migrated by packages/db) under ../tmp/db, and the admin read task.get through the real
 * control server (packages/nirvanad/src/server.ts createControlServer, sweep timer off, the clock injected) over its
 * WebSocket with the real AdminClient (packages/nirvanad/src/client.ts). The code is imported from $S4_PACKAGES
 * (default: the repository's packages), so the RA' checkout or a mutated copy can be replayed.
 *
 * Each model action calls the code the way server.ts does: worker frames are parsed with the protocol's WorkerFrame
 * schema and admin frames with AdminFrame, then the transaction is called with the frame's fields, an injected clock
 * (`now: () => clock`, as S6-U04's driver and repro/clockback.ts do) and `maxAttempts` (server.ts passes it to claim,
 * renew, openSession, ingestEvents, cancel and sweep with RA'; the code at cd2e984 ignores it outside sweep).
 * getState reads every table back with raw SQL and maps it into the model's shape; the state check compares all 19
 * model variables (OBSERVED.tsv says how each one is read).
 *
 * New observables (S2-U17): `outcome` (the reply, as S4-U05's labels), `replyTask` (the task status a reply carries:
 * claim's not_queued detail, cancel's bad_state detail, task.get's task.status), `replySess` (task.get's session
 * status, when that session is the one of the task's active lease before the read), and the history ghosts
 * `shownExp`/`shownFail` with their pre-step copies, computed by the driver from the code's replies and the pre-step
 * observation by the model's own rule (model.qnt obsEnded/obsFailed).
 *
 * Reply check (S4-U05, kept): claim's lease_id/expires_at, renew's expires_at, session_events' ack/inserted/settled
 * and sweep's requeued/failed are compared with the code's post-state; a difference appends `!reply:<field>` to the
 * outcome label, which no model outcome maps to.
 *
 * Driver rules (qstack docs/driver-rules.md): every model action has its own handler and there is no catch-all; the
 * state is never `()`; the spec state must carry exactly the 19 variables and the implementation state too.
 */
import type { Database } from "bun:sqlite";
import { rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { defineDriver, stateCheck } from "@firfi/quint-connect";
import type * as ZodMod from "../../../../packages/protocol/node_modules/zod";
import type * as DbMod from "../../../../packages/db/src/index.ts";
import type * as FramesMod from "../../../../packages/protocol/src/frames.ts";
import type { Json } from "../../../../packages/protocol/src/json.ts";
import type * as IdsMod from "../../../../packages/protocol/src/ids.ts";
import type * as TasksMod from "../../../../packages/nirvanad/src/tasks.ts";
import type * as SessionsMod from "../../../../packages/nirvanad/src/sessions.ts";
import type * as ServerMod from "../../../../packages/nirvanad/src/server.ts";
import type * as ClientMod from "../../../../packages/nirvanad/src/client.ts";

// Dynamic imports: the code root is chosen at run time ($S4_PACKAGES points at the RA' checkout or a mutated copy).
export const PKG = resolve(process.env["S4_PACKAGES"] ?? join(import.meta.dir, "../../../../packages"));
const { openControlDb }: typeof DbMod = await import(join(PKG, "db/src/index.ts"));
const { AdminFrame, WorkerFrame }: typeof FramesMod = await import(join(PKG, "protocol/src/frames.ts"));
const { newId }: typeof IdsMod = await import(join(PKG, "protocol/src/ids.ts"));
const { cancel, claim, createTask, renew, sweep }: typeof TasksMod = await import(join(PKG, "nirvanad/src/tasks.ts"));
const { ingestEvents, openSession, storedFor }: typeof SessionsMod = await import(join(PKG, "nirvanad/src/sessions.ts"));
const { z }: typeof ZodMod = await import(join(PKG, "protocol/node_modules/zod"));
const { createControlServer }: typeof ServerMod = await import(join(PKG, "nirvanad/src/server.ts"));
const { AdminClient }: typeof ClientMod = await import(join(PKG, "nirvanad/src/client.ts"));

// ---------------------------------------------------------------- rap_min constants (spec/rap_min.qnt)
// TASKS is {1} on rap_min; run.ts sets {1, 2} for the twotask phase (spec/twotask.qnt) before it replays.
export const TASKS: number[] = [1];
const WORKERS = [1, 2];
const SESSION_IDS = [1, 2];
const LEASE_IDS = [1, 2, 3];
const EVENT_IDS = [1, 2, 3];
const UNKNOWN_TASK = -1;
const TTL = 2; // leaseTtlMs (server.ts claim/renew)
const MAX_ATTEMPTS = 2; // opts.maxAttempts (server.ts)
const ADMIN_TOKEN = "s4u09-admin-token";

const DB_DIR = join(import.meta.dir, "..", "tmp", "db");

export const VARS = [
  "tasks",
  "leases",
  "sessions",
  "events",
  "now",
  "prevTasks",
  "prevLeases",
  "prevSessions",
  "prevEvents",
  "prevNow",
  "lastReq",
  "lastBatch",
  "outcome",
  "replyTask",
  "replySess",
  "shownExp",
  "prevShownExp",
  "shownFail",
  "prevShownFail",
] as const;
type VarName = (typeof VARS)[number];

// ---------------------------------------------------------------- canonical values
// Both sides are turned into the same plain JSON shape: maps -> [key, value] pairs sorted by key, sets -> sorted
// arrays, Quint variants {tag, value: []} -> the tag, bigints -> numbers, records -> objects with sorted keys.
type Canon = string | number | boolean | null | Canon[] | { [k: string]: Canon };
type Plain = string | number | bigint | boolean | null | Plain[] | Map<Plain, Plain> | Set<Plain> | { [k: string]: Plain };
type State = Record<VarName, Canon>;

const stable = (v: Canon): string => JSON.stringify(v);

export function canon(v: Plain): Canon {
  if (typeof v === "bigint") return Number(v);
  if (v === null || typeof v === "string" || typeof v === "number" || typeof v === "boolean") return v;
  if (Array.isArray(v)) return v.map(canon);
  if (v instanceof Map) {
    const pairs: [Canon, Canon][] = [...v.entries()].map(([k, x]) => [canon(k), canon(x)]);
    return pairs.sort((a, b) => cmp(a[0], b[0]));
  }
  if (v instanceof Set) return [...v].map(canon).sort(cmp);
  const entries = Object.entries(v).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  const tag = v["tag"];
  const value = v["value"];
  if (entries.length === 2 && typeof tag === "string" && Array.isArray(value) && value.length === 0) return tag;
  const out: { [k: string]: Canon } = {};
  for (const [k, x] of entries) out[k] = canon(x);
  return out;
}
function cmp(a: Canon, b: Canon): number {
  if (typeof a === "number" && typeof b === "number") return a - b;
  const x = stable(a);
  const y = stable(b);
  return x < y ? -1 : x > y ? 1 : 0;
}

// ---------------------------------------------------------------- outcome projection
// The model's `outcome` names the code branch (the Fail reason, stale_lease split by which check refused it, or the
// success branch). The driver turns the code's return value into a label and `modelLabel` maps each model outcome to
// the label of the return value that branch produces. Where two model branches return the same value the label is
// shared (OBSERVED.tsv lists the pairs).
type Kind = "KInit" | "KClaim" | "KRenew" | "KOpen" | "KIngest" | "KCancel" | "KRead" | "KSweep" | "KClock" | "KIdle";
const HOLDER: Record<string, string> = {
  no_such_task: "fail:no_such_task",
  "stale_lease:foreign": "fail:stale_lease",
  "stale_lease:released": "fail:stale_lease+detail",
  lease_expired: "fail:lease_expired",
};
const MODEL_LABEL: Record<Kind, Record<string, string>> = {
  KInit: { init: "init" },
  KClaim: {
    no_such_task: "fail:no_such_task",
    lease_expired: "fail:lease_expired",
    replay: "ok:replay",
    not_queued: "fail:not_queued",
    worker_mismatch: "fail:worker_mismatch",
    leased: "ok",
  },
  KRenew: { ...HOLDER, renewed: "ok" },
  KOpen: {
    ...HOLDER,
    "conflict:session": "fail:conflict:session",
    replay: "ok:replay",
    bad_request: "fail:bad_request",
    "conflict:lease": "fail:conflict:lease",
    opened: "ok",
  },
  KIngest: {
    ...HOLDER,
    no_such_session: "fail:no_such_session",
    "stale_lease:owner": "fail:stale_lease",
    ack_replay: "ok:none",
    "stale_lease:status": "fail:stale_lease+detail",
    bad_terminal: "fail:bad_terminal",
    bad_frame: "fail:bad_frame",
    stored: "ok:stored",
    settled: "ok:settled",
  },
  KCancel: {
    no_such_task: "fail:no_such_task",
    replay: "ok:replay",
    bad_state: "fail:bad_state",
    "cancelled:lease": "ok",
    "cancelled:nolease": "ok",
  },
  KRead: { no_such_task: "fail:no_such_task", read: "ok" },
  KSweep: { expired: "ok:expired", none: "ok:none" },
  KClock: { back: "clock:back", forward: "clock:forward", same: "clock:same" },
  KIdle: { idle: "idle" },
};
export function modelLabel(kind: string, outcome: string): string {
  const table = MODEL_LABEL[kind as Kind];
  const label = table?.[outcome];
  if (label === undefined) throw new Error(`no code label for model outcome ${kind}/${outcome}`);
  return label;
}
type Fail = { ok: false; reason: string; detail?: string };
type CodeResult = Fail | { ok: true; replay?: boolean };
function failLabel(f: Fail): string {
  if (f.reason === "stale_lease") return f.detail === undefined ? "fail:stale_lease" : "fail:stale_lease+detail";
  if (f.reason === "conflict") {
    if (f.detail === "session belongs to another task, worker or lease") return "fail:conflict:session";
    if (f.detail === "lease already has a session") return "fail:conflict:lease";
    return `fail:conflict:${f.detail ?? ""}`;
  }
  return `fail:${f.reason}`;
}
const okReplay = (r: CodeResult): string => (r.ok ? (r.replay === true ? "ok:replay" : "ok") : failLabel(r));

// ---------------------------------------------------------------- run-wide counters (reported by run.ts)
export const counters = {
  steps: 0,
  traces: 0,
  actions: new Map<string, number>(),
  modelOutcomes: new Map<string, number>(),
  // reply-check reach: steps where a reply value could differ from a plausible wrong one
  reach: new Map<string, number>(),
};
const bump = (m: Map<string, number>, k: string) => m.set(k, (m.get(k) ?? 0) + 1);

// ---------------------------------------------------------------- the database and server of the current trace
type Srv = { stop: (closeActive?: boolean) => Promise<void>; url: string };
type Admin = { request: (f: { t: string; [k: string]: string | number | undefined }) => Promise<{ [k: string]: Json }>; close: () => void };
let current: { sqlite: Database; path: string; srv?: Srv; admin?: Admin } | null = null;
export async function closeCurrent(): Promise<void> {
  if (!current) return;
  const c = current;
  current = null;
  c.admin?.close();
  if (c.srv) await c.srv.stop(true);
  c.sqlite.close();
  for (const suffix of ["", "-wal", "-shm"]) rmSync(c.path + suffix, { force: true });
}

// ---------------------------------------------------------------- picks (decoded from transformITFValue output)
const Int = z.bigint();
const IntSet = z.set(z.bigint());
const IntList = z.array(z.bigint());
const Bool = z.boolean();
const Pay = z.object({ tag: z.enum(["PCompleted", "PFailed", "PAborted", "PBad"]), value: z.tuple([]) });

const PAY_STATUS: Record<string, string> = { PCompleted: "completed", PFailed: "failed", PAborted: "aborted", PBad: "bogus" };
const TASK_STATUS: Record<string, string> = {
  queued: "TQueued",
  leased: "TLeased",
  running: "TRunning",
  done: "TDone",
  failed: "TFailed",
  cancelled: "TCancelled",
};
const SESSION_STATUS: Record<string, string> = {
  running: "SRunning",
  completed: "SCompleted",
  failed: "SFailed",
  aborted: "SAborted",
  interrupted: "SInterrupted",
};
const REASON: Record<string, string> = {
  completed: "RCompleted",
  failed: "RFailed",
  cancelled: "RCancelled",
  expired: "RExpired",
};
const PAYLOAD: Record<string, string> = { completed: "PCompleted", failed: "PFailed", aborted: "PAborted" };
// an unmapped value keeps its raw text, so it can never equal a model constructor
const enumOf = (table: Record<string, string>, v: string | null, none: string): string =>
  v === null ? none : (table[v] ?? `UNMAPPED(${v})`);
const payloadOf = (json: string | null): string => {
  if (json === null) return "PNone";
  const p: { status?: string } | null = JSON.parse(json);
  return typeof p === "object" && p !== null && typeof p.status === "string" ? (PAYLOAD[p.status] ?? "PBad") : "PBad";
};

type TaskRow = { id: string; status: string; attempts: number };
type LeaseRow = {
  id: string;
  task_id: string;
  worker_id: string;
  expires_at: number;
  released_at: number | null;
  release_reason: string | null;
};
type SessionRow = {
  id: string;
  task_id: string;
  lease_id: string;
  worker_id: string;
  status: string;
  result: string | null;
};
type EventRow = { id: string; session_id: string; type: string; payload: string };
type LeaseObs = {
  created: boolean;
  taskId: Plain;
  workerId: Plain;
  expiresAt: number;
  released: boolean;
  releaseReason: string;
  attempt: Plain;
};
type SessionObs = { opened: boolean; leaseId: Plain };

export const driver = defineDriver(
  {
    init: {},
    env_claim: { t: Int, w: Int, admit: Bool, id: Int },
    env_renew: { t: Int, w: Int, l: Int },
    env_sessionOpen: { x: Int, t: Int, w: Int, l: Int, runnerOk: Bool },
    env_sessionEvents: { x: Int, w: Int, l: Int, batch: IntList, results: IntSet, pay: Pay },
    env_adminCancel: { t: Int },
    env_read: { t: Int },
    env_sweepTick: {},
    env_clock: { c: Int },
    idle: {},
  },
  () => {
    void closeCurrent();
    counters.traces++;
    const path = join(DB_DIR, `trace-${counters.traces}.db`);
    for (const suffix of ["", "-wal", "-shm"]) rmSync(path + suffix, { force: true });
    const { sqlite, db } = openControlDb(path, { migrate: true });
    const mine: { sqlite: Database; path: string; srv?: Srv; admin?: Admin } = { sqlite, path };
    current = mine;

    let clock = 0;
    const now = () => clock;
    // model id -> UUID v7. Tasks, workers and sessions get one id each per trace; a lease id gets the id the code
    // returned for the claim the model gave it, and before that a stable UUID with no row (an unknown lease id).
    const taskUuid = new Map<number, string>([...TASKS, UNKNOWN_TASK].map((t) => [t, newId()]));
    const workerUuid = new Map<number, string>(WORKERS.map((w) => [w, newId()]));
    const sessionUuid = new Map<number, string>(SESSION_IDS.map((x) => [x, newId()]));
    const leaseUuid = new Map<number, string>(LEASE_IDS.map((l) => [l, newId()]));
    const eventUuid = new Map<number, string>(EVENT_IDS.map((e) => [e, newId()]));
    const attemptOf = new Map<string, number>(); // lease uuid -> tasks.attempts read right after its claim committed
    const back = (m: Map<number, string>) => new Map([...m].map(([k, v]) => [v, k]));
    const id = (m: Map<number, string>, k: bigint): string => {
      const v = m.get(Number(k));
      if (v === undefined) throw new Error(`no uuid for model id ${k}`);
      return v;
    };

    // ---- observation: every row of the four in-scope tables, by raw SQL
    type Tables = { tasks: Map<Plain, Plain>; leases: Map<Plain, Plain>; sessions: Map<Plain, Plain>; events: Plain };
    const observe = (): Tables => {
      const tBack = back(taskUuid);
      const eBack = back(eventUuid);
      const wBack = back(workerUuid);
      const sBack = back(sessionUuid);
      const lBack = back(leaseUuid);
      const ref = (m: Map<string, number>, u: string): Plain => m.get(u) ?? `UNMAPPED(${u})`;

      const taskRows = sqlite.query<TaskRow, []>("SELECT id, status, attempts FROM tasks").all();
      const tasks = new Map<Plain, Plain>();
      for (const r of taskRows) {
        tasks.set(ref(tBack, r.id), { status: enumOf(TASK_STATUS, r.status, "NULL"), attempts: r.attempts });
      }

      const leaseRows = sqlite
        .query<LeaseRow, []>("SELECT id, task_id, worker_id, expires_at, released_at, release_reason FROM leases")
        .all();
      const byLease = new Map(leaseRows.map((r) => [r.id, r]));
      const leases = new Map<Plain, Plain>();
      for (const l of LEASE_IDS) {
        const r = byLease.get(id(leaseUuid, BigInt(l)));
        leases.set(
          l,
          r === undefined
            ? { created: false, taskId: 0, workerId: 0, expiresAt: 0, released: false, releaseReason: "RNull", attempt: 0 }
            : {
                created: true,
                taskId: ref(tBack, r.task_id),
                workerId: ref(wBack, r.worker_id),
                expiresAt: r.expires_at,
                released: r.released_at !== null,
                releaseReason: enumOf(REASON, r.release_reason, "RNull"),
                attempt: attemptOf.get(r.id) ?? `UNRECORDED(${r.id})`,
              },
        );
      }
      for (const r of leaseRows) if (!lBack.has(r.id)) leases.set(`UNMAPPED(${r.id})`, r.task_id);

      const sessionRows = sqlite.query<SessionRow, []>("SELECT id, task_id, lease_id, worker_id, status, result FROM sessions").all();
      const bySession = new Map(sessionRows.map((r) => [r.id, r]));
      const sessions = new Map<Plain, Plain>();
      for (const x of SESSION_IDS) {
        const r = bySession.get(id(sessionUuid, BigInt(x)));
        sessions.set(
          x,
          r === undefined
            ? { opened: false, taskId: 0, leaseId: 0, workerId: 0, status: "SRunning", result: "PNone" }
            : {
                opened: true,
                taskId: ref(tBack, r.task_id),
                leaseId: ref(lBack, r.lease_id),
                workerId: ref(wBack, r.worker_id),
                status: enumOf(SESSION_STATUS, r.status, "NULL"),
                result: payloadOf(r.result),
              },
        );
      }
      for (const r of sessionRows) if (!sBack.has(r.id)) sessions.set(`UNMAPPED(${r.id})`, r.task_id);

      // storage order: rowid (readTranscript, sessions.ts, orders a session's events by rowid)
      const eventRows = sqlite.query<EventRow, []>("SELECT id, session_id, type, payload FROM events ORDER BY rowid").all();
      const events: Plain = eventRows.map((r) => ({
        id: ref(eBack, r.id),
        sessionId: ref(sBack, r.session_id),
        isResult: r.type === "result",
        payload: r.type === "result" ? payloadOf(r.payload) : "PNone",
      }));
      return { tasks, leases, sessions, events };
    };
    const leaseObs = (t: Tables, l: number) => t.leases.get(l) as LeaseObs;
    // model.qnt activeLeases on an observation: created, unreleased leases of task t
    const activeOf = (t: Tables, task: number) =>
      LEASE_IDS.filter((l) => {
        const x = leaseObs(t, l);
        return x.created && !x.released && x.taskId === task;
      });
    // an unreleased lease of the task past its expiresAt by the clock (what RA' records first)
    const deadOf = (t: Tables, task: number) => activeOf(t, task).filter((l) => leaseObs(t, l).expiresAt <= clock);

    // ---- the ghost variables the driver keeps
    const req = (kind: Kind, worker: bigint | number, task: bigint | number, lease: bigint | number, session: bigint | number) => ({
      kind,
      worker: Number(worker),
      task: Number(task),
      lease: Number(lease),
      session: Number(session),
    });
    let prev: Tables = observe();
    let prevNow = 0;
    let lastReq = req("KInit", 0, 0, 0, 0);
    let lastBatch: Plain = [];
    let outcome = "init";
    let replyTask = new Set<Plain>();
    let replySess = new Set<Plain>();
    let shownExp = new Set<number>();
    let prevShownExp = new Set<number>();
    let shownFail = new Set<number>();
    let prevShownFail = new Set<number>();

    /** model.qnt obsEnded/obsFailed on the code's reply: what this step showed ended or failed */
    const record = () => {
      prevShownExp = shownExp;
      prevShownFail = shownFail;
      const r = lastReq;
      if (r.kind === "KClock") return; // env_clock keeps the history unchanged
      const ended = new Set(shownExp);
      if (outcome === "fail:lease_expired" && ["KRenew", "KOpen", "KIngest"].includes(r.kind) && LEASE_IDS.includes(r.lease))
        ended.add(r.lease);
      const shows =
        (r.kind === "KClaim" && (outcome === "fail:lease_expired" || outcome === "ok")) ||
        (replyTask.size > 0 && !replyTask.has("TLeased") && !replyTask.has("TRunning"));
      if (shows && TASKS.includes(r.task) && ["KClaim", "KCancel", "KRead"].includes(r.kind))
        for (const l of activeOf(prev, r.task)) ended.add(l);
      shownExp = ended;
      const failed = new Set(shownFail);
      if (TASKS.includes(r.task) && replyTask.size === 1 && replyTask.has("TFailed")) failed.add(r.task);
      shownFail = failed;
    };
    const begin = (name: string, r: ReturnType<typeof req>, batch: Plain) => {
      counters.steps++;
      bump(counters.actions, name);
      prev = observe();
      prevNow = clock;
      lastReq = r;
      lastBatch = batch;
      replyTask = new Set();
      replySess = new Set();
    };
    // a thrown transaction rolled back (server.ts handler catch); no model outcome has this label: `throw:<message>`
    // every action: snapshot the tables and the clock first (prev*), then dispatch
    const step = (name: string, r: ReturnType<typeof req>, batch: Plain, run: () => string) => {
      begin(name, r, batch);
      try {
        outcome = run();
      } catch (e) {
        outcome = `throw:${e instanceof Error ? e.message : String(e)}`;
      }
      record();
    };
    // the task status a Fail's detail carries (claim not_queued, cancel bad_state)
    const detailStatus = (r: CodeResult, reason: string) => {
      if (!r.ok && r.reason === reason) replyTask = new Set([enumOf(TASK_STATUS, r.detail ?? null, "NULL")]);
    };
    // worker hello (server.ts hello) or socket close: the environment's admission choice
    const hello = (w: string, admit: boolean) =>
      sqlite
        .query(
          "UPDATE workers SET tags = '[]', runners = '[\"claude\"]', capacity = '{\"slots\":1024}', status = ?, last_seen_at = ? WHERE id = ?",
        )
        .run(admit ? "online" : "offline", clock, w);
    // the real control server on this trace's database, started at the trace's first read. Its constructor marks
    // every worker offline (server.ts, after the bind); every claim sets its worker's presence first (hello), so that
    // write never reaches a model step.
    const adminOf = async (): Promise<Admin> => {
      if (mine.admin) return mine.admin;
      const srv = createControlServer({
        db,
        adminToken: ADMIN_TOKEN,
        port: 0,
        now,
        leaseTtlMs: TTL,
        sweepIntervalMs: 0,
        maxAttempts: MAX_ATTEMPTS,
        log: () => {},
      });
      mine.srv = srv;
      const admin = (await AdminClient.connect(srv.url, ADMIN_TOKEN)) as object as Admin;
      mine.admin = admin;
      return admin;
    };

    return {
      init: () => {
        counters.steps++;
        bump(counters.actions, "init");
        // worker.add for each worker of the instance, then createTask (the model's init)
        for (const w of workerUuid.values()) {
          sqlite
            .query(
              "INSERT INTO workers (id, host, tags, runners, capacity, token_hash, status) VALUES (?, 'localhost', '[]', '[\"claude\"]', '{\"slots\":1024}', ?, 'offline')",
            )
            .run(w, newId());
        }
        for (const t of TASKS) {
          const r = createTask(db, { id: id(taskUuid, BigInt(t)), title: `task ${t}`, prompt: "p", repo: "/r", now });
          if (!r.ok) throw new Error(`createTask failed: ${r.reason}`);
        }
        prev = observe();
        prevNow = clock;
        lastReq = req("KInit", 0, 0, 0, 0);
        lastBatch = [];
        outcome = "init";
      },

      env_claim: ({ t, w, admit, id: newLease }) =>
        step("env_claim", req("KClaim", w, t, 0, 0), [], () => {
          const f = WorkerFrame.parse({ t: "claim", rid: newId(), task_id: id(taskUuid, t) });
          if (f.t !== "claim") throw new Error("frame");
          const workerId = id(workerUuid, w);
          hello(workerId, admit);
          if (TASKS.includes(Number(t)) && deadOf(prev, Number(t)).length) bump(counters.reach, "claim sees a dead lease");
          const r = claim(db, { taskId: f.task_id, workerId, ttlMs: TTL, now, maxAttempts: MAX_ATTEMPTS });
          detailStatus(r, "not_queued");
          if (!r.ok) return failLabel(r);
          if (r.replay !== true) {
            leaseUuid.set(Number(newLease), r.leaseId);
            const row = sqlite.query<{ attempts: number }, [string]>("SELECT attempts FROM tasks WHERE id = ?").get(f.task_id);
            attemptOf.set(r.leaseId, row === null ? -1 : row.attempts);
          } else bump(counters.reach, "claim replay");
          // lease_id / expires_at: the task's one unreleased lease and its expiresAt after the step
          const live = sqlite
            .query<{ id: string; expires_at: number }, [string]>(
              "SELECT id, expires_at FROM leases WHERE task_id = ? AND released_at IS NULL",
            )
            .all(f.task_id);
          const bad: string[] = [];
          if (live.length !== 1 || live[0]?.id !== r.leaseId) bad.push("lease_id");
          if (live[0]?.expires_at !== r.expiresAt) bad.push("expires_at");
          return okReplay(r) + bad.map((b) => `!reply:${b}`).join("");
        }),

      env_renew: ({ t, w, l }) =>
        step("env_renew", req("KRenew", w, t, l, 0), [], () => {
          const f = WorkerFrame.parse({ t: "lease_renew", rid: newId(), task_id: id(taskUuid, t), lease_id: id(leaseUuid, l) });
          if (f.t !== "lease_renew") throw new Error("frame");
          const afterBack = outcome === "clock:back";
          const r = renew(db, {
            taskId: f.task_id,
            workerId: id(workerUuid, w),
            leaseId: f.lease_id,
            ttlMs: TTL,
            now,
            maxAttempts: MAX_ATTEMPTS,
          });
          if (!r.ok) {
            if (r.reason === "lease_expired") bump(counters.reach, "renew lease_expired");
            if (afterBack && r.reason === "stale_lease" && r.detail === "expired")
              bump(counters.reach, "renew after clock back stays refused");
            return failLabel(r);
          }
          // expires_at: leases[l].expiresAt after the step
          const row = sqlite.query<{ expires_at: number }, [string]>("SELECT expires_at FROM leases WHERE id = ?").get(f.lease_id);
          if (row !== null && row.expires_at > clock + TTL) bump(counters.reach, "renew keeps a later expiresAt");
          return row?.expires_at === r.expiresAt ? "ok" : "ok!reply:expires_at";
        }),

      env_sessionOpen: ({ x, t, w, l, runnerOk }) =>
        step("env_sessionOpen", req("KOpen", w, t, l, x), [], () => {
          // the task's runner is `any` and the worker advertises claude only: claude passes, pi fails the runner check
          const f = WorkerFrame.parse({
            t: "session_open",
            rid: newId(),
            session_id: id(sessionUuid, x),
            task_id: id(taskUuid, t),
            lease_id: id(leaseUuid, l),
            runner: runnerOk ? "claude" : "pi",
            workspace: null,
          });
          if (f.t !== "session_open") throw new Error("frame");
          return okReplay(
            openSession(db, {
              sessionId: f.session_id,
              taskId: f.task_id,
              workerId: id(workerUuid, w),
              leaseId: f.lease_id,
              runner: f.runner,
              workspace: f.workspace,
              now,
              maxAttempts: MAX_ATTEMPTS,
            }),
          );
        }),

      env_sessionEvents: ({ x, w, l, batch, results, pay }) =>
        step("env_sessionEvents", req("KIngest", w, 0, l, x), batch.map(Number), () => {
          const items = batch
            .map(Number)
            .map((e) =>
              results.has(BigInt(e))
                ? { id: id(eventUuid, BigInt(e)), ts: `t${e}`, type: "result", payload: { status: PAY_STATUS[pay.tag] ?? "bogus" } }
                : { id: id(eventUuid, BigInt(e)), ts: `t${e}`, type: "message", payload: { n: e } },
            );
          const f = WorkerFrame.parse({ t: "session_events", session_id: id(sessionUuid, x), lease_id: id(leaseUuid, l), events: items });
          if (f.t !== "session_events") throw new Error("frame");
          const workerId = id(workerUuid, w);
          const batchIds = [...new Set(f.events.map((e) => e.id))];
          const storedQ = sqlite.query<{ id: string }, [string]>("SELECT id FROM events WHERE session_id = ?");
          const before = new Set(storedQ.all(f.session_id).map((r) => r.id));
          const r = ingestEvents(db, {
            sessionId: f.session_id,
            workerId,
            leaseId: f.lease_id,
            events: f.events,
            now,
            maxAttempts: MAX_ATTEMPTS,
          });
          if (!r.ok) {
            if (r.reason === "bad_frame") bump(counters.reach, "ingest refuses a foreign id (bad_frame)");
            return failLabel(r);
          }
          const label = r.settled !== undefined ? "ok:settled" : r.inserted > 0 ? "ok:stored" : "ok:none";
          bump(counters.reach, `ack ${label}`);
          if (r.inserted > 0 && batchIds.some((i) => before.has(i))) bump(counters.reach, "ingest skips a stored id");
          // ack = the batch's ids stored for the session after the step (batch order), inserted = the session's new
          // rows, settled = sessions[x].status, after the step
          const after = new Set(storedQ.all(f.session_id).map((r) => r.id));
          const s = sqlite
            .query<{ status: string; worker_id: string }, [string]>("SELECT status, worker_id FROM sessions WHERE id = ?")
            .get(f.session_id);
          const stored = batchIds.filter((i) => after.has(i));
          const bad: string[] = [];
          if (stable(r.ack) !== stable(stored)) bad.push("ack");
          if (after.size - before.size !== r.inserted) bad.push("inserted");
          if (r.settled !== undefined && r.settled !== s?.status) bad.push("settled");
          // hello_ok.stored (server.ts hello -> storedFor) for this worker, the batch's ids as its unacked ids
          const hs = storedFor(db, { workerId, sessions: [{ session_id: f.session_id, unacked: batchIds }] });
          const got = Object.fromEntries(Object.entries(hs).map(([k, v]) => [k, [...v].sort()]));
          const want = s?.worker_id === workerId ? { [f.session_id]: [...stored].sort() } : {};
          if (stable(got) !== stable(want)) bad.push("hello_ok.stored");
          else if (stored.length > 0 && s?.worker_id === workerId) bump(counters.reach, "hello_ok.stored names a stored id");
          return label + bad.map((b) => `!reply:${b}`).join("");
        }),

      env_adminCancel: ({ t }) =>
        step("env_adminCancel", req("KCancel", 0, t, 0, 0), [], () => {
          const f = AdminFrame.parse({ t: "task.cancel", rid: newId(), task_id: id(taskUuid, t) });
          if (f.t !== "task.cancel") throw new Error("frame");
          const r = cancel(db, { taskId: f.task_id, now, maxAttempts: MAX_ATTEMPTS });
          detailStatus(r, "bad_state");
          return okReplay(r);
        }),

      // admin task.get through the real server: its reply's task status, and its session's status when that session
      // is the one of the task's active lease before the read (the model's replySess); OBSERVED.tsv
      env_read: async ({ t }) => {
        begin("env_read", req("KRead", 0, t, 0, 0), []);
        try {
          if (TASKS.includes(Number(t)) && deadOf(prev, Number(t)).length) bump(counters.reach, "read sees a dead lease");
          const f = AdminFrame.parse({ t: "task.get", rid: newId(), task_id: id(taskUuid, t) });
          if (f.t !== "task.get") throw new Error("frame");
          const admin = await adminOf();
          const r = await admin.request({ t: f.t, task_id: f.task_id });
          if (r["ok"] !== true) outcome = `fail:${String(r["reason"])}`;
          else {
            const task = r["task"] as { status: string };
            replyTask = new Set([enumOf(TASK_STATUS, task.status, "NULL")]);
            const s = r["session"] as { id: string; status: string } | null;
            const x = s === null ? undefined : back(sessionUuid).get(s.id);
            const act = activeOf(prev, Number(t));
            const sx = x === undefined ? undefined : (prev.sessions.get(x) as SessionObs);
            if (s !== null && sx !== undefined && sx.opened && act.includes(Number(sx.leaseId))) {
              replySess = new Set([enumOf(SESSION_STATUS, s.status, "NULL")]);
            }
            outcome = "ok";
          }
        } catch (e) {
          outcome = `throw:${e instanceof Error ? e.message : String(e)}`;
        }
        record();
      },

      env_sweepTick: () =>
        step("env_sweepTick", req("KSweep", 0, 0, 0, 0), [], () => {
          // the tasks of the leases this sweep may expire, read before it runs
          const due = sqlite
            .query<{ task_id: string }, [number]>("SELECT DISTINCT task_id FROM leases WHERE released_at IS NULL AND expires_at <= ?")
            .all(clock)
            .map((x) => x.task_id)
            .sort();
          const r = sweep(db, { now, maxAttempts: MAX_ATTEMPTS });
          if (r.failed.length) bump(counters.reach, "sweep failed a task");
          // requeued / failed: exactly those tasks, split by their status after the step
          const status = sqlite.query<{ status: string }, [string]>("SELECT status FROM tasks WHERE id = ?");
          const ok =
            stable(due) === stable([...r.requeued, ...r.failed].sort()) &&
            r.requeued.every((x) => status.get(x)?.status === "queued") &&
            r.failed.every((x) => status.get(x)?.status === "failed");
          return (r.requeued.length + r.failed.length > 0 ? "ok:expired" : "ok:none") + (ok ? "" : "!reply:requeued/failed");
        }),

      env_clock: ({ c }) =>
        step("env_clock", req("KClock", 0, 0, 0, 0), [], () => {
          const next = Number(c);
          const label = next < clock ? "clock:back" : next > clock ? "clock:forward" : "clock:same";
          clock = next; // Date.now as the code reads it (types.ts readClock); no code runs
          return label;
        }),

      idle: () => step("idle", req("KIdle", 0, 0, 0, 0), [], () => "idle"),

      getState: (): State => {
        const cur = observe();
        const s: Record<VarName, Plain> = {
          tasks: cur.tasks,
          leases: cur.leases,
          sessions: cur.sessions,
          events: cur.events,
          now: clock,
          prevTasks: prev.tasks,
          prevLeases: prev.leases,
          prevSessions: prev.sessions,
          prevEvents: prev.events,
          prevNow,
          lastReq,
          lastBatch,
          outcome,
          replyTask,
          replySess,
          shownExp: new Set<Plain>(shownExp),
          prevShownExp: new Set<Plain>(prevShownExp),
          shownFail: new Set<Plain>(shownFail),
          prevShownFail: new Set<Plain>(prevShownFail),
        };
        return toState((v) => s[v]);
      },
    };
  },
);

// ---------------------------------------------------------------- state check
function toState(get: (v: VarName) => Plain | undefined): State {
  const out = {} as State;
  for (const v of VARS) {
    const x = get(v);
    if (x === undefined) throw new Error(`state has no variable ${v}`);
    out[v] = canon(x);
  }
  return out;
}
export let lastModelOutcome = "";
/** The state check for traces whose variables are named `<prefix><var>` (rap_min::props::, guided::props:: ...). */
export const makeCheck = (prefix: string) =>
  stateCheck(
    (raw: Record<string, Plain>): State => {
      const keys = Object.keys(raw).sort();
      const want = VARS.map((v) => prefix + v).sort();
      if (stable(keys) !== stable(want)) throw new Error(`spec state keys ${stable(keys)} are not the 19 model variables`);
      const out = toState((v) => raw[prefix + v]);
      const req = out.lastReq;
      const kind = req !== null && typeof req === "object" && !Array.isArray(req) ? req["kind"] : undefined;
      lastModelOutcome = `${String(kind)}/${String(out.outcome)}`;
      bump(counters.modelOutcomes, lastModelOutcome);
      return { ...out, outcome: modelLabel(String(kind), String(out.outcome)) };
    },
    (spec: State, impl: State): boolean => {
      const diffs: string[] = [];
      if (stable(Object.keys(impl).sort()) !== stable([...VARS].sort())) diffs.push(`impl keys ${stable(Object.keys(impl))}`);
      for (const v of VARS) {
        if (stable(spec[v]) !== stable(impl[v])) diffs.push(`  ${v}:\n    model: ${stable(spec[v])}\n    code:  ${stable(impl[v])}`);
      }
      if (diffs.length) console.log(`STATE MISMATCH (model outcome ${lastModelOutcome}):\n${diffs.join("\n")}`);
      return diffs.length === 0;
    },
  );
