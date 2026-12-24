import type { AgentSessionId, ExecutionId } from "@nirvana/nirvanad/model";
import { closeSync, mkdirSync, openSync, readSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { sessionWrittenAt, type AgentKind } from "@nirvana/agents";
import { safeEnv, type Workspace } from "@nirvana/workspace";
import { EXECUTION_ENV, leaderStatus, readChildIdentity, stopProcesses } from "../processes";
import { findRun, openRun, updateRun, type AgentEnd, type Role, type Run, type StopReason, type WorkerDb } from "../record";
import { EVENTS_FILE, SPEC_FILE } from "./files.ts";
import { addUsage, apply, findHang, newProgress, type Progress } from "./progress.ts";
import type { Begin, ChildSpec, LoggedEvent } from "./types.ts";

// Runs one agent of a job execution to its end (docs/design/v0.md, 5.9): starts it, finds hangs and crashes, resumes it.
// Everything a decision needs is in the record or in the run's files, so a restarted daemon decides the same.

const MAX_RESUMES = 5;
const POLL_MS = 100;

export type RunOptions = {
  db: WorkerDb;
  executionId: ExecutionId;
  role: Role;
  /** The files of this agent's runs. */
  dir: string;
  agent: AgentKind;
  workspace: Workspace;
  /** Read only when the agent has no session yet. */
  begin: () => Promise<Begin>;
  /** Seconds. */
  idleTimeout: number;
  /** The variables that the harness needs to sign in. */
  credentials: Record<string, string>;
  /** Resolves when the worker holds a confirmed lease. A crashed agent is not resumed before. */
  confirmed: () => Promise<void>;
  onSession?: (sessionId: AgentSessionId) => void;
  log: (message: string) => void;
  testAgent?: string;
};

export type RunEnd = AgentEnd | { kind: "stopped"; reason: Exclude<StopReason, "hang"> };

/** Kill every process of the job execution. A group is signalled only if its leader is still the recorded one. */
async function killProcesses(executionId: ExecutionId, run: Run | null): Promise<void> {
  const known = run && run.pid !== null && run.pidStart !== null ? { pid: run.pid, pidStart: run.pidStart } : null;
  const pgid = known && leaderStatus(known) !== "reused" ? known.pid : null; // the child leads its group
  while (!(await stopProcesses({ pgid, executionId })).quiescent);
}

/** Stop the agent, also when its run has already ended. */
export async function stopAgent(db: WorkerDb, executionId: ExecutionId, role: Role): Promise<void> {
  const run = findRun(db, executionId, role);
  await killProcesses(executionId, run);
  if (run) updateRun(db, run, { pid: null, pidStart: null });
}

/** Reads the complete lines that were added to the events file. */
function createReader(path: string): (onEvent: (e: LoggedEvent) => void) => void {
  let offset = 0;
  return (onEvent) => {
    const size = statSync(path, { throwIfNoEntry: false })?.size ?? 0;
    if (size <= offset) return;
    const buffer = Buffer.alloc(size - offset);
    const fd = openSync(path, "r");
    const length = readSync(fd, buffer, 0, buffer.length, offset);
    closeSync(fd);
    const end = buffer.subarray(0, length).lastIndexOf(10) + 1;
    offset += end;
    for (const line of buffer.subarray(0, end).toString("utf8").split("\n")) if (line) onEvent(JSON.parse(line) as LoggedEvent);
  };
}

export function runAgent(o: RunOptions): {
  end: Promise<RunEnd>;

  detach: () => Promise<void>;
} {
  const { db, executionId, role } = o;
  const runDir = join(o.dir, "run");
  const steerFile = join(o.dir, "steer.txt");
  const key = { executionId, role };
  let detached = false;
  let signalDetach = () => {};
  const detach = new Promise<"detached">((resolve) => (signalDetach = () => resolve("detached")));
  const current = (): Run => openRun(db, executionId, role);

  async function input(run: Run): Promise<ChildSpec["input"] | null> {
    const steerText = Bun.file(steerFile);
    const steer = (await steerText.exists()) ? { steer: await steerText.text() } : {};
    const begin = await Promise.race([o.begin(), detach]);
    if (begin === "detached") return null;
    // The adapter ignores the transcript and the reply once the session has continued.
    if (!("prompt" in begin)) return { ...begin, ...steer };
    return run.agentSessionId === null ? begin : { sessionId: run.agentSessionId, ...steer };
  }

  async function launch(run: Run): Promise<void> {
    const beginWith = await input(run);
    if (!beginWith) return;
    const spec: ChildSpec = {
      agent: o.agent,
      workspace: o.workspace,
      env: { [EXECUTION_ENV]: executionId },
      input: beginWith,
      ...(o.testAgent ? { testAgent: o.testAgent } : {}),
    };
    // Without a recorded process nothing may be left of an earlier attempt.
    await stopAgent(db, executionId, role);
    if (current().stopReason) return; // it came while the input was fetched
    rmSync(runDir, { recursive: true, force: true });
    mkdirSync(runDir, { recursive: true, mode: 0o700 });
    writeFileSync(join(runDir, SPEC_FILE), JSON.stringify(spec), { mode: 0o600 });
    const out = openSync(join(o.dir, "child.log"), "a", 0o600);
    const child = Bun.spawn([process.execPath, join(import.meta.dir, "child.ts"), runDir], {
      cwd: o.dir,
      env: safeEnv({ ...o.credentials, [EXECUTION_ENV]: executionId }),
      stdin: "ignore",
      stdout: out,
      stderr: out,
      detached: true,
    });
    closeSync(out);
    child.unref();
    let identity = readChildIdentity(runDir);
    while (!identity && child.exitCode === null && child.signalCode === null) {
      await Bun.sleep(5);
      identity = readChildIdentity(runDir);
    }
    if (identity) updateRun(db, key, { pid: identity.pid, pidStart: identity.pid_start });
  }

  /** Follow the run until its process has ended or the worker has to stop it. */
  async function follow(): Promise<Progress> {
    const read = createReader(join(runDir, EVENTS_FILE));
    let announced = false;
    const progress = newProgress(statSync(join(runDir, SPEC_FILE), { throwIfNoEntry: false })?.mtimeMs ?? Date.now());
    const readAll = () => read((e) => apply(progress, e));
    for (;;) {
      const run = current();
      const alive = run.pid !== null && run.pidStart !== null && leaderStatus({ pid: run.pid, pidStart: run.pidStart }) === "alive";
      readAll(); // after the look at the process: what it wrote before it ended is then read
      if (progress.sessionId && progress.sessionId !== run.agentSessionId) {
        updateRun(db, key, { agentSessionId: progress.sessionId });
      }
      if (progress.sessionId && !announced) {
        announced = true;
        // Delivered, unless it is meant for the next run.
        if (!run.stopReason) rmSync(steerFile, { force: true });
        o.onSession?.(progress.sessionId);
      }
      if (progress.progressed && run.resumes > 0) updateRun(db, key, { resumes: 0 });
      if (detached || !alive || progress.last || run.stopReason) return progress;
      let hang = findHang(progress, o.idleTimeout * 1000, Date.now());
      if (hang && !hang.steer && progress.sessionId) {
        // The harness may have written to the session without reporting an event.
        progress.outputAt = Math.max(progress.outputAt, await sessionWrittenAt(o.agent, progress.sessionId, o.workspace));
        hang = findHang(progress, o.idleTimeout * 1000, Date.now());
      }
      if (hang) {
        o.log(`job execution ${executionId}: the ${role} agent hangs${hang.steer ? " in a tool call" : ""}`);
        rmSync(steerFile, { force: true });
        if (hang.steer) {
          writeFileSync(`${steerFile}.tmp`, hang.steer, { mode: 0o600 });
          renameSync(`${steerFile}.tmp`, steerFile);
        }
        updateRun(db, key, { stopReason: "hang" });
        return progress;
      }
      await Bun.sleep(POLL_MS);
    }
  }

  /** Let the harness end the run by itself, so that its session is complete, before the processes are killed. */
  async function endRun(progress: Progress): Promise<void> {
    const { pid, pidStart } = current();
    if (pid !== null && pidStart !== null && !progress.last) {
      const leader = { pid, pidStart };
      if (leaderStatus(leader) === "alive") process.kill(pid, "SIGTERM");
      for (const end = Date.now() + 5000; leaderStatus(leader) === "alive" && Date.now() < end;) await Bun.sleep(20);
      createReader(join(runDir, EVENTS_FILE))((e) => {
        if (e.event.type === "question" || e.event.type === "result") progress.last = e.event;
      });
    }
    await killProcesses(executionId, current());
  }

  /** Null when the agent has to be resumed. */
  function decide(run: Run, { last }: Progress): RunEnd | null {
    const { stopReason, usage } = run;
    if (stopReason === "stale_lease") return { kind: "stopped", reason: stopReason };
    if (last?.type === "question") return { kind: "question", id: last.questionId, text: questionText(last), usage };
    if (last?.type === "result" && last.outcome === "completed") return { kind: "completed", summary: last.summary, usage };
    if (stopReason === "cancel") return { kind: "stopped", reason: stopReason };
    if (last?.type === "result" && last.outcome === "failed" && stopReason === null)
      return { kind: "failed", summary: last.summary, usage };
    if (run.agentSessionId === null) return { kind: "failed", summary: "the agent ended before it had a session", usage };
    if (run.resumes >= MAX_RESUMES) {
      return { kind: "failed", summary: `the agent made no progress in ${MAX_RESUMES} resumes in a row`, usage };
    }
    return null;
  }

  /** Null when the daemon ends. */
  async function drive(): Promise<RunEnd | null> {
    mkdirSync(o.dir, { recursive: true, mode: 0o700 });
    for (;;) {
      let run = current();
      if (run.end) return run.end;
      if (run.pid === null) {
        if (run.stopReason === "cancel" || run.stopReason === "stale_lease") {
          await stopAgent(db, executionId, role);
          return { kind: "stopped", reason: run.stopReason };
        }
        await launch(run);
        if (detached) return null;
        if (current().pid === null && current().stopReason) continue;
      }
      const progress = await follow();
      if (detached) return null;
      await endRun(progress);
      run = current();
      const usage = addUsage(run.usage, progress.usage);
      const end = decide({ ...run, usage }, progress);
      if (end?.kind === "stopped") {
        updateRun(db, key, { pid: null, pidStart: null, usage });
        return end;
      }
      // One update for what the run led to: a daemon that stops before it looks at the same run again.
      if (end) {
        updateRun(db, key, { pid: null, pidStart: null, usage, end });
        return end;
      }
      if (run.stopReason === null) {
        o.log(`job execution ${executionId}: the ${role} agent crashed`);
        await Promise.race([o.confirmed(), detach]);
        if (detached) return null;
        if (current().stopReason) continue;
      }
      updateRun(db, key, { pid: null, pidStart: null, usage, stopReason: null, resumes: run.resumes + 1 });
    }
  }

  const driving = drive();
  return {
    /** Never resolves after `detach`. */
    end: driving.then((end) => end ?? new Promise<never>(() => {})),
    /** The daemon ends, and the agent keeps running. Resolves when the record is no longer used. */
    detach: async () => {
      detached = true;
      signalDetach();
      await driving.catch(() => {}); // `end` reports it
    },
  };
}

function questionText({ text, options }: { text: string; options?: string[] }): string {
  return options ? `${text}\n${options.map((o) => `- ${o}`).join("\n")}` : text;
}
