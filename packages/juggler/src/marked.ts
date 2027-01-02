import { ProcSafeError } from "@openclaw/proc-safe/errors";
import { listProcesses, readProcessCommand } from "@openclaw/proc-safe/inspect";
import psList from "ps-list";
import { isRunning, signalProcess, waitForExit } from "./identity.ts";

const TERM_GRACE_MS = 2000;
/** Of a process that is ending, or that this user may not look into. */
const UNREADABLE = new Set(["access-denied", "incomplete", "layout-mismatch"]);
/** ENOENT and ESRCH, for which the library has no code: the process has ended while it was read. */
const HAS_ENDED = /\(os error [23]\)$/u;
/** Windows reports ERROR_PARTIAL_COPY if the process loses its address space during inspection. */
const PARTIAL_COPY = /ReadProcessMemory failed \(299\)$/u;

export function isMarked(pid: number, name: string, value: string): boolean {
  try {
    return readProcessCommand(pid, { environmentKeys: [name] })?.environment[name] === value;
  } catch (error) {
    if (error instanceof ProcSafeError) {
      if (UNREADABLE.has(error.code) || HAS_ENDED.test(error.message)) return false;
      // Darwin can report EINVAL when the process has no readable argument area.
      if (process.platform === "darwin" && error.message.endsWith("(os error 22)")) return false;
      if (process.platform === "win32") {
        if (PARTIAL_COPY.test(error.message)) return false;
        // ERROR_NOACCESS can mean the process lost its address space. Do not infer exit from the read failure alone.
        if (error.code === "operation-failed" && error.message.endsWith("ReadProcessMemory failed (998)") && !isRunning(pid)) return false;
      }
    }
    throw error;
  }
}

/** The processes of this user that have this variable in their environment, wherever they were started from. */
export async function findMarked(name: string, value: string): Promise<number[]> {
  const marked: number[] = [];
  if (process.platform === "win32") {
    // ps-list ignores its owner filter on Windows. Keep unknown owners eligible, but don't read other users' environments.
    for (const { pid, owner, identity } of listProcesses({ timeoutMs: 5000 })) {
      if (pid > 0 && owner !== "different" && !identity?.exited && isMarked(pid, name, value)) marked.push(pid);
    }
  } else {
    for (const { pid } of await psList({ all: false })) {
      if (pid > 0 && isMarked(pid, name, value)) marked.push(pid);
    }
  }
  return marked;
}

/** Stops them (docs/design/v0.md, "Stopping an agent"). Returns when none is left. On Windows nothing leaves the Job Object. */
export async function stopMarked(name: string, value: string): Promise<void> {
  if (process.platform === "win32") return;
  const grace = AbortSignal.timeout(TERM_GRACE_MS);
  for (;;) {
    const left = await findMarked(name, value);
    if (left.length === 0) return;
    const force = grace.aborted;
    for (const pid of left) signalProcess(pid, force ? "SIGKILL" : "SIGTERM");
    await Promise.all(left.map((pid) => waitForExit(pid, force ? undefined : grace)));
  }
}
