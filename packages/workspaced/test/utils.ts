import { mkdirSync, mkdtempSync, appendFileSync, rmSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { newId, type Json } from "@nirvana/protocol";
import {
  createOutbox,
  createRedactor,
  createSessionStore,
  createTail,
  createTransport,
  openWorkerDb,
  secretsOf,
  sessionDir,
  type SessionRow,
  type Timing,
  type TransportHooks,
  type WorkspacedConfig,
} from "../src/index.ts";
import { must } from "../src/must.ts";

/** Poll `fn` until it returns a truthy value (waits on observed state; the ceiling only turns a hang into a failure). */
export async function waitFor<T>(fn: () => T | Promise<T>, what: string, timeoutMs = 10_000): Promise<NonNullable<T>> {
  const end = Date.now() + timeoutMs;
  for (;;) {
    const v = await fn();
    if (v) return v as NonNullable<T>;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await Bun.sleep(5);
  }
}

export const canary = (label: string) => `${label}-${crypto.randomUUID()}${crypto.randomUUID()}`.replaceAll("-", "");

export function testConfig(over: Partial<WorkspacedConfig> & { dataDir: string; cpUrl: string }): WorkspacedConfig {
  return {
    name: "w1",
    token: canary("tok"),
    slots: 1,
    tags: [],
    runners: ["claude"],
    credentialEnv: [],
    version: "test",
    checkoutsDir: join(over.dataDir, "checkouts"),
    worktreesDir: join(over.dataDir, "worktrees"),
    ...over,
  };
}

export const FAST: Partial<Timing> = {
  backoffMinMs: 10,
  backoffMaxMs: 50,
  connectTimeoutMs: 2000,
  heartbeatMs: 20,
  watchdogMs: 5000,
  stallMs: 100,
  requestTimeoutMs: 3000,
  renewEveryMs: 50,
};

/** A daemon's moving parts on a temp data dir, without the supervisor: the test plays the supervisor. */
export function makeDaemon(o: {
  cpUrl: string;
  dir?: string;
  config?: Partial<WorkspacedConfig>;
  env?: Record<string, string>;
  timing?: Partial<Timing>;
  hooks?: TransportHooks;
  createSocket?: Parameters<typeof createTransport>[0]["createSocket"];
  logs?: string[];
}) {
  const dir = o.dir ?? mkdtempSync(join(tmpdir(), "nirvana-workspaced-"));
  const config = testConfig({ dataDir: dir, cpUrl: o.cpUrl, ...o.config });
  mkdirSync(join(dir, `worker-${config.name}`), { recursive: true });
  const { sqlite, db } = openWorkerDb(join(dir, `worker-${config.name}`, "worker.db"), { migrate: true });
  const store = createSessionStore(db);
  const redact = createRedactor(secretsOf(config, o.env ?? {}));
  const outbox = createOutbox(db, { redact });
  const tail = createTail({ db, outbox, store });
  const logs = o.logs ?? [];
  const transport = createTransport({
    config,
    store,
    outbox,
    timing: { ...FAST, ...o.timing },
    log: (m) => void logs.push(m),
    ...(o.hooks ? { hooks: o.hooks } : {}),
    ...(o.createSocket ? { createSocket: o.createSocket } : {}),
  });
  return {
    dir,
    config,
    sqlite,
    db,
    store,
    outbox,
    tail,
    transport,
    logs,
    redact,
    /** What the supervisor will do after a claim: workspace known, child running. */
    setRunning(id: string, workspace: { [key: string]: Json } | null = null) {
      mkdirSync(must(store.get(id), "the session").dir, { recursive: true });
      store.update(id, { state: "running", workspace });
      transport.kick(id);
    },
    /** Insert a local session row directly (as a claim or adoption would). */
    seed(over: { state?: SessionRow["state"]; opened?: boolean; taskId?: string; leaseId?: string; id?: string } = {}): SessionRow {
      const id = over.id ?? newId();
      const { row } = store.journalClaim({
        leaseId: over.leaseId ?? newId(),
        taskId: over.taskId ?? newId(),
        task: { runner: "claude" },
        runner: "claude",
        sessionId: id,
        dirFor: (sid) => sessionDir(config, sid),
      });
      mkdirSync(row.dir, { recursive: true });
      return must(
        store.update(id, { state: over.state ?? "running", opened: over.opened ?? false }),
        'store.update(id, { state: over.state ?? "running", opened: over.opened ?? false })',
      );
    },
    async stop() {
      await transport.stop();
      sqlite.close();
      if (!o.dir) rmSync(dir, { recursive: true, force: true });
    },
  };
}
export type Daemon = ReturnType<typeof makeDaemon>;

/** The scripted log writer: stands in for a session child appending to events.jsonl. Returns the event's id. */
export const logLine = (dir: string, type: string, payload: Json = {}, ts?: string, id = newId()) => {
  appendFileSync(join(dir, "events.jsonl"), `${JSON.stringify({ id, ...(ts ? { ts } : {}), type, payload })}\n`);
  return id;
};
export const logRaw = (dir: string, text: string) => appendFileSync(join(dir, "events.jsonl"), text);

const isDead = (pid: number) => {
  try {
    return must(readFileSync(`/proc/${pid}/stat`, "utf8").split(") ")[1], "value").startsWith("Z");
  } catch {
    return true;
  }
};
/** Poll until the process `pid` is gone or a zombie (observed state). */
export const gone = (pid: number) => waitFor(() => isDead(pid), `pid ${pid} to exit`);
export const alive = (pid: number) => !isDead(pid);

/** SIGKILL a process this test started; fine if it is already gone (ESRCH), any other failure still throws. */
export function killIfRunning(pid: number): void {
  try {
    process.kill(pid, "SIGKILL");
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "ESRCH") throw e;
  }
}
