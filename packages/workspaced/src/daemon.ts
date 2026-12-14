import { dlopen, read } from "bun:ffi";
import { constants, closeSync, ftruncateSync, mkdirSync, openSync, writeSync } from "node:fs";
import { join } from "node:path";
import { secretsOf, workerDbPath, workerDir, type WorkspacedConfig } from "./config.ts";
import { readProcStat } from "./identity.ts";
import { openWorkerDb } from "./db.ts";
import { must } from "./must.ts";
import { createOutbox } from "./outbox.ts";
import { createRedactor } from "./redact.ts";
import { createSessionStore } from "./store.ts";
import { createSupervisor, type SupervisorOptions } from "./supervisor.ts";
import { createTail, type TailOptions } from "./tail.ts";
import { createTransport, type TransportOptions } from "./transport.ts";
import { createWorkspaceManager } from "./workspaces.ts";

export type DaemonOptions = {
  config: WorkspacedConfig;
  /** Where credential values come from (redaction and the child's environment). Default process.env. */
  env?: Record<string, string | undefined>;
  /** Tests only: a fake adapter module for every child. */
  adapter?: SupervisorOptions["adapter"];
  workspaces?: SupervisorOptions["workspaces"];
  tail?: Pick<TailOptions, "pollBytes" | "chunkBytes">;
  supervisor?: Partial<Pick<SupervisorOptions, "timing" | "quiesce" | "faults" | "childScript">>;
  transport?: Partial<Pick<TransportOptions, "timing" | "createSocket">>;
  log?: (msg: string) => void;
};

/**
 * The daemon's parts wired together: worker.db (this process is its one migrator), the session store, the `enqueue`
 * boundary, the log tail, the supervisor and the nirvanad transport. `start` recovers every local session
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
  const tail = createTail({ db, outbox, store, log, ...o.tail });
  const workspaces = o.workspaces ?? createWorkspaceManager({ dataDir: workerDir(config) });
  // the transport and the supervisor need each other: the supervisor only calls `kick` after start
  let kick: (id?: string) => void = () => {};
  const supervisor = createSupervisor({
    config,
    store,
    outbox,
    tail,
    workspaces,
    kick: (id) => kick(id),
    credentialSource: env,
    log,
    ...(o.adapter ? { adapter: o.adapter } : {}),
    ...o.supervisor,
  });
  const transport = createTransport({
    config,
    store,
    outbox,
    log,
    ...o.transport,
    hooks: {
      onSession: (row) => supervisor.adopt(row),
      onInterrupt: (row) => supervisor.release(row),
      onReady: () => supervisor.leasesConfirmed(),
    },
  });
  kick = (id) => transport.kick(id);
  return {
    config,
    db,
    sqlite,
    store,
    outbox,
    tail,
    supervisor,
    transport,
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

const LOCK_EX = 2;
const LOCK_NB = 4;
const EWOULDBLOCK = 11;
let libc: ReturnType<typeof loadLibc> | undefined;
function loadLibc() {
  return dlopen(`libc.so.6`, {
    flock: { args: ["i32", "i32"], returns: "i32" },
    __errno_location: { args: [], returns: "ptr" },
  }).symbols;
}

/**
 * One daemon per data directory: `daemon.lock` is opened once and held with `flock(LOCK_EX | LOCK_NB)` for the life of
 * the process. The kernel drops the lock when the process exits or is killed, so there is no stale lock to take over
 * and no check-then-act window. Bun opens files close-on-exec, so session children do not inherit the lock (a test checks it). The
 * file's content, `{pid, pid_start}`, is for people reading it; it is never consulted. The file is never deleted (a
 * deleted-and-recreated file would be a different lock). Returns a release function. Linux only (libc via bun:ffi).
 */
export function acquireDataLock(dir: string): () => void {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const path = join(dir, "daemon.lock");
  const fd = openSync(path, constants.O_RDWR | constants.O_CREAT, 0o600);
  const { flock, __errno_location } = (libc ??= loadLibc());
  if (flock(fd, LOCK_EX | LOCK_NB) !== 0) {
    const errno = read.i32(must(__errno_location(), "errno location"));
    closeSync(fd);
    if (errno === EWOULDBLOCK) throw new Error(`another daemon already uses ${dir}`);
    throw new Error(`cannot lock ${path} (errno ${errno})`);
  }
  const me = readProcStat(process.pid);
  ftruncateSync(fd);
  writeSync(fd, JSON.stringify({ pid: process.pid, pid_start: me?.start ?? null }), 0);
  return () => closeSync(fd); // releases the lock
}
