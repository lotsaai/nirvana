import { type ProcessIdentity as Observed, readProcessIdentity } from "@openclaw/proc-safe/identity";

/** A process id is used again after its process has ended, but not with the same start. */
export interface ProcessIdentity {
  readonly pid: number;
  /** The process group that it leads. Null on Windows, which has none. */
  readonly group: number | null;
  /** In microseconds since the epoch. On Linux it is estimated, and moves with the clock. */
  readonly start: number;
  /** In microseconds, on Linux only. It is exact, and can repeat after the machine was started again. */
  readonly startSinceBoot: number | null;
}

const POLL_MS = 20;
/** For a clock that was set in between. */
const CLOCK_TOLERANCE = 60_000_000;

function isSame({ start, startSinceBoot }: ProcessIdentity, found: Observed): boolean {
  if (startSinceBoot === null) return found.startTimeMicros === start;
  return found.startTimeSinceBootMicros === startSinceBoot && Math.abs(found.startTimeMicros - start) < CLOCK_TOLERANCE;
}

/** Null when no such process lives, which a zombie does not. */
function observe(pid: number): Observed | null {
  const found = readProcessIdentity(pid);
  return found?.exited ? null : found;
}

export const isRunning = (pid: number): boolean => observe(pid) !== null;

/** What a child that leads its group is known by after a restart. Null when it has ended. */
export function identifyLeader(pid: number): ProcessIdentity | null {
  const found = observe(pid);
  if (!found) return null;
  const group = process.platform === "win32" ? null : pid;
  return { pid, group, start: found.startTimeMicros, startSinceBoot: found.startTimeSinceBootMicros ?? null };
}

/** Sends a signal to a process, which can have ended in the meantime. */
export function signalProcess(pid: number, signal: "SIGTERM" | "SIGKILL"): void {
  try {
    process.kill(pid, signal);
  } catch (error) {
    if (!(error instanceof Error && "code" in error && error.code === "ESRCH")) throw error;
  }
}

/** Stops a recorded process, and returns when it has ended. Another one that has its id now is left alone. */
export async function stopIdentified(identity: ProcessIdentity): Promise<void> {
  for (let isAsked = false; ; isAsked = true) {
    const found = observe(identity.pid);
    if (!found || !isSame(identity, found)) return;
    if (!isAsked) signalProcess(identity.pid, "SIGTERM");
    await Bun.sleep(POLL_MS);
  }
}
