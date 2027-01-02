import { mkdtempDisposableSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ProcSafeError } from "@openclaw/proc-safe/errors";
import { type ProcessIdentity as Observed, readProcessIdentity } from "@openclaw/proc-safe/identity";
import { stopWindowsJob } from "./windows-job.ts";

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

/** For a clock that was set in between. */
const CLOCK_TOLERANCE = 60_000_000;

function isSame({ start, startSinceBoot }: ProcessIdentity, found: Observed): boolean {
  if (startSinceBoot === null) return found.startTimeMicros === start;
  return found.startTimeSinceBootMicros === startSinceBoot && Math.abs(found.startTimeMicros - start) < CLOCK_TOLERANCE;
}

/** Null when no such process lives, which a zombie does not. */
function observe(pid: number): Observed | null {
  let found: Observed | null;
  try {
    found = readProcessIdentity(pid);
  } catch (error) {
    if (
      process.platform !== "linux" ||
      !(error instanceof ProcSafeError) ||
      !/^incomplete: procfs thread(?: count|-group ID) unavailable$/u.test(error.message)
    )
      throw error;
    // Linux can unlink a PID while proc-safe is still reading its open procfs entry.
    found = readProcessIdentity(pid);
  }
  return found?.exited ? null : found;
}

export const isRunning = (pid: number): boolean => observe(pid) !== null;

/** A restarted worker has no child handle. Wait for the OS to report exit, not for a polling interval. */
export async function waitForExit(pid: number, signal?: AbortSignal): Promise<void> {
  if (!isRunning(pid) || signal?.aborted) return;
  const platform = process.platform;
  using pidDirectory =
    platform === "win32" || platform === "darwin" ? undefined : mkdtempDisposableSync(join(tmpdir(), "nirvana-pidwait-"));
  let command: string[];
  if (pidDirectory) {
    const pidFile = join(pidDirectory.path, "pid");
    writeFileSync(pidFile, `${pid}\n`);
    command = ["pidwait", "-F", pidFile];
  } else if (platform === "win32") {
    command = ["powershell.exe", "-NoProfile", "-NonInteractive", "-Command", `Wait-Process -Id ${pid}`];
  } else {
    command = [
      "python3",
      "-c",
      "import select,sys; q=select.kqueue(); q.control([select.kevent(int(sys.argv[1]),filter=select.KQ_FILTER_PROC,flags=select.KQ_EV_ADD,fflags=select.KQ_NOTE_EXIT)],1)",
      String(pid),
    ];
  }
  const waiter = Bun.spawn(command, { stdout: "ignore", stderr: "pipe", ...(signal && { signal }) });
  const [code, error] = await Promise.all([waiter.exited, new Response(waiter.stderr).text()]);
  if (!signal?.aborted && isRunning(pid)) throw new Error(`waiting for pid ${pid} failed (${code}): ${error.trim()}`);
}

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

/** Stops a recorded launch, and waits for its guard to finish. A new process with the same ID is left alone. */
export async function stopIdentified(identity: ProcessIdentity): Promise<void> {
  if (process.platform === "win32") return stopWindowsJob(identity);
  const found = observe(identity.pid);
  if (!found || !isSame(identity, found)) return;
  signalProcess(identity.pid, "SIGTERM");
  await waitForExit(identity.pid);
}
