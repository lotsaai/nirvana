// quint-connect driver of unit S4-U06: replays ITF traces of this unit's revision of the S3 code-anchored model of U2a
// (../spec/model.qnt) against the real workspaced code at cd2e984: the real worker.db (migrated by the real migrator),
// session store, outbox, tail and supervisor (recover, the recovery gate, spawn, watch, settle with its real drain) on
// a scratch data directory inside this unit. The code is imported from $S4_PACKAGES (default: the repository's
// packages), so a mutated copy can be replayed. The driver plays the environment only: the session child's appends
// and partial lines in every byte shape the model names (shapesOf), the child's publication and death (signals to a
// real child process the supervisor spawned), daemon crashes and restarts, and the control plane's interrupt, hello_ok
// and ack (the calls transport.ts makes for them). getState reads the real state back in the model's shape;
// OBSERVED.tsv lists every model variable and how it is read. Instrumentation (DIVERGENCES.md, "What the driver cannot
// observe"): two SQLite triggers record every outbox insert and every 'running' transition; the supervisor's
// tail.watch timer is replaced by the trace's own engine_tailRead/engine_tailCommit/engine_tailWait steps, which run
// real passes of the daemon life's one tail instance (the one settle drains with, so the over-long scan hint is
// shared as in the daemon); the fault hook "settle:start" holds each settle until the trace's engine_settle step;
// quiesce does not kill (model abstraction A9).
import { Database } from "bun:sqlite";
import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { defineDriver, stateCheck } from "@firfi/quint-connect";
import type * as ZodMod from "../../../../packages/protocol/node_modules/zod/index.js";
import type * as IdsMod from "../../../../packages/protocol/src/ids.ts";
import type { Json } from "../../../../packages/protocol/src/json.ts";
import type * as ConfigMod from "../../../../packages/workspaced/src/config.ts";
import type * as DbMod from "../../../../packages/workspaced/src/db.ts";
import type * as IdentityMod from "../../../../packages/workspaced/src/identity.ts";
import type * as OutboxMod from "../../../../packages/workspaced/src/outbox.ts";
import type * as RedactMod from "../../../../packages/workspaced/src/redact.ts";
import type * as StoreMod from "../../../../packages/workspaced/src/store.ts";
import type * as SupervisorMod from "../../../../packages/workspaced/src/supervisor.ts";
import type * as TailMod from "../../../../packages/workspaced/src/tail.ts";

// Dynamic imports: the code root is chosen at run time ($S4_PACKAGES points at a mutated checkout's packages).
export const PKG = resolve(process.env["S4_PACKAGES"] ?? join(import.meta.dir, "../../../../packages"));
const WS = join(PKG, "workspaced/src");
// zod too: a static relative path breaks when this package is replayed from a deeper working copy (unit R4-U02).
const { z }: typeof ZodMod = await import(join(PKG, "protocol/node_modules/zod/index.js"));
const { newId, isUuidV7 }: typeof IdsMod = await import(join(PKG, "protocol/src/ids.ts"));
const { sessionDir }: typeof ConfigMod = await import(join(WS, "config.ts"));
const { openWorkerDb }: typeof DbMod = await import(join(WS, "db.ts"));
const { leaderStatus, readChildIdentity, readProcStat }: typeof IdentityMod = await import(join(WS, "identity.ts"));
const { createOutbox }: typeof OutboxMod = await import(join(WS, "outbox.ts"));
const { createRedactor }: typeof RedactMod = await import(join(WS, "redact.ts"));
const { createSessionStore }: typeof StoreMod = await import(join(WS, "store.ts"));
const { createSupervisor }: typeof SupervisorMod = await import(join(WS, "supervisor.ts"));
const { createTail, EVENTS_FILE }: typeof TailMod = await import(join(WS, "tail.ts"));
type WorkspacedConfig = ConfigMod.WorkspacedConfig;
type WorkerDb = DbMod.WorkerDb;
type Outbox = OutboxMod.Outbox;
type SessionStore = StoreMod.SessionStore;
type Supervisor = SupervisorMod.Supervisor;
type Tail = TailMod.Tail;

// ---- the instance the traces come from (../spec/instance.qnt, ../spec/campaign.qnt): SESSIONS = Set("s1")
const SESSIONS = ["s1"];
// The tail's limits in the replay: small, so an over-long line (OVERLONG_BYTES) takes the over-long path
// (tail.ts:156-160, 106-137) and the window grows (tail.ts:142-145); every other line shape is shorter than CHUNK, so
// two lines fit one window. linesPerTx 1: engine_tailCommit of n lines is n single-line pass iterations (D2).
const CHUNK = 128;
const MAX_LINE = 256;
const OVERLONG_BYTES = 600;
/** The state is quiet once nothing the driver can see changed for this long (the code's own loops poll at 2-5 ms). */
const QUIET_MS = 40;
const QUIET_LIMIT_MS = 10_000;

// ---- the model's state, validated whole: strict, every variable. ITF keys are qualified by the main module
// (`instance::props::events`); `unqualify` strips that one qualifier and refuses a key without it.
const Line = z.object({ kind: z.string(), pay: z.bigint(), id: z.string() }).strict();
const Item = z.object({ id: z.string(), itype: z.string(), pay: z.bigint() }).strict();
const Win = z.object({ from: z.bigint(), n: z.bigint(), seen: z.bigint() }).strict();
const per = <T extends ZodMod.ZodType>(v: T) => z.map(z.string(), v);
const SpecState = z
  .object({
    events: per(z.array(Line)),
    partial: per(Line),
    childAlive: per(z.boolean()),
    written: per(z.bigint()),
    logOffset: per(z.bigint()),
    resultQueued: per(z.boolean()),
    state: per(z.string()),
    enqueued: per(z.array(Item)),
    window: per(Win),
    daemonUp: z.boolean(),
    crashes: z.bigint(),
    interrupts: z.bigint(),
    pendingAtCrash: per(z.bigint()),
    recorded: per(z.boolean()),
    published: per(z.boolean()),
    gated: per(z.boolean()),
    confirmed: z.boolean(),
    released: per(z.boolean()),
  })
  .strict();
type Spec = ZodMod.infer<typeof SpecState>;
const QUALIFIED = /^[A-Za-z_][A-Za-z0-9_]*::props::([A-Za-z]+)$/u;
function unqualify(raw: object): object {
  return Object.fromEntries(
    Object.entries(raw).map(([k, v]) => {
      const m = QUALIFIED.exec(k);
      if (!m?.[1]) throw new Error(`unexpected state key ${k}`);
      return [m[1], v];
    }),
  );
}

/** One session's compared variables (OBSERVED.tsv, compared = yes), in a fixed key order. */
export type SessionObs = {
  events: { kind: string; pay: number; id: string }[];
  partial: { kind: string; pay: number; id: string };
  childAlive: boolean;
  logOffset: number;
  resultQueued: boolean;
  state: string;
  enqueued: { id: string; itype: string; pay: number }[];
  recorded: boolean;
  published: boolean;
};
export type Obs = { [session: string]: SessionObs };

const at = <V>(m: Map<string, V>, s: string): V => {
  const v = m.get(s);
  if (v === undefined) throw new Error(`model state has no entry for session ${s}`);
  return v;
};

/**
 * Ids are compared with == only (model header): both sides are renamed by first occurrence (sessions in order; each
 * session's complete lines, partial line, then outbox items) to `#1`, `#2`, ..., so the model's `e1..e4` and the
 * code's UUIDs compare by their equality pattern: which item carries which line's id, and which ids are fresh.
 */
function canonical(obs: Obs): Obs {
  const names = new Map<string, string>();
  const name = (id: string) => {
    if (id === "") return "";
    let n = names.get(id);
    if (n === undefined) {
      n = `#${names.size + 1}`;
      names.set(id, n);
    }
    return n;
  };
  const out: Obs = {};
  for (const [s, o] of Object.entries(obs)) {
    const events = o.events.map((l) => ({ ...l, id: name(l.id) }));
    const partial = { ...o.partial, id: name(o.partial.id) };
    out[s] = { ...o, events, partial, enqueued: o.enqueued.map((i) => ({ id: name(i.id), itype: i.itype, pay: i.pay })) };
  }
  return out;
}

/** The model state projected on the compared variables. A partial line of kind "empty" has written no byte yet. */
export function project(spec: Spec): Obs {
  const out: Obs = {};
  for (const s of SESSIONS) {
    const partial = at(spec.partial, s);
    out[s] = {
      events: at(spec.events, s).map((l) => ({ kind: l.kind, pay: Number(l.pay), id: l.id })),
      partial:
        partial.kind === "empty" ? { kind: "none", pay: 0, id: "" } : { kind: partial.kind, pay: Number(partial.pay), id: partial.id },
      childAlive: at(spec.childAlive, s),
      logOffset: Number(at(spec.logOffset, s)),
      resultQueued: at(spec.resultQueued, s),
      state: at(spec.state, s),
      enqueued: at(spec.enqueued, s).map((i) => ({ id: i.id, itype: i.itype, pay: Number(i.pay) })),
      recorded: at(spec.recorded, s),
      published: at(spec.published, s),
    };
  }
  return canonical(out);
}

export const check = stateCheck(
  (raw: object) => project(SpecState.parse(unqualify(raw))),
  (spec: Obs, impl: Obs) => JSON.stringify(spec) === JSON.stringify(impl),
);

// ---- the bytes the environment writes, one table row per shape of ../code/model.qnt shapesOf (without the newline).
// Each carries the model's pay where the shape has room for it; an empty line and a bare CR carry none (their pay is
// their position, which equals the model's pay: lines are started in order and only the last one can be partial).
// Every JSON object shape but noId and badId carries a fresh UUID v7 (the adapter's event id, session-child.ts:79);
// only a valid line's id is state (an invalid line's id is never used: its invalid_line gets a fresh one).
const TS = "2026-12-18T00:00:00.000Z";
const SHAPES: { [shape: string]: { kind: string; text: (pay: number, id: string) => string } } = {
  plain: { kind: "valid", text: (pay, id) => JSON.stringify({ id, type: "ev", payload: { pay } }) },
  ts: { kind: "valid", text: (pay, id) => JSON.stringify({ id, ts: TS, type: "ev", payload: { pay } }) },
  crlf: { kind: "valid", text: (pay, id) => `${JSON.stringify({ id, type: "ev", payload: { pay } })}\r` },
  nonJson: { kind: "invalid", text: (pay) => `#invalid pay=${pay}` },
  nonObject: { kind: "invalid", text: (pay) => JSON.stringify(["pay", pay]) },
  noId: { kind: "invalid", text: (pay) => JSON.stringify({ type: "ev", payload: { pay } }) },
  badId: { kind: "invalid", text: (pay) => JSON.stringify({ id: `not-a-uuid-${pay}`, type: "ev", payload: { pay } }) },
  type0: { kind: "invalid", text: (pay, id) => JSON.stringify({ id, type: "", payload: { pay } }) },
  type65: { kind: "invalid", text: (pay, id) => JSON.stringify({ id, type: "t".repeat(65), payload: { pay } }) },
  typeResult: { kind: "invalid", text: (pay, id) => JSON.stringify({ id, type: "result", payload: { pay } }) },
  bareCr: { kind: "invalid", text: () => "\r" },
  // a well-formed event, but longer than maxLineBytes: only the over-long path makes it invalid_line
  overlong: {
    kind: "invalid",
    text: (pay, id) => {
      const head = JSON.stringify({ id, type: "ev", payload: { pay, pad: "" } });
      return JSON.stringify({ id, type: "ev", payload: { pay, pad: "x".repeat(OVERLONG_BYTES - head.length) } });
    },
  },
  bare: { kind: "empty", text: () => "" },
};
function lineText(kind: string, shape: string, pay: number): string {
  const row = SHAPES[shape];
  if (!row || row.kind !== kind) throw new Error(`shape ${shape} is not a shape of kind ${kind}`);
  return row.text(pay, newId());
}
const EvLine = z
  .object({
    id: z.string().optional(),
    ts: z.literal(TS).optional(),
    type: z.string(),
    payload: z.object({ pay: z.number(), pad: z.string().optional() }).strict(),
  })
  .strict();
const INVALID = /^#invalid pay=(\d+)$/u;
type Classified = { kind: string; pay: number; id: string };
/** The kind, pay and (valid lines only) event id of a line's bytes (the inverse of SHAPES). */
function classify(text: string, position: number): Classified {
  if (text === "") return { kind: "empty", pay: position, id: "" };
  if (text === "\r") return { kind: "invalid", pay: position, id: "" };
  const m = INVALID.exec(text);
  if (m) return { kind: "invalid", pay: Number(m[1]), id: "" };
  const body = text.endsWith("\r") ? text.slice(0, -1) : text;
  try {
    const v: Json = JSON.parse(body);
    if (Array.isArray(v) && v.length === 2 && v[0] === "pay" && typeof v[1] === "number") return { kind: "invalid", pay: v[1], id: "" };
    const e = EvLine.safeParse(v);
    if (e.success) {
      const id = e.data.id;
      if (e.data.type === "ev" && Buffer.byteLength(text) <= MAX_LINE && id !== undefined && isUuidV7(id))
        return { kind: "valid", pay: e.data.payload.pay, id };
      return { kind: "invalid", pay: e.data.payload.pay, id: "" };
    }
  } catch {}
  return { kind: `unrecognised bytes ${JSON.stringify(text.slice(0, 80))}`, pay: -1, id: "" };
}

// ---- per-trace context
type Child = { pid: number; start: number | null };
type Sess = {
  name: string;
  id: string;
  dir: string;
  /** The model's `written`: lines the environment has started (it numbers the pay). Environment bookkeeping only. */
  written: number;
  /** Shapes of the lines started, in file order (the last one may still be partial). Environment bookkeeping only. */
  shapes: string[];
  /** n of a tail pass between engine_tailRead and engine_tailCommit (the model's window.n). */
  window: number | undefined;
  /** Session children in the order they became ready; the last one is the one the supervisor's spawn loop watches. */
  children: Child[];
};
type Life = {
  sqlite: Database;
  db: WorkerDb;
  store: SessionStore;
  outbox: Outbox;
  /** The daemon life's one tail: the supervisor's (settle's drainAll) and the trace's passes. */
  tail: Tail;
  supervisor: Supervisor;
  /** settle:start fault points reached in this daemon life, by session id, each waiting for engine_settle. */
  holds: Map<string, () => void>;
};
type Trace = {
  index: number;
  root: string;
  config: WorkspacedConfig;
  dbPath: string;
  sessions: Sess[];
  life: Life | null;
  observer: Database | null;
  spawned: number;
  log: string[];
  actions: string[];
};

export type DriverOptions = { scratch: string };
/**
 * Reach counters: the code branches the red team found unreplayed (S5-U02 tickets), and the seq-free code's line
 * without a usable id (tail.ts:44) consumed into an invalid_line with a fresh id; run.ts requires each > 0.
 */
export const reach = {
  settleWithLinesPending: 0,
  partialOnlyWindow: 0,
  overlongLineConsumed: 0,
  reservedTypeLineConsumed: 0,
  noUsableIdLineConsumed: 0,
};
export const stats = { traces: 0, steps: 0, pids: [] as number[], errors: [] as string[], counts: {} as { [action: string]: number } };
let current: Trace | null = null;

const TRIGGERS = `
CREATE TABLE IF NOT EXISTS mbt_inserted (rid INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT NOT NULL, id TEXT NOT NULL, type TEXT NOT NULL, payload TEXT NOT NULL);
CREATE TRIGGER IF NOT EXISTS mbt_outbox_insert AFTER INSERT ON outbox BEGIN
  INSERT INTO mbt_inserted (session_id, id, type, payload) VALUES (NEW.session_id, NEW.id, NEW.type, NEW.payload);
END;
CREATE TABLE IF NOT EXISTS mbt_recorded (session_id TEXT PRIMARY KEY);
CREATE TRIGGER IF NOT EXISTS mbt_running AFTER UPDATE OF state ON sessions WHEN NEW.state = 'running' BEGIN
  INSERT OR IGNORE INTO mbt_recorded (session_id) VALUES (NEW.id);
END;
`;

// The session child the supervisor spawns (SupervisorOptions.childScript), written into the scratch directory so that
// it imports publishIdentity from $S4_PACKAGES (the supervisor gives the child a fixed environment). The real child
// (session-child.ts) publishes at once and then runs an agent; here the driver plays the environment, so this child
// waits for it: SIGUSR1 runs the real publishIdentity (session-child.ts:22-41, link() single winner), SIGKILL from the
// driver is the leader's exit. It never writes events.jsonl: the driver appends the lines the trace names.
const childSource = () => `import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { publishIdentity } from ${JSON.stringify(join(WS, "session-child.ts"))};
const dir = process.argv[2];
if (!dir) process.exit(2);
process.on("SIGUSR1", () => {
  writeFileSync(join(dir, \`published.\${process.pid}\`), publishIdentity(dir));
});
writeFileSync(join(dir, \`ready.\${process.pid}\`), "");
setInterval(() => {}, 1 << 30);
`;

async function waitFor(fn: () => boolean, what: string): Promise<void> {
  const end = Date.now() + QUIET_LIMIT_MS;
  while (!fn()) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await Bun.sleep(2);
  }
}
const sess = (t: Trace, name: string): Sess => {
  const s = t.sessions.find((x) => x.name === name);
  if (!s) throw new Error(`no session ${name}`);
  return s;
};
const lifeOf = (t: Trace): Life => {
  if (!t.life) throw new Error("the daemon is down");
  return t.life;
};
const killPid = (pid: number) => {
  try {
    process.kill(pid, "SIGKILL");
  } catch {}
};

/** Children that became ready since the last scan. A newer child retires an older unpublished one (abstraction A3). */
function scanChildren(t: Trace): void {
  for (const s of t.sessions) {
    let names: string[];
    try {
      names = readdirSync(s.dir);
    } catch {
      continue;
    }
    for (const n of names) {
      if (!n.startsWith("ready.")) continue;
      const pid = Number(n.slice(6));
      if (s.children.some((c) => c.pid === pid)) continue;
      if (!readChildIdentity(s.dir)) for (const old of s.children) killPid(old.pid);
      s.children.push({ pid, start: readProcStat(pid)?.start ?? null });
      stats.pids.push(pid);
    }
  }
}
const readyCount = (t: Trace) => t.sessions.reduce((n, s) => n + s.children.length, 0);

/** The model's child: the publisher once child.pid exists, else the newest child the supervisor started. */
function modelChild(s: Sess): Child | null {
  const ident = readChildIdentity(s.dir);
  if (ident) return { pid: ident.pid, start: ident.pid_start };
  return s.children.at(-1) ?? null;
}

function signature(t: Trace): string {
  const o = observerOf(t);
  const rows = o.query("SELECT * FROM sessions ORDER BY id").all();
  const n = o.query("SELECT count(*) AS n FROM mbt_inserted").get();
  const sizes = t.sessions.map((s) => fileBytes(s).length);
  return JSON.stringify([rows, n, sizes, t.spawned, readyCount(t), t.life ? [...t.life.holds.keys()] : null]);
}

/** Let the code's own loops run until nothing the driver can see changes and every started child is ready. */
async function quiet(t: Trace): Promise<void> {
  const end = Date.now() + QUIET_LIMIT_MS;
  let last = "";
  let since = Date.now();
  for (;;) {
    await Bun.sleep(5);
    scanChildren(t);
    const sig = signature(t);
    if (sig !== last) {
      last = sig;
      since = Date.now();
    } else if (readyCount(t) === t.spawned && Date.now() - since >= QUIET_MS) return;
    if (Date.now() > end) throw new Error(`no quiet state: ${t.spawned} children started, ${readyCount(t)} ready`);
  }
}

function observerOf(t: Trace): Database {
  if (!t.observer) throw new Error("no observer connection");
  return t.observer;
}

function fileBytes(s: Sess): Buffer {
  try {
    return readFileSync(join(s.dir, EVENTS_FILE));
  } catch {
    return Buffer.alloc(0);
  }
}
const newlines = (b: Uint8Array) => b.reduce((n, x) => (x === 10 ? n + 1 : n), 0);

const RowObs = z.object({
  id: z.string(),
  state: z.string(),
  dir: z.string(),
  log_offset: z.number(),
  result_queued: z.number(),
});
const InsertedObs = z.object({ id: z.string(), type: z.string(), payload: z.string() });
const EventPayload = z.object({ pay: z.number(), pad: z.string().optional() }).strict();
const rowOf = (t: Trace, s: Sess) =>
  RowObs.parse(observerOf(t).query("SELECT id, state, dir, log_offset, result_queued FROM sessions WHERE id = ?").get(s.id));

/** The real state in the model's shape (OBSERVED.tsv). */
export function observe(t: Trace): Obs {
  const o = observerOf(t);
  const out: Obs = {};
  for (const s of t.sessions) {
    const row = rowOf(t, s);
    const bytes = fileBytes(s);
    const text = bytes.toString("utf8");
    const cut = text.lastIndexOf("\n");
    const complete = cut < 0 ? [] : text.slice(0, cut).split("\n");
    const rest = text.slice(cut + 1);
    let logOffset = -1; // not on a line boundary
    if (row.log_offset === 0) logOffset = 0;
    else if (row.log_offset <= bytes.length && bytes[row.log_offset - 1] === 10) logOffset = newlines(bytes.subarray(0, row.log_offset));
    const enqueued = o
      .query("SELECT id, type, payload FROM mbt_inserted WHERE session_id = ? ORDER BY rid")
      .all(s.id)
      .map((r) => {
        const i = InsertedObs.parse(r);
        if (i.type === "invalid_line") return { id: i.id, itype: "invalid_line", pay: 0 };
        if (i.type === "ev") {
          const p = EventPayload.safeParse(JSON.parse(i.payload));
          return { id: i.id, itype: "event", pay: p.success ? p.data.pay : -1 };
        }
        // the terminal item (pay 0 in the model), or any other type, kept as the code wrote it
        return { id: i.id, itype: i.type, pay: 0 };
      });
    const child = modelChild(s);
    out[s.name] = {
      events: complete.map((l, i) => classify(l, i + 1)),
      partial: rest === "" ? { kind: "none", pay: 0, id: "" } : classify(rest, complete.length + 1),
      childAlive: child !== null && child.start !== null && leaderStatus({ pid: child.pid, pidStart: child.start }) === "alive",
      logOffset,
      resultQueued: row.result_queued !== 0,
      state: ["claimed", "preparing", "spawning", "running"].includes(row.state) ? "running" : row.state,
      enqueued,
      recorded: o.query("SELECT 1 AS x FROM mbt_recorded WHERE session_id = ?").get(s.id) !== null,
      published: readChildIdentity(row.dir) !== null,
    };
  }
  return canonical(out);
}

/** One daemon life: what createDaemon wires (daemon.ts:34-70), without the transport, on the trace's data dir. */
function startLife(t: Trace, o: DriverOptions): Life {
  const { sqlite, db } = openWorkerDb(t.dbPath, { migrate: true });
  const store = createSessionStore(db);
  const outbox = createOutbox(db, { redact: createRedactor([t.config.token]) });
  const log = (m: string) => void t.log.push(m);
  const tail = createTail({ db, outbox, store, linesPerTx: 1, chunkBytes: CHUNK, maxLineBytes: MAX_LINE, log });
  const holds = new Map<string, () => void>();
  const supervisor = createSupervisor({
    config: t.config,
    store,
    outbox,
    // the watch's timer passes are the trace's tail steps (on this same instance); drainAll is the real one
    tail: { ...tail, watch: () => () => {} },
    workspaces: {
      create: async () => {
        throw new Error("prepare is outside U2a");
      },
      checkpoint: async () => {},
    },
    childScript: join(o.scratch, "child.ts"),
    credentialSource: {},
    timing: { pollMs: 5 },
    quiesce: async () => ({ quiescent: true, remaining: [] }),
    faults: {
      at: (point, id) => {
        if (point === "spawned") t.spawned++;
        if (point === "settle:start") {
          const { promise, resolve } = Promise.withResolvers<undefined>();
          holds.set(id, () => resolve(undefined));
          return promise;
        }
      },
    },
    log,
  });
  return { sqlite, db, store, outbox, tail, supervisor, holds };
}

/** Lines of the given shape that the code consumed (complete lines before log_offset). */
function consumed(t: Trace, s: Sess, shape: string): number {
  const row = rowOf(t, s);
  const n = newlines(fileBytes(s).subarray(0, row.log_offset));
  return s.shapes.slice(0, n).filter((x) => x === shape).length;
}

async function endTrace(t: Trace, keep: boolean): Promise<void> {
  if (t.life) {
    await t.life.supervisor.stop();
    t.life.sqlite.close();
    t.life = null;
  }
  for (const s of t.sessions) for (const c of s.children) killPid(c.pid);
  if (t.observer) {
    for (const s of t.sessions) {
      reach.overlongLineConsumed += consumed(t, s, "overlong");
      reach.reservedTypeLineConsumed += consumed(t, s, "typeResult");
      reach.noUsableIdLineConsumed += consumed(t, s, "noId") + consumed(t, s, "badId");
    }
    t.observer.close();
  }
  t.observer = null;
  if (!keep) rmSync(t.root, { recursive: true, force: true });
}

/** Stop the last trace's daemon and children; keep its directory when it failed. */
export async function finish(keep: boolean): Promise<void> {
  if (current) await endTrace(current, keep);
  current = null;
}

export function makeDriver(o: DriverOptions) {
  writeFileSync(join(o.scratch, "child.ts"), childSource());
  return defineDriver(
    {
      init: {},
      env_childPublish: { s: z.string() },
      env_appendLine: { s: z.string(), kind: z.string(), shape: z.string() },
      env_startPartial: { s: z.string(), kind: z.string(), shape: z.string() },
      env_finishPartial: { s: z.string() },
      env_childExit: { s: z.string() },
      env_crash: {},
      env_interrupt: { s: z.string() },
      env_helloOk: {},
      env_ackResult: { s: z.string() },
      engine_tailRead: { s: z.string(), n: z.bigint() },
      engine_tailCommit: { s: z.string() },
      engine_tailWait: { s: z.string() },
      engine_settle: { s: z.string() },
      engine_restart: {},
      idle: {},
    },
    () => {
      const index = stats.traces++;
      const root = join(o.scratch, `t${index}`);
      const config: WorkspacedConfig = {
        name: "w1",
        token: `mbt-token-${newId()}`,
        cpUrl: "ws://127.0.0.1:9/ws",
        dataDir: root,
        checkoutsDir: join(root, "checkouts"),
        worktreesDir: join(root, "ws"),
        slots: 1,
        tags: [],
        runners: ["claude"],
        credentialEnv: [],
        version: "s4-u06",
      };
      const t: Trace = {
        index,
        root,
        config,
        dbPath: join(root, "worker-w1", "worker.db"),
        sessions: [],
        life: null,
        observer: null,
        spawned: 0,
        log: [],
        actions: [],
      };
      const step = async (name: string, body: () => void | Promise<void>) => {
        t.actions.push(name);
        stats.steps++;
        stats.counts[name] = (stats.counts[name] ?? 0) + 1;
        await body();
        await quiet(t);
      };
      const eventsOf = (s: Sess) => join(s.dir, EVENTS_FILE);
      /** Bytes past log_offset: complete lines, and whether a partial line follows them. */
      const pending = (s: Sess) => {
        const rest = fileBytes(s).subarray(rowOf(t, s).log_offset);
        return { lines: newlines(rest), partial: rest.length > 0 && rest.at(-1) !== 10 };
      };
      return {
        // the row is 'spawning' with a workspace and the daemon (life 1, which claimed it: nothing unconfirmed)
        // drives it into spawn, which starts the child (supervisor.ts:260-289)
        init: () =>
          step("init", async () => {
            if (current) await endTrace(current, false);
            current = t;
            rmSync(root, { recursive: true, force: true });
            mkdirSync(join(root, "worker-w1"), { recursive: true });
            const setup = openWorkerDb(t.dbPath, { migrate: true });
            setup.sqlite.exec(TRIGGERS);
            const store = createSessionStore(setup.db);
            for (const name of SESSIONS) {
              const taskId = newId();
              const { row } = store.journalClaim({
                leaseId: newId(),
                taskId,
                task: { prompt: "" },
                runner: "claude",
                dirFor: (id) => sessionDir(config, id),
              });
              const workspace = {
                driver: "worktree",
                taskId,
                path: join(root, "ws", taskId),
                branch: `nirvana/${taskId}`,
                repoPath: join(root, "repo"),
                baseSha: "0".repeat(40),
                baseRef: "main",
              };
              if (!store.update(row.id, { state: "spawning", workspace })) throw new Error("could not seed the row");
              t.sessions.push({ name, id: row.id, dir: row.dir, written: 0, shapes: [], window: undefined, children: [] });
            }
            setup.sqlite.close();
            t.observer = new Database(t.dbPath);
            t.life = startLife(t, o);
            for (const s of t.sessions) {
              const row = t.life.store.get(s.id);
              if (!row) throw new Error("seeded row is missing");
              t.life.supervisor.adopt(row);
            }
          }),
        env_childPublish: ({ s }) =>
          step("env_childPublish", async () => {
            const ss = sess(t, s);
            const c = ss.children.at(-1);
            if (!c) throw new Error("no child to publish");
            process.kill(c.pid, "SIGUSR1");
            await waitFor(() => existsSync(join(ss.dir, `published.${c.pid}`)), "the child to publish");
          }),
        env_appendLine: ({ s, kind, shape }) =>
          step("env_appendLine", () => {
            const ss = sess(t, s);
            appendFileSync(eventsOf(ss), `${lineText(kind, shape, ss.written + 1)}\n`);
            ss.written++;
            ss.shapes.push(shape);
          }),
        env_startPartial: ({ s, kind, shape }) =>
          step("env_startPartial", () => {
            const ss = sess(t, s);
            const text = lineText(kind, shape, ss.written + 1);
            if (text !== "") appendFileSync(eventsOf(ss), text);
            ss.written++;
            ss.shapes.push(shape);
          }),
        env_finishPartial: ({ s }) => step("env_finishPartial", () => appendFileSync(eventsOf(sess(t, s)), "\n")),
        env_childExit: ({ s }) =>
          step("env_childExit", async () => {
            const c = modelChild(sess(t, s));
            if (!c || c.start === null) throw new Error("no child to exit");
            const start = c.start;
            process.kill(c.pid, "SIGKILL");
            await waitFor(() => leaderStatus({ pid: c.pid, pidStart: start }) !== "alive", "the child to exit");
          }),
        // daemon memory is lost (the tail's scan hint with it); committed transactions and the files survive; the
        // detached children survive
        env_crash: () =>
          step("env_crash", async () => {
            const life = lifeOf(t);
            t.life = null;
            await life.supervisor.stop();
            life.sqlite.close();
            for (const s of t.sessions) s.window = undefined;
          }),
        // transport.ts:180-190 interrupt(): outbox.interrupt, then hooks.onInterrupt = supervisor.release (daemon.ts:66)
        env_interrupt: ({ s }) =>
          step("env_interrupt", async () => {
            const life = lifeOf(t);
            const before = life.outbox.interrupt(sess(t, s).id);
            if (before) await life.supervisor.release(before);
          }),
        // transport.ts:293 hooks.onReady = supervisor.leasesConfirmed (daemon.ts:67)
        env_helloOk: () => step("env_helloOk", () => lifeOf(t).supervisor.leasesConfirmed()),
        // an ack frame naming the result's id (transport.ts:424-425; hello_ok.stored takes the same call, :286)
        env_ackResult: ({ s }) =>
          step("env_ackResult", () => {
            const life = lifeOf(t);
            const id = sess(t, s).id;
            const result = z
              .object({ id: z.string() })
              .nullable()
              .parse(observerOf(t).query("SELECT id FROM outbox WHERE session_id = ? AND type = 'result'").get(id));
            if (!result) throw new Error("ack of a session with no queued result row");
            life.outbox.ack(id, [result.id]);
          }),
        // the read half of a pass: the real pass is synchronous (tail.ts:98-193), so it runs whole at engine_tailCommit
        engine_tailRead: ({ s, n }) =>
          step("engine_tailRead", () => {
            lifeOf(t);
            sess(t, s).window = Number(n);
          }),
        // n lines, each one real pass iteration of the life's tail with a 1-byte budget (exactly one IMMEDIATE
        // transaction, tail.ts:102,163-192). An over-long line takes several turns in the code (detection, scan,
        // commit: tail.ts:106-137, 156-160); the driver repeats the pass until its transaction moved log_offset.
        engine_tailCommit: ({ s }) =>
          step("engine_tailCommit", () => {
            const life = lifeOf(t);
            const ss = sess(t, s);
            if (ss.window === undefined) throw new Error("engine_tailCommit without engine_tailRead");
            const n = ss.window;
            ss.window = undefined;
            for (let i = 0; i < n; i++) {
              const from = rowOf(t, ss).log_offset;
              for (let turn = 0; turn < 1000; turn++) {
                const r = life.tail.pass(ss.id, 1);
                if (rowOf(t, ss).log_offset !== from || !r.more) break;
              }
            }
          }),
        // a watch pass (tail.ts:215-229) with the watch's budget: the model says no complete line is past logOffset
        engine_tailWait: ({ s }) =>
          step("engine_tailWait", () => {
            const life = lifeOf(t);
            const ss = sess(t, s);
            if (pending(ss).partial) reach.partialOnlyWindow++;
            life.tail.pass(ss.id, 1024 * 1024);
          }),
        // release the settle the code holds at settle:start (supervisor.ts:377): drainAll, readResult, endGroup,
        // checkpoint, enqueueResult (supervisor.ts:375-407)
        engine_settle: ({ s }) =>
          step("engine_settle", () => {
            const life = lifeOf(t);
            const ss = sess(t, s);
            const hold = life.holds.get(ss.id);
            if (!hold) throw new Error(`engine_settle: the code is not on a settle path for ${s} (no settle reached supervisor.ts:377)`);
            const p = pending(ss);
            if (p.lines > 0) reach.settleWithLinesPending++;
            if (p.partial) reach.partialOnlyWindow++;
            life.holds.delete(ss.id);
            hold();
          }),
        // daemon.ts:81-84 start: recover() before the transport connects
        engine_restart: () =>
          step("engine_restart", async () => {
            if (t.life) throw new Error("restart while the daemon runs");
            t.life = startLife(t, o);
            await t.life.supervisor.recover();
          }),
        idle: () => step("idle", () => {}),
        getState: () => observe(t),
      };
    },
  );
}

export const traceActions = (): string[] => current?.actions ?? [];
export const traceLog = (): string[] => current?.log ?? [];
export const traceRoot = (): string | null => current?.root ?? null;
