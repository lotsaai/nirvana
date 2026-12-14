import { readdirSync, readFileSync } from "node:fs";

/**
 * Pids of the live members of process group `pgid`: every process whose group it is and that is not a zombie or
 * dead (a zombie cannot write anything, and `kill(-pgid, 0)` would report it as alive). Linux only (`/proc`).
 * The stat line is parsed after its last `)`, because the command name may contain spaces and parentheses.
 */
export function liveGroupMembers(pgid: number): number[] {
  const members: number[] = [];
  for (const entry of readdirSync("/proc")) {
    if (!/^\d+$/u.test(entry)) continue;
    let stat: string;
    try {
      stat = readFileSync(`/proc/${entry}/stat`, "utf8");
    } catch {
      continue; // exited while we were scanning
    }
    const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
    const state = fields[0];
    if (Number(fields[2]) === pgid && state !== "Z" && state !== "X") members.push(Number(entry));
  }
  return members;
}

/** The environment variable that marks every process of one session (value: the session id). */
export const SESSION_ENV = "NIRVANA_SESSION_ID";
const MARK = `${SESSION_ENV}=`;

/**
 * Live processes by session id, found through the marker in `/proc/<pid>/environ`: an entry that is exactly
 * `NIRVANA_SESSION_ID=<id>`, the id compared whole (never a prefix). Reaches what a process group cannot: a tool
 * command that started its own session (Claude Code runs every Bash command under setsid), a double-forked orphan.
 * Never lists pid 1 or this process. Processes we may not inspect are skipped quietly.
 *
 * Best effort: a process that scrubs its environment is not found. Real containment (a cgroup, a container or a VM)
 * comes with the container drivers, which are deferred.
 */
export function markedProcesses(): Map<string, number[]> {
  const out = new Map<string, number[]>();
  for (const entry of readdirSync("/proc")) {
    if (!/^\d+$/u.test(entry)) continue;
    const pid = Number(entry);
    if (pid <= 1 || pid === process.pid) continue;
    let environ: string;
    try {
      environ = readFileSync(`/proc/${entry}/environ`, "latin1"); // ids are ASCII; no decoding needed
    } catch {
      continue; // gone, or not ours to read
    }
    for (const kv of environ.split("\0")) {
      if (!kv.startsWith(MARK)) continue;
      const id = kv.slice(MARK.length);
      out.set(id, [...(out.get(id) ?? []), pid]);
    }
  }
  return out;
}

/** The live processes marked with this session id. */
export const markedMembers = (sessionId: string): number[] => markedProcesses().get(sessionId) ?? [];

export interface QuiesceOptions {
  /** How long to wait for the group to empty after SIGKILL. Default 5 s. */
  timeoutMs?: number;
  pollMs?: number;
  /** Test seams. */
  listMembers?: (pgid: number) => number[];
  kill?: (pgid: number) => void;
  listMarked?: (sessionId: string) => number[];
  killPid?: (pid: number) => void;
}

export interface QuiesceResult {
  quiescent: boolean;
  /** Pids still alive in the group when the wait ended (empty when quiescent). */
  remaining: number[];
}

const killGroup = (pgid: number) => {
  try {
    process.kill(-pgid, "SIGKILL");
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "ESRCH") throw e; // an empty group is exactly what we want
  }
};
/** One process, by pid (never a group). Gone is fine; so is one we may not signal (it is then reported alive). */
const killPid = (pid: number) => {
  if (!Number.isInteger(pid) || pid <= 1 || pid === process.pid) return;
  try {
    process.kill(pid, "SIGKILL");
  } catch {}
};

const ownGroup = () => {
  const afterComm = readFileSync("/proc/self/stat", "utf8").split(") ")[1];
  if (afterComm === undefined) throw new Error("unparseable /proc/self/stat");
  return Number(afterComm.split(" ")[2]);
};

/** Refuse "every process" (0, -1), init's group and our own: nothing may signal those. */
function assertSignalable(pgid: number): void {
  if (!Number.isInteger(pgid) || pgid <= 1) throw new Error(`refusing to signal process group ${pgid}`);
  if (pgid === ownGroup()) throw new Error(`refusing to signal our own process group ${pgid}`);
}

/**
 * SIGKILL a session's whole process group and wait until no live process has that group id. Call it before a
 * checkpoint, a destroy or a terminal result: the session leader may be gone while a grandchild still writes in the
 * workspace. A zombie-only group and an empty group are quiescent. It does not throw when the group stays alive
 * past the bound; the caller decides what that means (the plan: fail the session and leave the workspace alone).
 */
export function quiesceGroup(pgid: number, opts: QuiesceOptions = {}): Promise<QuiesceResult> {
  return quiesce(pgid, null, opts);
}

/**
 * `quiesceGroup` plus the marker sweep: the group (when `pgid` is known; null when the row never recorded one, or
 * the number was reused and must not be signalled) and every process marked with the session id, killed by pid. The
 * kill and the check repeat until neither finds a live process, within the bound.
 */
export function quiesceSession(target: { pgid: number | null; sessionId: string }, opts: QuiesceOptions = {}): Promise<QuiesceResult> {
  return quiesce(target.pgid, target.sessionId, opts);
}

async function quiesce(pgid: number | null, sessionId: string | null, opts: QuiesceOptions): Promise<QuiesceResult> {
  if (pgid !== null) assertSignalable(pgid);
  const list = opts.listMembers ?? liveGroupMembers;
  const kill = opts.kill ?? killGroup;
  const marked = opts.listMarked ?? markedMembers;
  const killOne = opts.killPid ?? killPid;
  const pollMs = opts.pollMs ?? 5;
  const deadline = performance.now() + (opts.timeoutMs ?? 5000);
  for (;;) {
    // repeated: cheap, and covers a member that was mid-fork when the first signal landed
    if (pgid !== null) kill(pgid);
    if (sessionId !== null) for (const pid of marked(sessionId)) killOne(pid);
    const remaining = [...new Set([...(pgid !== null ? list(pgid) : []), ...(sessionId !== null ? marked(sessionId) : [])])];
    if (remaining.length === 0) return { quiescent: true, remaining };
    if (performance.now() >= deadline) return { quiescent: false, remaining };
    await Bun.sleep(pollMs);
  }
}
