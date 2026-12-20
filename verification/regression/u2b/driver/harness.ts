// R4-U03: the seq-free code. Event ids: each model id (EVENT_IDS) is bound, per trace, to the UUID v7 the code returns
// from enqueue/enqueueResult; every id the code shows (outbox, frames, control.db) is read back through that binding
// (an id with no binding fails the step). Compared: the worker row's state, result_queued and opened; the outbox and
// control.db's events as lists in rowid order with their ids; the hello's unacked ids per session; hello_ok.stored and
// ack.ids as id sets; the pump's `sent` id set (read by the pump probe, which captures the Set pumpSession filters
// with). The pump's page cap (the byte cut) is the model's batch length counted over the ids the model has not sent.
// S4-U08 u2b harness: S4-U07's harness extended for the fixed model (session_open modelled, F01). Differences, all
// marked "S4-U08": the session starts opened at neither side (no openSession in init, journalClaim opened false);
// the session_open request the code sends from its own pumpSession triggers is held (openAhead) and released at the
// model's engine_openAny, checked against the model's engine_open guard when it is sent; if the model asks while the
// code holds none, the code's next pumpSession trigger, the housekeeping tick (transport.ts:403-414), is fired, and
// only after an `internal` reply on this connection (F01's retry point; otherwise the code must already have asked);
// cp_open relays it to nirvanad; env_openError holds control.db's write lock while nirvanad handles it (as
// env_ingestError; S6-U03's repro held it the same way); engine_openRes delivers the reply (matched by rid in the
// code); engine_openTimeoutAny fires that request's timer; the view adds sessions.opened and control.db's session row.
// S4-U07 harness (copied from S4-U04, adapted to this unit's revised model, spec/model.qnt): the real U2b code at
// cd2e984, driven step by step from a trace of the model (instance1 constants, one session). Real: worker.db,
// SessionStore, Outbox, Transport (packages/workspaced/src), and nirvanad's control server, task, lease, session and
// sweep code on a scratch control.db (packages/nirvanad/src). The code under test is the repository's `packages`, or
// the directory named by S4_PACKAGES (a mutated copy). The driver owns:
//   - the worker's socket (Transport's `createSocket` seam): the worker sends by itself, from its own triggers (the
//     pump after an enqueue, after an ack, kickAll at the end of onHelloOk and in the housekeeping tick). Each
//     session_events frame the code sends is held back and released to the network only when the model takes the
//     matching engine_sendAny step, which compares it; the code must send exactly the model's batches, no more
//     (engine_pumpEndAny) and no fewer. The socket's buffer level (bufferedAmount, read by the pump at
//     transport.ts:362) is the model's CHAN_CAP bound at that pass; a send the trace makes throw (env_sendThrowsAny)
//     throws. Frames nirvanad sends are held in `toW` until the model delivers them. Each worker connection is
//     relayed over its own real WebSocket to nirvanad, opened when the model delivers its hello.
//   - the payload sizes: the pump's byte cut (transport.ts:373) is played by capping the page the pump reads at the
//     model's batch length `k` (the outbox.page wrapper); the code then forms, sends and advances `sent` itself.
//   - the clocks: the worker's `now` and nirvanad's `now` (lease expiry and a backward step are the cp clock's).
//   - timers: the transport's own timers are created with sentinel delays and held, never scheduled; the driver fires
//     the connect timer, the housekeeping tick and the renewal tick when the model takes the matching action.
//   - control.db's lock: env_ingestError holds control.db's write lock from a second connection while nirvanad
//     handles the frame (nirvanad's busy_timeout is set to 100 ms through openControlDb's option).
// Refusal probes: after a step, where the model's guard of an enqueue or a renew is off, the driver calls them anyway
// and checks that the code refuses (EnqueueError closed) or skips (no lease_renew frame for a session with a queued
// result or a final row; a renew of a live lease changes no compared state).
// Instrumentation (read-only, recorded at the hooked call): outbox.page, outbox.ack, outbox.interrupt and store.get
// are wrapped to observe pumps and the two commits per session inside onHelloOk (transport.ts:286, :290).
import { mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { createHash, randomBytes } from "node:crypto";
import { Database } from "bun:sqlite";
import type { Itf } from "./relabel.ts";
import type { Json } from "../../../../packages/protocol/src/json.ts";
import type * as DbMod from "../../../../packages/db/src/index.ts";
import type * as ServerMod from "../../../../packages/nirvanad/src/server.ts";
import type * as TasksMod from "../../../../packages/nirvanad/src/tasks.ts";
import type * as ClientMod from "../../../../packages/nirvanad/src/client.ts";
import type * as WDbMod from "../../../../packages/workspaced/src/db.ts";
import type * as StoreMod from "../../../../packages/workspaced/src/store.ts";
import type * as OutboxMod from "../../../../packages/workspaced/src/outbox.ts";
import type * as TransportMod from "../../../../packages/workspaced/src/transport.ts";
import type * as RedactMod from "../../../../packages/workspaced/src/redact.ts";
import type * as ConfigMod from "../../../../packages/workspaced/src/config.ts";
import type * as ProtocolMod from "../../../../packages/protocol/src/index.ts";
import type { SocketLike } from "../../../../packages/workspaced/src/transport.ts";
import type { WorkspacedConfig } from "../../../../packages/workspaced/src/config.ts";

// ---- the code under test (S4_PACKAGES switches to a mutated copy). The imports are dynamic because the package root
// is chosen at run time; the types come from the repository's own packages.
export const PKG = process.env.S4_PACKAGES ?? join(import.meta.dir, "../../../../packages");
// S4-U08: SessionsMod (openSession) no longer used: the model's init opens nothing
const { openControlDb, workers } = (await import(`${PKG}/db/src/index.ts`)) as typeof DbMod;
const { createControlServer } = (await import(`${PKG}/nirvanad/src/server.ts`)) as typeof ServerMod;
const { claim, createTask, sweep } = (await import(`${PKG}/nirvanad/src/tasks.ts`)) as typeof TasksMod;
// S4-U08: openSession is not called in init (the session is opened by the code's own session_open)
const { AdminClient } = (await import(`${PKG}/nirvanad/src/client.ts`)) as typeof ClientMod;
const { openWorkerDb } = (await import(`${PKG}/workspaced/src/db.ts`)) as typeof WDbMod;
const { createSessionStore } = (await import(`${PKG}/workspaced/src/store.ts`)) as typeof StoreMod;
const { createOutbox } = (await import(`${PKG}/workspaced/src/outbox.ts`)) as typeof OutboxMod;
const { createTransport } = (await import(`${PKG}/workspaced/src/transport.ts`)) as typeof TransportMod;
const { createRedactor } = (await import(`${PKG}/workspaced/src/redact.ts`)) as typeof RedactMod;
const { secretsOf } = (await import(`${PKG}/workspaced/src/config.ts`)) as typeof ConfigMod;
const { newId } = (await import(`${PKG}/protocol/src/index.ts`)) as typeof ProtocolMod;
type ControlServer = ReturnType<typeof ServerMod.createControlServer>;
type AdminClientT = Awaited<ReturnType<typeof ClientMod.AdminClient.connect>>;
type SessionStore = ReturnType<typeof StoreMod.createSessionStore>;
type Outbox = ReturnType<typeof OutboxMod.createOutbox>;
type Transport = ReturnType<typeof TransportMod.createTransport>;

// ---- instance1 constants (spec/instance1.qnt; controlLease3.qnt differs only in LEASE_EVENTS)
export const BATCH = 2;
export const MAX_INFLIGHT = 2;
export const CHAN_CAP = 3;
const S = 1; // SESSIONS = Set(1)
const TTL = 30_000;
const T0 = 1_800_000_000_000;
const CP_BUSY_MS = 100;

// ---- held timers: the transport's timers get these delays (unique, below 2^31) and are never scheduled
const T_CONNECT = 1_000_003;
const T_WATCHDOG = 1_000_005; // heartbeat/watchdog tick: never fired (heartbeats are outside U2b; a watchdog close is env_disconnect)
const T_REQUEST = 1_000_007; // request timeouts: never fired
const T_RENEW = 1_000_011;
const STALL_MS = 4_000_052; // housekeeping tick = floor(STALL_MS / 4)
const T_HOUSEKEEP = Math.floor(STALL_MS / 4);
const HELD = new Set([T_CONNECT, T_WATCHDOG, T_REQUEST, T_RENEW, T_HOUSEKEEP]);
type Held = { delay: number; cb: () => void; cleared: boolean; held: true };
const held: Held[] = [];
const realSetTimeout = globalThis.setTimeout;
const realSetInterval = globalThis.setInterval;
const realClearTimeout = globalThis.clearTimeout;
const realClearInterval = globalThis.clearInterval;
// a timer handle or extra timer argument: whatever the caller passes through
type TimerArg = object | string | number | bigint | boolean | symbol | null | undefined;
const isHeld = (h: TimerArg): h is Held => typeof h === "object" && h !== null && "held" in h;
function hold(cb: () => void, delay: number): Held {
  const h: Held = { delay, cb, cleared: false, held: true };
  held.push(h);
  return h;
}
globalThis.setTimeout = ((cb: () => void, ms?: number, ...a: TimerArg[]) =>
  ms !== undefined && HELD.has(ms) ? hold(cb, ms) : realSetTimeout(cb, ms, ...a)) as typeof setTimeout;
globalThis.setInterval = ((cb: () => void, ms?: number, ...a: TimerArg[]) =>
  ms !== undefined && HELD.has(ms) ? hold(cb, ms) : realSetInterval(cb, ms, ...a)) as typeof setInterval;
globalThis.clearTimeout = ((h: TimerArg) => (isHeld(h) ? void (h.cleared = true) : realClearTimeout(h as number))) as typeof clearTimeout;
globalThis.clearInterval = ((h: TimerArg) =>
  isHeld(h) ? void (h.cleared = true) : realClearInterval(h as number)) as typeof clearInterval;
/** The one live held timer with this delay (the current connection's), or null. */
function liveTimer(delay: number): Held | null {
  const live = held.filter((h) => h.delay === delay && !h.cleared);
  if (live.length > 1) throw new Error(`${live.length} live timers with delay ${delay}`);
  return live[0] ?? null;
}

const tick = () => new Promise<void>((r) => realSetTimeout(r, 0));
async function waitFor(fn: () => boolean, ms = 3000): Promise<boolean> {
  const end = Date.now() + ms;
  while (!fn()) {
    if (Date.now() > end) return false;
    await new Promise<void>((r) => realSetTimeout(r, 2));
  }
  return true;
}

// ---- ITF values as plain JSON (ints as numbers, sets as sorted arrays, maps as sorted [k, v] arrays)
type J = Json;
const isObj = (v: J): v is { [k: string]: J } => typeof v === "object" && v !== null && !Array.isArray(v);
export function plain(v: J): J {
  if (Array.isArray(v)) return v.map(plain);
  if (!isObj(v)) return v;
  if ("#bigint" in v) return Number(v["#bigint"]);
  if ("#set" in v) return (v["#set"] as J[]).map(plain).sort((a, b) => (JSON.stringify(a) < JSON.stringify(b) ? -1 : 1));
  if ("#map" in v)
    return (v["#map"] as [J, J][])
      .map(([k, x]) => [plain(k), plain(x)])
      .sort((a, b) => (JSON.stringify(a[0]) < JSON.stringify(b[0]) ? -1 : 1));
  return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, plain(x)]));
}

// ---- the model's shapes
export type Item = { id: number; typ: string; pay: number };
type WSess = { state: string; resultQueued: boolean; opened: boolean };
export type View = {
  w: { sess: [number, WSess][]; outbox: [number, Item[]][] };
  d: {
    up: boolean;
    conn: { phase: string; stored: [number, number[]][]; live: number[]; todo: number[]; check: number[] };
    /** "?" where the code holds no value the driver can read (see OBSERVED.tsv). */
    pumps: [number, { sent: number[] }][] | "?";
    blocked: number[] | "?";
    /** The pump probe could not run past the room/blocked check (transport.ts:354, :362): blocked or no room. */
    roomOrBlocked?: boolean;
  };
  net: {
    toCp: { tag: string; s: number; items: Item[]; unacked: [number, number[]][] }[];
    toW: { tag: string; s: number; ids: number[]; reason: string; stored: [number, number[]][]; live: number[] }[];
    /** sessions listed by the current connection's hello frame (transport.ts:548) */
    helloSess: number[];
    /** nirvanad handled this connection's hello (relay socket open and a hello delivered on it) */
    cpReady: boolean;
  };
  /** status "?": control.db has no row for a session nirvanad never opened (S4-U08; see OBSERVED.tsv) */
  cp: { events: [number, Item[]][]; status: [number, string][]; lease: [number, string][]; sessOpen: number[] };
  g: { connections: number };
};
/** The model state of one trace step, as plain JSON. */
export type ModelState = {
  w: View["w"];
  d: {
    up: boolean;
    conn: View["d"]["conn"];
    pumps: [number, { sent: number[] }][];
    blocked: number[];
    reconciled: number[];
    task: number[];
    opening: number[];
  };
  net: { toCp: View["net"]["toCp"]; toW: View["net"]["toW"]; helloSess: number[]; cpReady: boolean };
  cp: View["cp"];
  env: { disc: number; crash: number; loss: number; lease: number };
  g: { connections: number; resentAfterLostAck: [number, boolean][]; sendThrew: boolean };
};
export function modelState(raw: Itf["states"][number], prefix: string): ModelState {
  const get = (k: string) => plain(raw[`${prefix}${k}`] ?? null);
  return { w: get("w"), d: get("d"), net: get("net"), cp: get("cp"), env: get("env"), g: get("g") } as ModelState;
}
const FINAL = ["closed", "interrupted"];
/** The pump's own steps: the model's task in progress (spec/model.qnt d.task). */
export const PUMP_ACTIONS = new Set(["engine_sendAny", "engine_pumpEndAny", "env_sendThrowsAny"]);

class Abort extends Error {}
/** The pump probe's stop: thrown from the probe row's toJSON, before pumpSession sends or writes anything. */
class ProbeStop extends Error {}
const PROBE_ID = "probe-row";

/**
 * What the model's pump task does after a trigger: per pass of pumpSession's loop the batch length (page cap), the
 * socket buffer level, and the pass whose send throws; `tail` is the buffer level once the model's task has ended (or
 * when the trigger started none). Built from the trace's next steps.
 */
type Plan = {
  caps: number[];
  /** per pass, the model's `sent` ids (UUIDs) before that send: the page cap counts only the other rows */
  sents: Set<string>[];
  full: boolean[];
  tail: boolean;
  throwAt: number | null;
  pages: number;
  reads: number;
  sends: number;
  threw: boolean;
};

/** The worker's socket. The driver plays the network and decides when frames move. */
class DriverSocket implements SocketLike {
  onopen: ((ev: Event) => void) | null = null;
  onmessage: ((ev: MessageEvent) => void) | null = null;
  onclose: ((ev: CloseEvent) => void) | null = null;
  onerror: ((ev: Event) => void) | null = null;
  opened = false;
  closed = false;
  constructor(private h: Harness) {}
  /** The buffer level the pump reads (transport.ts:362): above maxBufferedBytes (0) exactly when the model's CHAN_CAP is reached. */
  get bufferedAmount(): number {
    return this.h.bufferFull() ? 1 : 0;
  }
  send(data: string): void {
    if (this.closed) return;
    this.h.workerSent(this, data);
  }
  /** The worker closes it (finish, leaseLost's reconcile, stop): the close event follows on a later task. */
  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.h.workerClosed(this);
    realSetTimeout(() => this.onclose?.(new CloseEvent("close")), 0);
  }
  /** The network closes it (env_disconnect). */
  drop(): void {
    this.closed = true;
    this.h.workerClosed(this);
    this.onclose?.(new CloseEvent("close"));
  }
}

type Proc = { sqlite: Database; store: SessionStore; outbox: Outbox; transport: Transport };
type WRow = { sess: View["w"]["sess"]; outbox: View["w"]["outbox"] };
type SyncView = { stage: 0 | 1 | 2; snaps: { before: WRow; afterAck: WRow | null; afterCheck: WRow | null } };

/** Code-side counts of the branches the directed campaigns must reach (printed by run.ts next to the model's). */
export const codeReach = {
  sendThrown: 0,
  ingestErrorReplies: 0,
  renewLeaseExpired: 0,
  nackLeaseExpired: 0,
  helloAfterClose: 0,
  enqueueRefusals: 0,
  renewSkips: 0,
  renewLiveProbes: 0,
  // S4-U08: session_open
  openOk: 0,
  openInternalReplies: 0,
  openRefused: 0,
  openTimeouts: 0,
  openViaTick: 0,
  openHeldDropped: 0,
  openDuplicateReplies: 0,
};

export class Harness {
  readonly dir: string;
  readonly logs: string[] = [];
  step = 0;
  cpNow = T0;
  wNow = T0;
  private cp!: { sqlite: Database; server: ControlServer; admin: AdminClientT };
  private cpPath = "";
  private proc: Proc | null = null;
  private workerDbPath = "";
  private config!: WorkspacedConfig;
  private ids!: { workerId: string; taskId: string; leaseId: string; sessionId: string };
  private sock: DriverSocket | null = null;
  private proxy: WebSocket | null = null;
  private proxyHelloed = false;
  private closing: Promise<void>[] = [];
  private toCp: string[] = [];
  /** session_events frames the code sent and the model has not yet sent (engine_sendAny releases them in order) */
  private ahead: string[] = [];
  private toW: string[] = [];
  private renewReplies: string[] = [];
  private renewForward = false;
  private renewSeen: string[] = [];
  private hellos = 0;
  private helloSess: number[] = [];
  private plan: Plan | null = null;
  private probe: { on: boolean; called: boolean; sent: Set<string> | null } = { on: false, called: false, sent: null };
  // hasStored: hello_ok names the session in `stored`, so onHelloOk reads the row once before its ack (transport.ts:287)
  private inHello: { abortAt: number | null; acked: boolean; checked: boolean; hasStored: boolean; snaps: SyncView["snaps"] } | null = null;
  private sync: SyncView | null = null;
  private conn: { stored: [number, number[]][]; live: number[] } = { stored: [], live: [] };
  private unexpected: string[] = [];
  private lastEnqueueProbe = "";
  private lastRenewProbe = "";
  /** model event id <-> the code's UUID, bound at the enqueue that made it */
  private idOfModel = new Map<number, string>();
  private modelOfId = new Map<string, number>();
  // S4-U08: session_open requests the code sent: held until the model's engine_openAny (`validated` once checked
  // against the model's engine_open guard), the rids nirvanad's replies are routed by, each request's held timer, the
  // released request, and whether its connection's last session_open reply was `internal` (F01's retry point)
  private openAhead: { data: string; rid: string; validated: boolean }[] = [];
  private openRids = new Set<string>();
  private openTimers = new Map<string, Held>();
  private openReleased: string | null = null;
  private openInternal = false;
  lastDiff = "";

  constructor(
    private trace: Itf,
    readonly index: number,
    root: string,
    private prefix: string,
  ) {
    this.dir = join(root, `t${index}`);
  }

  // ---- the trace
  private actionAt(j: number): string {
    return String(this.trace.states[j]?.["mbt::actionTaken"] ?? "");
  }
  private pickAt(j: number, name: string): J | undefined {
    const picks = (this.trace.states[j] as Itf["states"][number])["mbt::nondetPicks"] as { [k: string]: { tag: string; value: J } };
    const p = picks?.[name];
    return p && p.tag === "Some" ? plain(p.value) : undefined;
  }
  private model(j: number): ModelState {
    return modelState(this.trace.states[j] as Itf["states"][number], this.prefix);
  }
  private modelFull(j: number): boolean {
    const n = this.model(j).net;
    return n.toCp.length + n.toW.length >= CHAN_CAP;
  }
  /** The model's pump task that the trigger at the state before `from` starts: its steps from state `from` on. */
  private planFrom(from: number): Plan {
    const plan: Plan = { caps: [], sents: [], full: [], tail: false, throwAt: null, pages: 0, reads: 0, sends: 0, threw: false };
    let last = from - 1;
    for (let j = from; j < this.trace.states.length; j++) {
      const a = this.actionAt(j);
      if (a === "idle") continue;
      if (!PUMP_ACTIONS.has(a)) break;
      plan.full.push(this.modelFull(j - 1));
      last = j;
      if (a === "engine_sendAny") {
        plan.caps.push(Number(this.pickAt(j, "k")));
        const sent = this.model(j - 1).d.pumps.find(([k]) => k === S)?.[1].sent ?? [];
        plan.sents.push(new Set(sent.map((x) => this.idOfModel.get(x) ?? `unbound:${x}`)));
      } else if (a === "env_sendThrowsAny") plan.throwAt = plan.caps.length;
    }
    plan.tail = this.modelFull(last);
    return plan;
  }
  bufferFull(): boolean {
    if (this.probe.on) return false;
    const p = this.plan;
    if (!p) return false;
    const i = p.reads++;
    return p.full[i] ?? p.tail;
  }

  // ---- setup (the model's init: the session claimed and journaled, its lease live, opened at neither side (S4-U08);
  // the daemon up and not connected)
  async init(): Promise<void> {
    rmSync(this.dir, { recursive: true, force: true });
    mkdirSync(this.dir, { recursive: true });
    held.length = 0;
    this.cpPath = join(this.dir, "control.db");
    const { sqlite, db } = openControlDb(this.cpPath, { migrate: true, busyTimeoutMs: CP_BUSY_MS });
    const token = randomBytes(32).toString("hex");
    const workerId = newId();
    const now = () => this.cpNow;
    db.insert(workers)
      .values({
        id: workerId,
        host: "h",
        capacity: { slots: 1 },
        runners: ["claude"],
        tags: [],
        status: "online",
        tokenHash: createHash("sha256").update(token).digest("hex"),
      })
      .run();
    const t = createTask(db, { title: "t", prompt: "p", repo: "/repo", runner: "claude", now });
    if (!t.ok) throw new Error(`createTask: ${t.reason}`);
    const l = claim(db, { taskId: t.id, workerId, ttlMs: TTL, now });
    if (!l.ok) throw new Error(`claim: ${l.reason}`);
    const sessionId = newId();
    this.ids = { workerId, taskId: t.id, leaseId: l.leaseId, sessionId };
    const adminToken = randomBytes(32).toString("hex");
    const server = createControlServer({
      db,
      adminToken,
      now,
      leaseTtlMs: TTL,
      sweepIntervalMs: 0,
      authTimeoutMs: 600_000,
      log: (m) => void this.logs.push(`cp: ${m}`),
    });
    const admin = await AdminClient.connect(server.url, adminToken);
    this.cp = { sqlite, server, admin };
    this.cpDb = db;
    this.config = {
      name: "w1",
      token,
      cpUrl: server.url,
      dataDir: this.dir,
      checkoutsDir: join(this.dir, "checkouts"),
      worktreesDir: join(this.dir, "worktrees"),
      slots: 1,
      tags: [],
      runners: ["claude"],
      credentialEnv: [],
      version: "s4",
    };
    this.workerDbPath = join(this.dir, "worker.db");
    const w = openWorkerDb(this.workerDbPath, { migrate: true });
    const store = createSessionStore(w.db, () => this.wNow);
    store.journalClaim({
      leaseId: l.leaseId,
      taskId: t.id,
      task: { runner: "claude" },
      runner: "claude",
      sessionId,
      opened: false,
      dirFor: (id) => join(this.dir, id),
    });
    if (!store.update(sessionId, { state: "running" })) throw new Error("seed: session not running");
    w.sqlite.close();
    this.startProc();
    await this.settle();
  }
  private cpDb!: ReturnType<typeof DbMod.openControlDb>["db"];

  private startProc(): void {
    const { sqlite, db } = openWorkerDb(this.workerDbPath, { migrate: true });
    const store = createSessionStore(db, () => this.wNow);
    const outbox = createOutbox(db, { redact: createRedactor(secretsOf(this.config, {})), now: () => this.wNow });
    // Instrumented views of the same objects (reads recorded, calls passed through; the page cap plays the byte cut).
    const iOutbox: Outbox = {
      ...outbox,
      page: (id, limit) => {
        if (this.probe.on) {
          this.probe.called = true;
          // one row whose id the pump looks up in its `sent` Set (captured by the Set.has hook) and whose encoding
          // stops pumpSession before it sends or writes anything
          const row = { id: PROBE_ID, ts: "", type: "probe", payload: {} };
          Object.defineProperty(row, "toJSON", {
            value: () => {
              throw new ProbeStop("pump probe");
            },
          });
          return [row];
        }
        const p = this.plan;
        const i = p ? p.pages++ : 0;
        const cap = p ? (p.caps[i] ?? Infinity) : Infinity;
        const rows = outbox.page(id, limit);
        if (cap === Infinity) return rows;
        // the byte cut: at most `cap` rows the model has not sent; rows it has sent pass (the code skips them itself)
        const sent = p?.sents[i] ?? new Set<string>();
        const out: typeof rows = [];
        let fresh = 0;
        for (const r of rows) {
          if (!sent.has(r.id)) {
            if (fresh === cap) break;
            fresh++;
          }
          out.push(r);
        }
        return out;
      },
      ack: (id, ids) => {
        const ih = this.inHello;
        if (ih && ih.abortAt === 0) throw new Abort("crash before the ack commit (transport.ts:288)");
        const row = outbox.ack(id, ids);
        if (ih) {
          ih.acked = true;
          ih.snaps.afterAck = this.readWorker();
        }
        return row;
      },
      interrupt: (id) => {
        const row = outbox.interrupt(id);
        if (this.inHello && this.inHello.checked) this.inHello.snaps.afterCheck = this.readWorker();
        return row;
      },
    };
    const iStore: SessionStore = {
      ...store,
      get: (id) => {
        const ih = this.inHello;
        // R4-U03: with a stored entry the first read (transport.ts:287, the opened check) precedes the ack
        if (ih && !ih.checked && (ih.acked || !ih.hasStored)) {
          // transport.ts:288, the re-read after the ack: the check of this session starts here
          if (ih.abortAt === 1) throw new Abort("crash between the ack commit and the check (transport.ts:286-290)");
          // S4-U08: without a cursor (an unopened session) nothing is committed before the check, so a crash before
          // engine_syncAck stops the code here too
          if (ih.abortAt === 0) throw new Abort("crash before the check, no cursor (transport.ts:284-290)");
          ih.checked = true;
          if (!ih.acked) ih.snaps.afterAck = ih.snaps.before;
        }
        return store.get(id);
      },
      // S4-U08: onHelloOk marks a session with a cursor opened (transport.ts:285) just before its ack (:286); the model
      // merges both into engine_syncAck, so a crash before syncAck stops the code before this first commit
      update: (id, patch) => {
        const ih = this.inHello;
        if (ih && ih.abortAt === 0 && patch.opened === true) throw new Abort("crash before the opened commit (transport.ts:285)");
        return store.update(id, patch);
      },
    };
    const transport = createTransport({
      config: this.config,
      store: iStore,
      outbox: iOutbox,
      now: () => this.wNow,
      random: () => 0.5,
      log: (m) => void this.logs.push(`w: ${m}`),
      createSocket: () => {
        const s = new DriverSocket(this);
        this.sock = s;
        return s;
      },
      timing: {
        backoffMinMs: 0,
        backoffMaxMs: 0,
        connectTimeoutMs: T_CONNECT,
        heartbeatMs: T_WATCHDOG,
        watchdogMs: 2_000_000_000,
        stallMs: STALL_MS,
        requestTimeoutMs: T_REQUEST,
        renewEveryMs: T_RENEW,
        maxBatchEvents: BATCH,
        maxBatchBytes: 512 * 1024,
        maxInFlight: MAX_INFLIGHT,
        maxBufferedBytes: 0,
      },
    });
    this.proc = { sqlite, store, outbox, transport };
    transport.start();
  }

  // ---- the network
  workerSent(s: DriverSocket, data: string): void {
    if (s !== this.sock) return;
    const f = JSON.parse(data) as {
      t: string;
      sessions?: { session_id: string; unacked: string[] }[];
      lease_id?: string;
      rid?: string;
      session_id?: string;
    };
    if (f.t === "hello") {
      this.hellos++;
      this.helloSess = (f.sessions ?? []).map((x) => this.sInt(x.session_id));
      if (FINAL.includes(this.readWorker().sess[0]?.[1].state ?? "")) codeReach.helloAfterClose++;
      this.toCp.push(data);
    } else if (f.t === "session_events") {
      const p = this.plan;
      if (p && p.throwAt === p.sends) {
        p.sends++;
        p.threw = true;
        codeReach.sendThrown++;
        throw new Error("driver: the socket's send throws (env_sendThrows)");
      }
      if (p) p.sends++;
      this.ahead.push(data);
    } else if (f.t === "lease_renew") {
      this.renewSeen.push(data);
      // renewAll skips a session with a queued result (transport.ts:316): the model's resultQueued at this step
      const ms = this.model(this.step).w.sess.find(([k]) => k === S)?.[1];
      if (ms && ms.resultQueued) this.unexpected.push(`lease_renew for a session with a queued result: ${data}`);
      if (this.renewForward) this.forward(data);
    } else if (f.t === "session_open") {
      // S4-U08: request() armed its timer just before this send (transport.ts:148-153): the last held T_REQUEST timer
      const timer = held.at(-1);
      if (!timer || timer.delay !== T_REQUEST || !f.rid) throw new Error("session_open without its request timer");
      this.sInt(f.session_id ?? "");
      this.openRids.add(f.rid);
      this.openTimers.set(f.rid, timer);
      this.openAhead.push({ data, rid: f.rid, validated: false });
    } else if (f.t !== "heartbeat") this.unexpected.push(data);
  }
  workerClosed(s: DriverSocket): void {
    if (s !== this.sock) return;
    this.toCp = [];
    this.ahead = [];
    this.helloSess = [];
    this.toW = [];
    this.openAhead = [];
    this.openReleased = null;
    this.openInternal = false;
    const p = this.proxy;
    this.proxy = null;
    if (p) {
      const helloed = this.proxyHelloed;
      this.proxyHelloed = false;
      this.closing.push(
        (async () => {
          p.close();
          if (helloed) await waitFor(() => !this.cp.server.isOnline(this.ids.workerId));
        })(),
      );
    }
  }
  private async openProxy(): Promise<WebSocket> {
    const ws = new WebSocket(this.cp.server.url);
    ws.addEventListener("message", (m) => {
      if (ws !== this.proxy || typeof m.data !== "string") return;
      const f = JSON.parse(m.data) as { t: string; rid?: string };
      const t = f.t;
      if (t === "task_offer" || t === "hb_ack" || t === "event" || t === "follow_end") return; // other units' traffic
      if (t === "res" && !(f.rid && this.openRids.has(f.rid))) this.renewReplies.push(m.data);
      else this.toW.push(m.data);
    });
    await new Promise<void>((resolve, reject) => {
      ws.addEventListener("open", () => resolve());
      ws.addEventListener("error", () => reject(new Error("proxy socket failed")));
    });
    return ws;
  }
  private forward(data: string): void {
    if (!this.proxy) throw new Error("no relay socket for a lease_renew");
    this.proxy.send(data);
  }

  /** Let the worker's and nirvanad's pending tasks run (close events, the reconnect loop, promise callbacks). */
  async settle(): Promise<void> {
    for (let i = 0; i < 3; i++) await tick();
    while (this.closing.length) await this.closing.shift();
    if (this.proc && this.sock?.closed) await waitFor(() => !this.sock?.closed);
    for (let i = 0; i < 2; i++) await tick();
  }

  private deliver(): void {
    const text = this.toW.shift();
    if (text === undefined || !this.sock) throw new Error("nothing to deliver");
    this.sock.onmessage?.(new MessageEvent("message", { data: text }));
  }

  /** Fire the renewal tick (renewAll, transport.ts:311-323) with the requests forwarded; returns the replies delivered. */
  private async renewRound(): Promise<{ sent: string[]; replies: string[] }> {
    const t = liveTimer(T_RENEW);
    if (!t) throw new Error("no renewal tick on this connection");
    this.renewReplies = [];
    this.renewSeen = [];
    this.renewForward = true;
    try {
      t.cb();
    } finally {
      this.renewForward = false;
    }
    const sent = this.renewSeen;
    this.renewSeen = [];
    if (sent.length && !(await waitFor(() => this.renewReplies.length >= sent.length))) throw new Error("no renew reply");
    const replies = this.renewReplies;
    this.renewReplies = [];
    for (const r of replies) this.sock?.onmessage?.(new MessageEvent("message", { data: r }));
    await this.settle();
    return { sent, replies };
  }

  // ---- actions (one per model action; the guards are the model's, the effects the code's)
  async act(action: string, p: { s?: bigint; id?: bigint; pay?: bigint; k?: bigint; dir?: string; R?: Json }): Promise<void> {
    if (action !== "init") this.step++;
    if (this.unexpected.length) throw new Error(`worker sent frames the model does not: ${this.unexpected.join(" | ")}`);
    // Between engine_helloOk and engine_syncDone the code has already run onHelloOk to its end, kickAll included: its
    // frames wait for the model's task after syncDone. A crash drops whatever the code sent past the model's steps.
    if (action === "env_crash") {
      this.ahead = [];
      this.plan = null;
    } else if (!PUMP_ACTIONS.has(action) && action !== "idle" && this.sync === null) {
      if (this.ahead.length)
        throw new Error(`the code sent ${this.ahead.length} session_events frame(s) the model did not: ${this.ahead.join(" | ")}`);
      this.plan = null;
    }
    await this.doAct(action, p);
    this.checkOpens();
    await this.afterStep();
  }

  /**
   * S4-U08: a session_open the code sent must be one the model's engine_open could send at that point: daemon up,
   * connection ready, the session open at neither side, not final, no request in flight, not blocked (checked once,
   * at the first step outside onHelloOk after the send; frames sent inside onHelloOk are checked at engine_syncDone).
   * The code asks at its trigger, the model at its own later engine_open step; when the model makes the session final
   * or blocked first, the held request can never matter on this connection (maybeOpen's guard and pumpSession return
   * for a final or blocked session) and is dropped.
   */
  private checkOpens(): void {
    if (this.sync !== null || this.openAhead.length === 0) return;
    if (this.openAhead.length > 1) throw new Error(`the code has ${this.openAhead.length} session_open requests unanswered; the model one`);
    const m = this.model(this.step);
    const ws = m.w.sess.find(([k]) => k === S)?.[1];
    const gone = !ws || FINAL.includes(ws.state) || m.d.blocked.includes(S);
    const o = this.openAhead[0] as { validated: boolean };
    if (!o.validated) {
      const guard = m.d.up && m.d.conn.phase === "ready" && !gone && !ws.opened && !m.d.opening.includes(S);
      if (!guard)
        throw new Error(
          `the code sent session_open where the model's engine_open is disabled: ${JSON.stringify({ d: { up: m.d.up, phase: m.d.conn.phase, opening: m.d.opening, blocked: m.d.blocked }, w: ws })}`,
        );
      o.validated = true;
    } else if (gone) {
      this.openAhead = [];
      codeReach.openHeldDropped++;
    }
  }

  private async doAct(action: string, p: { s?: bigint; id?: bigint; pay?: bigint; k?: bigint; dir?: string; R?: Json }): Promise<void> {
    const sid = this.ids?.sessionId;
    const proc = this.proc;
    switch (action) {
      case "init":
        return this.init();
      case "idle":
        return this.settle();
      case "engine_enqueueAny":
      case "engine_enqueueResultAny": {
        if (!proc) throw new Error("enqueue with the daemon down");
        this.plan = this.planFrom(this.step + 1);
        const uuid =
          action === "engine_enqueueAny"
            ? proc.outbox.enqueue(sid, "event", { p: Number(p.pay) })
            : proc.outbox.enqueueResult(sid, { status: "completed", p: Number(p.pay) });
        this.bindId(Number(p.id), uuid);
        return this.settle();
      }
      case "engine_connect": {
        const s = this.sock;
        if (!proc || !s || s.opened || s.closed) throw new Error("no unopened socket to open");
        s.opened = true;
        s.onopen?.(new Event("open"));
        return this.settle();
      }
      case "engine_connectTimeout": {
        const t = liveTimer(T_CONNECT);
        if (!t) throw new Error("no connect timer");
        t.cleared = true;
        t.cb();
        return this.settle();
      }
      case "engine_helloOk": {
        // onHelloOk is one event-loop task (transport.ts:259-307), kickAll at its end included. If the model crashes
        // the daemon before syncDone, stop the code at the same commit (fault injection from the trace); otherwise it
        // runs to the end, and its kickAll follows the model's pump task after engine_syncDone.
        let sub = 0;
        let abortAt: number | null = null;
        let done = -1;
        for (let j = this.step + 1; j < this.trace.states.length; j++) {
          const a = this.actionAt(j);
          if (a === "engine_syncDone") {
            done = j;
            break;
          }
          if (a === "env_crash") {
            abortAt = sub < 2 ? sub : null;
            break;
          }
          if (a === "engine_syncAckAny" || a === "engine_syncCheckAny") sub++;
        }
        this.plan = done >= 0 ? this.planFrom(done + 1) : null;
        const head = this.toW[0];
        if (head === undefined) throw new Error("no frame to deliver");
        const f = JSON.parse(head) as { stored?: Record<string, string[]>; leases?: { lease_id: string }[] };
        const before = this.readWorker();
        const hasStored = f.stored?.[this.ids.sessionId] !== undefined;
        this.inHello = { abortAt, acked: false, checked: false, hasStored, snaps: { before, afterAck: null, afterCheck: null } };
        try {
          this.deliver();
        } finally {
          const ih = this.inHello;
          this.inHello = null;
          this.sync = { stage: 0, snaps: ih.snaps };
        }
        this.conn = {
          stored: this.storedView(f.stored),
          live: (f.leases ?? []).map((x) => this.leaseInt(x.lease_id)),
        };
        return this.settle();
      }
      case "engine_syncAckAny":
        if (!this.sync) throw new Error("syncAck outside onHelloOk");
        this.sync.stage = 1;
        return;
      case "engine_syncCheckAny":
        if (!this.sync) throw new Error("syncCheck outside onHelloOk");
        this.sync.stage = 2;
        return;
      case "engine_syncDone":
        // the code's kickAll already ran inside onHelloOk's task; its frames wait in `ahead` for the model's sends
        if (!this.sync) throw new Error("syncDone outside onHelloOk");
        this.sync = null;
        return this.settle();
      case "engine_sendAny": {
        const f = this.ahead.shift();
        if (f === undefined) throw new Error("the model sends a session_events batch the code did not send");
        this.toCp.push(f);
        return;
      }
      case "engine_pumpEndAny":
        if (this.ahead.length) throw new Error(`the code sent more session_events batches than the model: ${this.ahead.join(" | ")}`);
        return;
      case "env_sendThrowsAny":
        if (!this.plan?.threw) throw new Error("the model's send throws but the code made no send attempt at that pass");
        if (this.ahead.length) throw new Error(`the code sent past the send that threw: ${this.ahead.join(" | ")}`);
        return;
      case "engine_stallAny":
      case "engine_tick": {
        const t = liveTimer(T_HOUSEKEEP);
        if (!t) throw new Error("no housekeeping tick on this connection");
        const rp = plain(p.R ?? null);
        const r = Array.isArray(rp) ? rp.map(Number) : [];
        if (action === "engine_stallAny" && !r.includes(S)) throw new Error(`stall set ${JSON.stringify(r)} without the session`);
        // the stall rule's clock half (transport.ts:399): the pumps in R have had no ack progress for stallMs
        if (action === "engine_stallAny") this.wNow += STALL_MS + 1;
        this.plan = this.planFrom(this.step + 1);
        t.cb();
        return this.settle();
      }
      case "engine_leaseSignalAny": {
        if (this.leaseRow().releasedAt === null && this.leaseRow().expiresAt <= this.cpNow) codeReach.renewLeaseExpired++;
        const { sent } = await this.renewRound();
        if (sent.length !== 1) throw new Error(`renewal tick sent ${sent.length} lease_renew frames, the model one`);
        return;
      }
      case "engine_ack":
        this.plan = this.planFrom(this.step + 1);
        this.deliver();
        return this.settle();
      case "engine_nack": {
        const head = this.toW[0];
        if (head && (JSON.parse(head) as { reason?: string }).reason === "lease_expired") codeReach.nackLeaseExpired++;
        this.deliver();
        return this.settle();
      }
      case "engine_cancel":
      case "engine_dropUnready":
      case "engine_ignoreHelloOk":
      case "engine_ignoreError":
        this.deliver();
        return this.settle();
      case "engine_restart":
        if (proc) throw new Error("restart of a running daemon");
        this.startProc();
        return this.settle();
      // ---- S4-U08: session_open
      case "engine_openAny": {
        if (!proc) throw new Error("session_open with the daemon down");
        if (this.openAhead.length === 0) {
          // the code asks from its own pumpSession triggers; only after an `internal` reply (F01) is its next trigger
          // the housekeeping tick, which the driver fires here (a tick changes no model state while the session is
          // unopened: nothing to rewind, nothing to send)
          if (!this.openInternal) throw new Error("the model sends session_open; the code did not ask on this connection");
          const t = liveTimer(T_HOUSEKEEP);
          if (!t) throw new Error("no housekeeping tick on this connection");
          this.plan = null;
          t.cb();
          await this.settle();
          codeReach.openViaTick++;
          if (this.ahead.length) throw new Error(`the housekeeping tick sent session_events: ${this.ahead.join(" | ")}`);
          if (this.openAhead.length === 0)
            throw new Error(
              "after an internal reply the model asks again; the code does not, not even on the housekeeping tick (transport.ts:403-414)",
            );
        }
        const o = this.openAhead.shift() as { data: string; rid: string };
        this.toCp.push(o.data);
        this.openReleased = o.rid;
        this.openInternal = false;
        return;
      }
      case "engine_openRes": {
        const head = this.toW[0];
        if (head === undefined) throw new Error("no session_open reply to deliver");
        const f = JSON.parse(head) as { rid?: string; ok?: boolean; reason?: string };
        if (f.rid !== undefined && f.rid === this.openReleased) {
          this.openReleased = null;
          if (f.ok) codeReach.openOk++;
          else if (f.reason === "internal") this.openInternal = true;
          else codeReach.openRefused++;
        } else codeReach.openDuplicateReplies++;
        this.plan = this.planFrom(this.step + 1);
        this.deliver();
        return this.settle();
      }
      case "engine_openTimeoutAny": {
        const rid = this.openReleased;
        if (rid === null) throw new Error("no session_open request in flight to time out");
        const t = this.openTimers.get(rid);
        if (!t || t.cleared) throw new Error("the session_open request's timer is gone");
        this.openReleased = null;
        t.cleared = true;
        this.plan = null;
        t.cb();
        codeReach.openTimeouts++;
        return this.settle();
      }
      case "cp_hello":
      case "cp_open":
      case "cp_ingest": {
        const text = this.toCp.shift();
        if (text === undefined) throw new Error("nothing in flight to the control plane");
        if (!this.proxy) this.proxy = await this.openProxy();
        if (action === "cp_hello") this.proxyHelloed = true;
        const n = this.toW.length;
        this.proxy.send(text);
        await waitFor(() => this.toW.length > n);
        return this.settle();
      }
      case "env_ingestError":
      case "env_openError": {
        // control.db busy past busy_timeout: a second connection holds the write lock while nirvanad handles the frame
        const text = this.toCp.shift();
        if (text === undefined) throw new Error("nothing in flight to the control plane");
        if (!this.proxy) throw new Error("no relay socket for the frame");
        const lock = new Database(this.cpPath);
        try {
          lock.run("PRAGMA busy_timeout = 0");
          lock.run("BEGIN IMMEDIATE");
          const n = this.toW.length;
          this.proxy.send(text);
          if (!(await waitFor(() => this.toW.length > n, CP_BUSY_MS + 3000)))
            throw new Error("no reply to the frame while control.db was locked");
          const r = JSON.parse(this.toW[this.toW.length - 1] ?? "{}") as { t?: string; reason?: string };
          if (r.t === "error" && r.reason === "internal") codeReach.ingestErrorReplies++;
          if (r.t === "res" && r.reason === "internal") codeReach.openInternalReplies++;
        } finally {
          try {
            lock.run("ROLLBACK");
          } finally {
            lock.close();
          }
        }
        return this.settle();
      }
      case "env_disconnect": {
        const s = this.sock;
        if (!s || s.closed || !s.opened) throw new Error("no open connection to close");
        s.drop();
        return this.settle();
      }
      case "env_crash": {
        if (!proc) throw new Error("crash of a stopped daemon");
        this.sync = null;
        await proc.transport.stop();
        proc.sqlite.close();
        this.proc = null;
        if (this.sock && !this.sock.closed) this.sock.drop();
        this.sock = null;
        return this.settle();
      }
      case "env_lose":
      case "env_repeat": {
        const q = p.dir === "toCp" ? this.toCp : this.toW;
        const head = q[0];
        if (head === undefined) throw new Error(`${action}: ${p.dir} is empty`);
        if (action === "env_lose") q.shift();
        else q.unshift(head);
        return;
      }
      case "env_expire":
        this.cpNow = this.leaseRow().expiresAt;
        return;
      case "env_revive":
        this.cpNow = this.leaseRow().expiresAt - 1;
        return;
      case "env_sweep":
        sweep(this.cpDb, { now: () => this.cpNow });
        return this.settle();
      case "env_cancel": {
        const n = this.toW.length;
        const expect = this.proxy !== null && this.proxyHelloed;
        const r = await this.cp.admin.request({ t: "task.cancel", task_id: this.ids.taskId });
        if (!r.ok) throw new Error(`task.cancel refused: ${String(r.reason)}`);
        if (expect) await waitFor(() => this.toW.length > n);
        else for (let i = 0; i < 5; i++) await tick();
        return this.settle();
      }
    }
    throw new Error(`no driver action for ${action}`);
  }

  /**
   * Refusal probes where the model's guard is off (S5-U03 R2): once per change of the relevant model state, outside a
   * task and outside onHelloOk, with the daemon up. Correct code changes no compared state; the comparison after the
   * step checks that.
   */
  private async afterStep(): Promise<void> {
    if (this.step === 0 || !this.proc || this.sync || this.ahead.length) return;
    const m = this.model(this.step);
    if (m.d.task.length || !m.d.up || m.d.conn.phase === "sync") return;
    const ws = m.w.sess.find(([k]) => k === S)?.[1];
    if (!ws) return;
    const lease = m.cp.lease.find(([k]) => k === S)?.[1] ?? "";
    const final = FINAL.includes(ws.state);
    // a code row that already differs from the model's is left to the state check after this step (its report names
    // the differing fields); the probes run only where the code agrees with the model so far
    const cw = this.readWorker().sess.find(([k]) => k === S)?.[1];
    if (!cw || cw.state !== ws.state || cw.resultQueued !== ws.resultQueued) return;
    // enqueue and enqueueResult when G_enqueueOpen is false (outbox.ts:106-107): EnqueueError "closed", nothing written
    if (final || ws.resultQueued) {
      const key = `${ws.state}/${ws.resultQueued}/${m.d.conn.phase}`;
      if (key !== this.lastEnqueueProbe) {
        this.lastEnqueueProbe = key;
        for (const kind of ["event", "result"]) {
          let refused = false;
          try {
            if (kind === "event") this.proc.outbox.enqueue(this.ids.sessionId, "event", { p: 0 });
            else this.proc.outbox.enqueueResult(this.ids.sessionId, { status: "completed", p: 0 });
          } catch (e) {
            refused = (e as { code?: string }).code === "closed";
            if (!refused) throw new Error(`enqueue ${kind} with the model's guard off failed otherwise: ${(e as Error).message}`);
          }
          if (!refused)
            throw new Error(`enqueue ${kind} accepted where the model's guard is off (state ${ws.state}, resultQueued ${ws.resultQueued})`);
          codeReach.enqueueRefusals++;
        }
        await this.settle();
      }
    }
    // the renewal tick where the model's engine_leaseSignal guard is off: a final row or a queued result (renewAll
    // skips it, transport.ts:313-315: no lease_renew), or a live lease (the renew succeeds: no state changes)
    if (m.d.conn.phase === "ready" && (final || ws.resultQueued || lease === "live")) {
      const key = `${ws.state}/${ws.resultQueued}/${lease}/${m.g.connections}`;
      if (key !== this.lastRenewProbe) {
        this.lastRenewProbe = key;
        const { sent, replies } = await this.renewRound();
        if (final || ws.resultQueued) {
          if (sent.length)
            throw new Error(
              `lease_renew sent where renewAll must skip (state ${ws.state}, resultQueued ${ws.resultQueued}): ${sent.join(" | ")}`,
            );
          codeReach.renewSkips++;
        } else {
          if (sent.length !== 1) throw new Error(`renewal tick sent ${sent.length} lease_renew frames for a live lease`);
          const r = JSON.parse(replies[0] ?? "{}") as { ok?: boolean };
          if (r.ok !== true) throw new Error(`renew of a live lease refused: ${replies[0]}`);
          codeReach.renewLiveProbes++;
        }
      }
    }
  }

  // ---- observation
  private sInt(id: string): number {
    if (id !== this.ids.sessionId) throw new Error(`unknown session id ${id}`);
    return S;
  }
  private leaseInt(id: string): number {
    if (id !== this.ids.leaseId) throw new Error(`unknown lease id ${id}`);
    return S;
  }
  private leaseRow(): { expiresAt: number; releasedAt: number | null; releaseReason: string | null } {
    return this.cp.sqlite
      .query("select expires_at as expiresAt, released_at as releasedAt, release_reason as releaseReason from leases where id = ?")
      .get(this.ids.leaseId) as { expiresAt: number; releasedAt: number | null; releaseReason: string | null };
  }
  /** Bind a model event id to the UUID the code made for it (each model id once per trace). */
  private bindId(model: number, uuid: string): void {
    if (!Number.isInteger(model)) throw new Error("enqueue step without the model's id pick");
    if (this.idOfModel.has(model) || this.modelOfId.has(uuid)) throw new Error(`event id ${model} / ${uuid} bound twice`);
    this.idOfModel.set(model, uuid);
    this.modelOfId.set(uuid, model);
  }
  private idInt(uuid: string): number {
    const m = this.modelOfId.get(uuid);
    if (m === undefined) throw new Error(`event id ${uuid} was never made by an enqueue of this trace`);
    return m;
  }
  private idSet(ids: string[]): number[] {
    return [...new Set(ids.map((x) => this.idInt(x)))].sort((a, b) => a - b);
  }
  private storedView(stored: Record<string, string[]> | undefined): [number, number[]][] {
    return Object.entries(stored ?? {}).map(([k, v]) => [this.sInt(k), this.idSet(v)] as [number, number[]]);
  }
  private readWorker(db: Database | undefined = this.proc?.sqlite): WRow {
    if (!db) throw new Error("worker.db is closed");
    const r = db.query("select state, result_queued as resultQueued, opened from sessions where id = ?").get(this.ids.sessionId) as {
      state: string;
      resultQueued: number;
      opened: number;
    };
    const rows = db.query("select id, type, payload from outbox where session_id = ? order by rowid").all(this.ids.sessionId) as {
      id: string;
      type: string;
      payload: string;
    }[];
    const state = ["claimed", "preparing", "spawning", "running"].includes(r.state) ? "running" : r.state;
    return {
      sess: [[S, { state, resultQueued: r.resultQueued === 1, opened: r.opened === 1 }]],
      outbox: [[S, rows.map((x) => ({ id: this.idInt(x.id), typ: x.type, pay: (JSON.parse(x.payload) as { p: number }).p }))]],
    };
  }
  /** worker.db while the daemon is down: read with a connection of the driver's own. */
  private readWorkerClosed(): WRow {
    const { sqlite } = openWorkerDb(this.workerDbPath, { migrate: false });
    try {
      return this.readWorker(sqlite);
    } finally {
      sqlite.close();
    }
  }
  private items(events: { id: string; type: string; payload: { p?: number } }[]): Item[] {
    return events.map((e) => ({ id: this.idInt(e.id), typ: e.type, pay: e.payload.p ?? -1 }));
  }
  private toCpView(text: string): View["net"]["toCp"][number] {
    const f = JSON.parse(text) as {
      t: string;
      session_id?: string;
      events?: { id: string; type: string; payload: { p?: number } }[];
      sessions?: { session_id: string; unacked: string[] }[];
    };
    if (f.t === "hello")
      return { tag: "hello", s: 0, items: [], unacked: (f.sessions ?? []).map((x) => [this.sInt(x.session_id), this.idSet(x.unacked)]) };
    if (f.t === "session_open") return { tag: "open", s: this.sInt(f.session_id ?? ""), items: [], unacked: [] }; // S4-U08
    return { tag: "events", s: this.sInt(f.session_id ?? ""), items: this.items(f.events ?? []), unacked: [] };
  }
  private toWView(text: string): View["net"]["toW"][number] {
    const f = JSON.parse(text) as {
      t: string;
      rid?: string;
      ok?: boolean;
      session_id?: string;
      lease_id?: string;
      ids?: string[];
      reason?: string;
      stored?: Record<string, string[]>;
      leases?: { lease_id: string }[];
    };
    const base = { tag: f.t, s: 0, ids: [] as number[], reason: "", stored: [] as [number, number[]][], live: [] as number[] };
    if (f.t === "hello_ok")
      return {
        ...base,
        stored: this.storedView(f.stored),
        live: (f.leases ?? []).map((l) => this.leaseInt(l.lease_id)),
      };
    if (f.t === "ack") return { ...base, s: this.sInt(f.session_id ?? ""), ids: this.idSet(f.ids ?? []) };
    if (f.t === "nack") return { ...base, s: this.sInt(f.session_id ?? ""), reason: f.reason ?? "" };
    if (f.t === "cancel") return { ...base, s: this.leaseInt(f.lease_id ?? "") };
    // S4-U08: a session_open reply (routed by its rid): openRes, reason "" when ok
    if (f.t === "res" && f.rid !== undefined && this.openRids.has(f.rid))
      return { ...base, tag: "openRes", s: S, reason: f.ok ? "" : (f.reason ?? "") };
    return { ...base, reason: f.reason ?? "" };
  }

  view(): View {
    const proc = this.proc;
    const live = this.sync === null;
    const wrow = this.sync
      ? this.sync.stage === 0
        ? this.sync.snaps.before
        : this.sync.stage === 1
          ? (this.sync.snaps.afterAck ?? this.sync.snaps.before)
          : (this.sync.snaps.afterCheck ?? this.sync.snaps.afterAck ?? this.sync.snaps.before)
      : proc
        ? this.readWorker()
        : this.readWorkerClosed();
    const s = this.sock;
    const ready = proc?.transport.isReady() === true;
    const phase = !proc || !s || !s.opened || s.closed ? "down" : this.sync ? "sync" : ready ? "ready" : "hello";
    const sessInterrupted = wrow.sess[0]?.[1].state === "interrupted";
    let conn: View["d"]["conn"] = { phase, stored: [], live: [], todo: [], check: [] };
    if (phase === "sync" || phase === "ready") conn = { ...conn, stored: this.conn.stored, live: this.conn.live };
    if (this.sync) {
      // reported() at onHelloOk (transport.ts:283): a non-final row or one with unacknowledged rows
      const b = this.sync.snaps.before;
      const todo0 = FINAL.includes(b.sess[0]?.[1].state ?? "") && (b.outbox[0]?.[1].length ?? 0) === 0 ? [] : [S];
      conn = { ...conn, todo: this.sync.stage === 0 ? todo0 : [], check: this.sync.stage === 1 && todo0.length ? [S] : [] };
    }
    let pumps: View["d"]["pumps"] = "?";
    let blocked: View["d"]["blocked"] = "?";
    let roomOrBlocked: boolean | undefined;
    // the pump probe, between tasks only: inside a model task the code's pumpSession has already run to its end
    const midTask = this.step > 0 && this.model(this.step).d.task.length > 0;
    // S4-U08: only for an opened session: pumpSession of an unopened one would send a session_open (maybeOpen). A
    // closed session still pumps (transport.ts:357); an interrupted one returns before the pump.
    if (live && !midTask && phase === "ready" && !sessInterrupted && wrow.sess[0]?.[1].opened === true && proc && s) {
      this.probe = { on: true, called: false, sent: null };
      const has = Set.prototype.has;
      const probe = this.probe;
      // the pump's `sent` Set is the one asked about the probe row's id (transport.ts:366)
      Set.prototype.has = function (this: Set<string>, v: string) {
        if (v === PROBE_ID) probe.sent = this;
        return has.call(this, v);
      };
      try {
        proc.transport.kick(this.ids.sessionId);
      } catch (e) {
        if (!(e instanceof ProbeStop)) throw e;
      } finally {
        Set.prototype.has = has;
        this.probe = { on: false, called: false, sent: null };
      }
      if (probe.called) {
        if (!probe.sent) throw new Error("pump probe: pumpSession read a page without filtering it by `sent`");
        pumps = [[S, { sent: this.idSet([...probe.sent]) }]];
        blocked = [];
      } else roomOrBlocked = true;
    }
    // S4-U08: no row until nirvanad opened the session: status unobserved ("?")
    const cs = this.cp.sqlite.query("select status from sessions where id = ?").get(this.ids.sessionId) as {
      status: string;
    } | null;
    const ev = this.cp.sqlite.query("select id, type, payload from events where session_id = ? order by rowid").all(this.ids.sessionId) as {
      id: string;
      type: string;
      payload: string;
    }[];
    const l = this.leaseRow();
    // released by the result: the driver's result payload has status completed, so the release reason must be
    // completed (sessions.ts:108); any other reason is shown as released:<reason> and differs from the model
    const lease =
      l.releasedAt === null
        ? l.expiresAt > this.cpNow
          ? "live"
          : "expired"
        : (({ expired: "swept", cancelled: "cancelled", completed: "settled" } as Record<string, string>)[l.releaseReason ?? ""] ??
          `released:${l.releaseReason}`);
    return {
      w: wrow,
      d: { up: proc !== null, conn, pumps, blocked, ...(roomOrBlocked ? { roomOrBlocked } : {}) },
      net: {
        toCp: this.toCp.map((t) => this.toCpView(t)),
        toW: this.toW.map((t) => this.toWView(t)),
        helloSess: this.helloSess,
        cpReady: this.proxy !== null && this.proxyHelloed,
      },
      cp: {
        events: [[S, this.items(ev.map((e) => ({ id: e.id, type: e.type, payload: JSON.parse(e.payload) as { p?: number } })))]],
        status: [[S, cs?.status ?? "?"]],
        lease: [[S, lease]],
        sessOpen: cs ? [S] : [],
      },
      g: { connections: this.hellos },
    };
  }

  async dispose(keep = false): Promise<void> {
    try {
      if (this.proc) {
        await this.proc.transport.stop();
        this.proc.sqlite.close();
        this.proc = null;
      }
      this.proxy?.close();
      this.cp?.admin.close();
      await this.cp?.server.stop();
      this.cp?.sqlite.close();
    } finally {
      held.length = 0;
      if (!keep) rmSync(this.dir, { recursive: true, force: true });
    }
  }
}
