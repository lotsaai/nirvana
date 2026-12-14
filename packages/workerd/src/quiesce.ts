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

export interface QuiesceOptions {
  /** How long to wait for the group to empty after SIGKILL. Default 5 s. */
  timeoutMs?: number;
  pollMs?: number;
  /** Test seams. */
  listMembers?: (pgid: number) => number[];
  kill?: (pgid: number) => void;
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

const ownGroup = () => {
  const afterComm = readFileSync("/proc/self/stat", "utf8").split(") ")[1];
  if (afterComm === undefined) throw new Error("unparseable /proc/self/stat");
  return Number(afterComm.split(" ")[2]);
};

/**
 * SIGKILL a session's whole process group and wait until no live process has that group id. Call it before a
 * checkpoint, a destroy or a terminal result: the session leader may be gone while a grandchild still writes in the
 * workspace. A zombie-only group and an empty group are quiescent. It does not throw when the group stays alive
 * past the bound; the caller decides what that means (the plan: fail the session and leave the workspace alone).
 */
export async function quiesceGroup(pgid: number, opts: QuiesceOptions = {}): Promise<QuiesceResult> {
  // Never signal "every process" (0, -1), init's group, or ourselves.
  if (!Number.isInteger(pgid) || pgid <= 1) throw new Error(`refusing to signal process group ${pgid}`);
  if (pgid === ownGroup()) throw new Error(`refusing to signal our own process group ${pgid}`);
  const list = opts.listMembers ?? liveGroupMembers;
  const kill = opts.kill ?? killGroup;
  const pollMs = opts.pollMs ?? 5;
  const deadline = performance.now() + (opts.timeoutMs ?? 5000);
  for (;;) {
    kill(pgid); // repeated: cheap, and covers a member that was mid-fork when the first signal landed
    const remaining = list(pgid);
    if (remaining.length === 0) return { quiescent: true, remaining };
    if (performance.now() >= deadline) return { quiescent: false, remaining };
    await Bun.sleep(pollMs);
  }
}
