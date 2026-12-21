import { closeSync, mkdirSync, openSync } from "node:fs";
import { join } from "node:path";
import { ResultPayload, type Json } from "@nirvana/protocol";
import { safeEnv, type Workspace } from "@nirvana/workspace";
import type { WorkspacedConfig } from "./config.ts";
import type { WorkerTx } from "./db.ts";
import { RESULT_FILE, SPEC_FILE, leaderStatus, readChildIdentity, type ChildIdentity } from "./identity.ts";
import type { Outbox } from "./outbox.ts";
import { EnqueueError } from "./outbox.ts";
import { SESSION_ENV, markedProcesses, quiesceSession, type QuiesceResult } from "./quiesce.ts";
import { QUESTION_SUMMARY, writeFileAtomic, type AdapterChoice, type ChildSpec } from "./session-child.ts";
import { isFinal, type SessionRow, type SessionStore } from "./store.ts";
import type { Tail } from "./tail.ts";
import { must } from "./must.ts";
import type { WorkspaceManager } from "./workspaces.ts";

export type SupervisorTiming = {
  /** How often a running session's leader is checked. */
  pollMs: number;
  /** Wait before a settle that failed (a database error) is tried again. */
  retryMs: number;
  /** Attempts to prepare a workspace before the session settles `failed`. */
  prepareAttempts: number;
  quiesceTimeoutMs: number;
};
export const DEFAULT_SUPERVISOR_TIMING: SupervisorTiming = { pollMs: 20, retryMs: 500, prepareAttempts: 3, quiesceTimeoutMs: 5000 };

/** Where tests stop a session (return a promise that never settles to freeze it, throw to fail the step). */
export type FaultPoint =
  | "claimed"
  | "preparing"
  | "prepared"
  | "spawning"
  | "spawned"
  | "running"
  | "settle:start"
  | "settle:drained"
  | "settle:quiesced"
  | "settle:checkpointed";
export type Faults = {
  at?: (point: FaultPoint, sessionId: string) => void | Promise<void>;
  /** Runs inside the transaction that queues the result (a throw rolls all of it back). */
  inSettleTx?: (tx: WorkerTx, sessionId: string) => void;
};

export type SupervisorOptions = {
  config: WorkspacedConfig;
  store: SessionStore;
  outbox: Outbox;
  tail: Tail;
  workspaces: Pick<WorkspaceManager, "create" | "checkpoint">;
  /** The transport's `kick`: a state or workspace change that may allow `session_open` or a send. */
  kick?: (sessionId?: string) => void;
  /** Tests only: run this module in every child instead of the real adapter. */
  adapter?: Extract<AdapterChoice, { module: string }>;
  /** Where the configured credential variables are read from for the child's environment. Default process.env. */
  credentialSource?: Record<string, string | undefined>;
  childScript?: string;
  timing?: Partial<SupervisorTiming>;
  quiesce?: (target: { pgid: number | null; sessionId: string }, o: { timeoutMs: number }) => Promise<QuiesceResult>;
  faults?: Faults;
  log?: (msg: string) => void;
};

const DEFAULT_CHILD = join(import.meta.dir, "session-child.ts");
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const msg = (e: Error) => e.message;

/** A string field of the task spec as the control plane sent it (the row holds it as JSON). */
const taskString = (task: object, key: string): string | undefined => {
  const v = Object.getOwnPropertyDescriptor(task, key)?.value;
  return typeof v === "string" ? v : undefined;
};

/** The workspace handle stored in the row (JSON), checked field by field. */
export function workspaceOf(w: { [key: string]: Json } | null): Workspace | null {
  if (w === null) return null;
  const str = (k: string): string => {
    const v = w[k];
    if (typeof v !== "string") throw new Error(`the stored workspace has no ${k}`);
    return v;
  };
  const base = { taskId: str("taskId"), path: str("path"), branch: str("branch"), repoPath: str("repoPath"), baseSha: str("baseSha") };
  return w.driver === "jj"
    ? { driver: "jj", ...base, hubPath: str("hubPath"), workspaceName: str("workspaceName") }
    : { driver: "worktree", ...base };
}

type Failed = { status: "failed"; summary: string };
const failed = (summary: string): Failed => ({ status: "failed", summary });

/** The session runner: preparing -> spawning -> running -> settled, and the recovery of every one of those states. */
export function createSupervisor(o: SupervisorOptions) {
  const { config, store, outbox, tail } = o;
  const t: SupervisorTiming = { ...DEFAULT_SUPERVISOR_TIMING, ...o.timing };
  const log = o.log ?? ((m: string) => console.error(m));
  const kick = o.kick ?? (() => {});
  const quiesce = o.quiesce ?? ((target, q) => quiesceSession(target, q));
  const fault = async (p: FaultPoint, id: string) => void (await o.faults?.at?.(p, id));
  const driving = new Map<string, Promise<void>>();
  const watchers = new Map<string, () => void>();
  let stopped = false;
  /** Rows found `preparing` at daemon start: their first create attempt recovers first. */
  const recovered = new Set<string>();

  /**
   * Recovered rows that would start NEW work (a workspace, a child) wait for the control plane to confirm their lease:
   * the first processed hello_ok interrupts every session whose lease is gone, and only then are they driven on.
   * Rows whose child already runs are not held back.
   */
  const unconfirmed = new Set<string>();
  let confirm!: () => void;
  const confirmed = new Promise<void>((r) => (confirm = r));

  /** The row if the session can still change: not final and no result queued. */
  const open = (id: string): SessionRow | null => {
    const r = store.get(id);
    return r && !isFinal(r.state) && !r.resultQueued ? r : null;
  };

  // ---- the process group

  /** The child's identity as far as it is known: the recorded one, else the published file. */
  const identityOf = (row: SessionRow): { id: ChildIdentity } | null => {
    if (row.pid !== null && row.pgid !== null && row.pidStart !== null)
      return { id: { pid: row.pid, pgid: row.pgid, pid_start: row.pidStart } };
    const f = readChildIdentity(row.dir);
    return f ? { id: f } : null;
  };

  /**
   * Kill everything the session started and wait until nothing is left: its process group, after checking the
   * identity (a leader pid that now belongs to another process, `reused`, means the group number is someone else's and
   * it is not signalled), and every process carrying the session's environment marker, which finds what left the group
   * (Claude Code runs each Bash command under setsid). The marker is checked even when no group is known. Returns null
   * when quiescent, else the pids still alive. It does not clear the pgid: `forgetGroup` does, once the caller's own
   * writes allow it.
   */
  async function endGroup(row: SessionRow): Promise<{ remaining: number[] } | null> {
    const known = identityOf(row);
    const pgid = known && leaderStatus({ pid: known.id.pid, pidStart: known.id.pid_start }) !== "reused" ? known.id.pgid : null;
    try {
      const r = await quiesce({ pgid, sessionId: row.id }, { timeoutMs: t.quiesceTimeoutMs });
      return r.quiescent ? null : { remaining: r.remaining };
    } catch (e) {
      log(`session ${row.id}: ${msg(e as Error)}`); // e.g. a refused pgid
      return { remaining: [] };
    }
  }
  /**
   * The group is known quiescent: forget the number (in `tx` when given). A row that never recorded its identity gets
   * the published one now, so that "pid set, pgid null" always means "this group has ended".
   */
  const forgetGroup = (row: SessionRow, tx?: WorkerTx) => {
    if (row.pid !== null && row.pgid === null) return; // already ended
    const known = row.pid === null ? identityOf(row) : null;
    store.clearGroup(row.id, tx, known ? { pid: known.id.pid, pidStart: known.id.pid_start } : undefined);
  };
  /** End the group and forget it. Returns false if it did not empty. */
  async function killGroup(row: SessionRow): Promise<boolean> {
    if ((await endGroup(row)) !== null) return false;
    forgetGroup(row);
    return true;
  }

  // ---- the session's life

  async function drive(id: string): Promise<void> {
    for (;;) {
      if (stopped) return;
      const row = open(id);
      if (!row) return;
      if (unconfirmed.has(id) && (row.state !== "spawning" || !readChildIdentity(row.dir)) && row.state !== "running") {
        // A `spawning` row's earlier child may publish while we wait: that is no new work, so look at child.pid again
        // every poll instead of only once (the drive loop re-checks the row and child.pid on `continue`).
        if (row.state === "spawning" && !(await Promise.race([confirmed.then(() => true), sleep(t.pollMs).then(() => false)]))) continue;
        await confirmed; // then look at the row again: an unconfirmed lease has interrupted it by now
        unconfirmed.delete(id);
        continue;
      }
      try {
        switch (row.state) {
          case "claimed":
            await fault("claimed", id);
            store.update(id, { state: "preparing" });
            break;
          case "preparing":
            await prepare(row);
            break;
          case "spawning":
            await spawn(row);
            break;
          case "running":
            await watch(row);
            break;
          default:
            return;
        }
      } catch (e) {
        if (stopped) return;
        log(`session ${id}: ${msg(e as Error)}; trying again`);
        await sleep(t.retryMs);
      }
    }
  }

  async function prepare(row: SessionRow): Promise<void> {
    await fault("preparing", row.id);
    const repo = taskString(row.task, "repo");
    const baseRef = taskString(row.task, "base_ref");
    let lastError = "";
    for (let attempt = 0; attempt < t.prepareAttempts; attempt++) {
      if (stopped || !open(row.id)) return;
      try {
        // A row already `preparing` at recovery (or a second attempt) may have left a half-made workspace behind.
        const { workspace, base } = await o.workspaces.create({
          taskId: row.taskId,
          repo: repo ?? "",
          baseRef: baseRef ?? "main",
          recover: row.state === "preparing" && (attempt > 0 || recovered.has(row.id)),
        });
        await fault("prepared", row.id);
        const made = { ...workspace, baseRef: base.ref ?? base.commit };
        if (!store.update(row.id, { workspace: made, state: "spawning" })) {
          // the lease was lost while the workspace was being made: the row is final, but the workspace is on disk
          // and the explicit cleanup can only find it through the row
          store.recordWorkspace(row.id, made);
          return;
        }
        kick(row.id);
        return;
      } catch (e) {
        lastError = msg(e as Error);
        log(`session ${row.id}: preparing the workspace failed (attempt ${attempt + 1}): ${lastError}`);
      }
    }
    // nothing usable was made: settle through the normal result path, without a workspace
    await settle(row, failed(`workspace preparation failed: ${lastError}`));
  }

  function writeSpec(row: SessionRow): void {
    const choice: AdapterChoice = o.adapter ?? { kind: row.runner };
    const spec: ChildSpec = {
      adapter: choice,
      // spec.env reaches the agent's tool commands (the adapters build their environment from it): the marker must too
      spec: { taskId: row.taskId, prompt: taskString(row.task, "prompt") ?? "", env: { [SESSION_ENV]: row.id } },
      workspace: must(workspaceOf(row.workspace), "the session workspace"),
    };
    writeFileAtomic(join(row.dir, SPEC_FILE), JSON.stringify(spec));
  }

  /** Explicit environment: the allowlist (PATH, HOME, ...) plus the configured credentials. Never the worker token. */
  function childEnv(sessionId: string): Record<string, string> {
    const src = o.credentialSource ?? process.env;
    const extra: Record<string, string> = { [SESSION_ENV]: sessionId }; // the marker quiesce finds the session's processes by
    for (const name of config.credentialEnv) {
      const v = src[name];
      if (v && v !== config.token) extra[name] = v;
    }
    return safeEnv(extra);
  }

  async function spawn(row: SessionRow): Promise<void> {
    let ident = readChildIdentity(row.dir);
    if (!ident) {
      await fault("spawning", row.id);
      // detached: the child leads its own process group. A duplicate child (a respawn after a crash that lost the
      // news) is harmless: the link() in publishIdentity lets exactly one run.
      let proc: ReturnType<typeof Bun.spawn>;
      try {
        mkdirSync(row.dir, { recursive: true, mode: 0o700 });
        writeSpec(row);
        const out = openSync(join(row.dir, "child.log"), "a", 0o600);
        try {
          proc = Bun.spawn([process.execPath, o.childScript ?? DEFAULT_CHILD, row.dir], {
            cwd: row.dir,
            env: childEnv(row.id),
            stdin: "ignore",
            stdout: out,
            stderr: out,
            detached: true,
          });
        } finally {
          closeSync(out);
        }
      } catch (e) {
        return void (await settle(row, failed(`could not start the session child: ${msg(e as Error)}`)));
      }
      proc.unref();
      await fault("spawned", row.id);
      let exited = false;
      void proc.exited.then(() => (exited = true));
      for (;;) {
        ident = readChildIdentity(row.dir);
        if (ident || stopped) break;
        if (exited) {
          ident = readChildIdentity(row.dir); // it may have published just before it exited
          break;
        }
        await sleep(2);
      }
      if (!ident) {
        if (stopped) return;
        return void (await settle(row, failed("session child exited without a result")));
      }
    }
    if (stopped) return;
    const updated = store.update(row.id, { pid: ident.pid, pgid: ident.pgid, pidStart: ident.pid_start, state: "running" });
    if (!updated) {
      // the lease was lost while the child started: nobody will settle this session, so end its group here
      await killGroup({ ...row, pid: ident.pid, pgid: ident.pgid, pidStart: ident.pid_start });
      return;
    }
    kick(row.id);
  }

  async function watch(row: SessionRow): Promise<void> {
    await fault("running", row.id);
    const stopTail = tail.watch(row.id);
    watchers.set(row.id, stopTail);
    try {
      for (;;) {
        const cur = open(row.id);
        if (!cur || stopped) return;
        if (cur.pid === null || cur.pidStart === null || leaderStatus({ pid: cur.pid, pidStart: cur.pidStart }) !== "alive") break;
        await sleep(t.pollMs);
      }
    } finally {
      stopTail();
      watchers.delete(row.id);
    }
    const cur = open(row.id);
    if (cur && !stopped) await settle(cur);
  }

  // ---- the settle path

  async function readResult(dir: string): Promise<{ [key: string]: Json }> {
    let text: string;
    try {
      text = await Bun.file(join(dir, RESULT_FILE)).text();
    } catch {
      return failed("session child exited without a result");
    }
    let v: Json;
    try {
      v = JSON.parse(text);
    } catch {
      return failed("session child left an unreadable result");
    }
    if (v === null || typeof v !== "object" || Array.isArray(v)) return failed("session child left an unusable result");
    if (ResultPayload.safeParse(v).success) return v;
    return v.status === "waiting" ? { ...v, status: "failed", summary: QUESTION_SUMMARY } : failed("session child left an unusable result");
  }

  /**
   * The plan's order. 1. drain every complete log line; 2. read result.json (absent: failed); 3. quiesce the group,
   * not quiescent: failed and the workspace is left alone; 4. a completed result with a workspace is checkpointed first
   * (an error makes it failed); 5. enqueue the result with `result_queued`, the state and the cleared pgid in one
   * transaction. `given` replaces step 2 (nothing ran, or the child never published).
   */
  async function settle(start: SessionRow, given?: Failed): Promise<void> {
    let row: SessionRow | null = start;
    while (row && !stopped) {
      try {
        await settleOnce(row, given);
        return;
      } catch (e) {
        if (e instanceof EnqueueError && (e.code === "closed" || e.code === "no_such_session")) return; // interrupted meanwhile
        if (stopped) return;
        log(`session ${row.id}: settling failed: ${msg(e as Error)}; trying again`);
        await sleep(t.retryMs);
        row = open(row.id);
      }
    }
  }

  async function settleOnce(first: SessionRow, given?: Failed): Promise<void> {
    const id = first.id;
    await fault("settle:start", id);
    await tail.drainAll(id); // bounded passes with a yield between them: a large backlog must not stall the event loop
    await fault("settle:drained", id);
    let result: { [key: string]: Json } = given ?? (await readResult(first.dir));
    const row = open(id); // fresh: the identity may have been recorded since
    if (!row) return;
    const alive = await endGroup(row);
    const quiescent = alive === null;
    if (alive) {
      result = failed(
        `session processes could not be stopped (still alive: pids ${alive.remaining.join(", ") || "unknown"}); the workspace was left alone`,
      );
    }
    await fault("settle:quiesced", id);
    if (!open(id)) return;
    const workspace = workspaceOf(row.workspace);
    if (quiescent && result.status === "completed" && workspace) {
      try {
        await o.workspaces.checkpoint(workspace);
      } catch (e) {
        result = failed(`checkpoint failed: ${msg(e as Error)}`);
      }
    }
    await fault("settle:checkpointed", id);
    const settled = row;
    const queue = (r: { [key: string]: Json }) =>
      outbox.enqueueResult(id, r, (tx) => {
        if (quiescent) forgetGroup(settled, tx); // the group is known empty: nothing may ever signal this number again
        o.faults?.inSettleTx?.(tx, id);
      });
    try {
      queue(result);
    } catch (e) {
      if (!(e instanceof EnqueueError) || e.code !== "bad_event") throw e;
      queue(failed(`the result was rejected: ${e.message}`)); // e.g. over the event size limit; retrying it would never end
    }
    kick(id);
  }

  return {
    /** The control plane has answered a hello: recovered rows may start new work (those without a lease were interrupted). */
    leasesConfirmed(): void {
      confirm();
    },
    /** A claim or adoption created this row (the transport's `onSession`). */
    adopt(row: SessionRow): void {
      if (stopped || driving.has(row.id)) return;
      const p = drive(row.id).finally(() => driving.delete(row.id));
      driving.set(row.id, p);
    },
    /**
     * Daemon start: every non-final session goes through its row of the recovery table; a final session that still
     * has a recorded group (the daemon died between interrupting it and killing it) gets its group ended.
     * `claimed`, `preparing`, `spawning` and `running` are driven on; `settled` is the transport's (drain, acks).
     */
    async recover(): Promise<void> {
      const marked = markedProcesses(); // one scan: what a dead session left behind, whatever group or session it is in
      for (const row of store.all()) {
        if (isFinal(row.state)) {
          // A group still recorded, or one that was never recorded (interrupted while the child was starting, so the
          // row has no pid but the child may have published one), or marked processes of an interrupted session. A row
          // with a pid and no pgid has ended its group: its number may belong to someone else by now, so the group is
          // left alone (the marker is unique to the session and is still swept).
          if (row.pgid !== null || row.pid === null || (row.state === "interrupted" && marked.has(row.id))) {
            await killGroup(row).catch((e) => log(`session ${row.id}: ${msg(e as Error)}`));
          }
          continue;
        }
        if (row.state === "preparing") recovered.add(row.id);
        unconfirmed.add(row.id);
        this.adopt(row);
      }
    },
    /**
     * The session lost its lease (the transport already marked it `interrupted` and dropped its outbox): stop reading
     * its log and kill its identified group. Nothing more is sent for it.
     */
    async release(row: SessionRow): Promise<void> {
      watchers.get(row.id)?.();
      await killGroup(row);
    },
    /** Stop driving sessions. Children keep running: a daemon restart does not kill agents. */
    async stop(): Promise<void> {
      stopped = true;
      for (const stop of watchers.values()) stop();
      watchers.clear();
    },
    /** Test helper: resolves when no session driver is running (they all wait or finished). */
    inFlight: () => driving.size,
  };
}
export type Supervisor = ReturnType<typeof createSupervisor>;
