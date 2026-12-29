import { ProcSafeError } from "@openclaw/proc-safe/errors";
import { readProcessCommand } from "@openclaw/proc-safe/inspect";
import psList from "ps-list";
import { signalProcess } from "./identity.ts";

const TERM_GRACE_MS = 2000;
const POLL_MS = 20;
/** Of a process that is ending, or that this user may not look into. */
const UNREADABLE = new Set(["access-denied", "incomplete", "layout-mismatch"]);
/** ENOENT and ESRCH, for which the library has no code: the process has ended while it was read. */
const HAS_ENDED = /\(os error [23]\)$/u;

export function isMarked(pid: number, name: string, value: string): boolean {
  try {
    return readProcessCommand(pid, { environmentKeys: [name] })?.environment[name] === value;
  } catch (error) {
    if (error instanceof ProcSafeError && (UNREADABLE.has(error.code) || HAS_ENDED.test(error.message))) return false;
    throw error;
  }
}

/** The processes of this user that have this variable in their environment, wherever they were started from. */
export async function findMarked(name: string, value: string): Promise<number[]> {
  const processes = await psList({ all: false });
  return processes.map(({ pid }) => pid).filter((pid) => isMarked(pid, name, value));
}

/** Stops them (docs/design/v0.md, "Stopping an agent"). Returns when none is left. On Windows nothing leaves the Job Object. */
export async function stopMarked(name: string, value: string): Promise<void> {
  if (process.platform === "win32") return;
  const deadline = Date.now() + TERM_GRACE_MS;
  const asked = new Set<number>();
  for (;;) {
    const left = await findMarked(name, value);
    if (left.length === 0) return;
    const isLate = Date.now() > deadline;
    for (const pid of left) {
      if (isLate) signalProcess(pid, "SIGKILL");
      else if (!asked.has(pid)) signalProcess(pid, "SIGTERM");
      asked.add(pid);
    }
    await Bun.sleep(POLL_MS);
  }
}
