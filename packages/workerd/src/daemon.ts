import { linkSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { secretsOf, workerDbPath, workerDir, type WorkerdConfig } from "./config.ts";
import { readProcStat } from "./identity.ts";
import { openWorkerDb } from "./db.ts";
import { createOutbox } from "./outbox.ts";
import { createRedactor } from "./redact.ts";
import { createSessionStore } from "./store.ts";
import { createSupervisor, type SupervisorOptions } from "./supervisor.ts";
import { createTail } from "./tail.ts";
import { createTransport, type TransportOptions } from "./transport.ts";
import { createWorkspaceManager } from "./workspaces.ts";

export type DaemonOptions = {
  config: WorkerdConfig;
  /** Where credential values come from (redaction and the child's environment). Default process.env. */
  env?: Record<string, string | undefined>;
  /** Tests only: a fake adapter module for every child. */
  adapter?: SupervisorOptions["adapter"];
  workspaces?: SupervisorOptions["workspaces"];
  supervisor?: Partial<Pick<SupervisorOptions, "timing" | "quiesce" | "faults" | "childScript">>;
  transport?: Partial<Pick<TransportOptions, "timing" | "createSocket">>;
  log?: (msg: string) => void;
};

/**
 * The daemon's parts wired together: worker.db (this process is its one migrator), the session store, the `enqueue`
 * boundary, the log tail, the supervisor and the control-plane transport. `start` recovers every local session
 * before it connects; `stop` leaves the children running.
 */
export function createDaemon(o: DaemonOptions) {
  const { config } = o;
  const env = o.env ?? process.env;
  const log = o.log ?? ((m: string) => console.error(m));
  mkdirSync(workerDir(config), { recursive: true, mode: 0o700 });
  const { sqlite, db } = openWorkerDb(workerDbPath(config), { migrate: true });
  const store = createSessionStore(db);
  const outbox = createOutbox(db, { redact: createRedactor(secretsOf(config, env)) });
  const tail = createTail({ db, outbox, store, log });
  const workspaces = o.workspaces ?? createWorkspaceManager({ dataDir: workerDir(config) });
  // the transport and the supervisor need each other: the supervisor only calls `kick` after start
  let kick: (id?: string) => void = () => {};
  const supervisor = createSupervisor({
    config, store, outbox, tail, workspaces, kick: (id) => kick(id), credentialSource: env, log,
    ...(o.adapter ? { adapter: o.adapter } : {}), ...o.supervisor,
  });
  const transport = createTransport({
    config, store, outbox, log, ...o.transport,
    hooks: {
      onSession: (row) => supervisor.adopt(row),
      onInterrupt: (row) => supervisor.release(row),
    },
  });
  kick = (id) => transport.kick(id);
  return {
    config, db, sqlite, store, outbox, tail, supervisor, transport,
    /** Recover the local sessions, then connect. */
    async start(): Promise<void> {
      await supervisor.recover();
      transport.start();
    },
    async stop(): Promise<void> {
      await transport.stop();
      await supervisor.stop();
      sqlite.close();
    },
  };
}
export type Daemon = ReturnType<typeof createDaemon>;

/**
 * One daemon per data directory: `daemon.pid` holds `{pid, pid_start}` and is created with `link()` (whole or not at
 * all). A file whose process is gone, or whose pid now belongs to another process, is stale and is replaced.
 * Returns a release function.
 */
export function acquireDataLock(dir: string): () => void {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const path = join(dir, "daemon.pid");
  const me = readProcStat(process.pid);
  if (!me) throw new Error("cannot read /proc/self/stat");
  const tmp = `${path}.tmp.${process.pid}`;
  writeFileSync(tmp, JSON.stringify({ pid: process.pid, pid_start: me.start }), { mode: 0o600 });
  try {
    for (let attempt = 0; attempt < 5; attempt++) {
      try {
        linkSync(tmp, path);
        return () => {
          try {
            unlinkSync(path);
          } catch {}
        };
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
      }
      let held: { pid?: number; pid_start?: number } = {};
      try {
        held = JSON.parse(readFileSync(path, "utf8"));
      } catch {}
      const st = typeof held.pid === "number" ? readProcStat(held.pid) : null;
      if (st && st.start === held.pid_start && st.state !== "Z") {
        throw new Error(`another daemon (pid ${held.pid}) already uses ${dir}`);
      }
      try {
        unlinkSync(path); // stale
      } catch {}
    }
    throw new Error(`cannot take the data directory lock ${path}`);
  } finally {
    try {
      unlinkSync(tmp);
    } catch {}
  }
}
