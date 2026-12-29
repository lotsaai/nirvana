import { readProcessIdentity } from "@openclaw/proc-safe/identity";
import si from "systeminformation";

/** A process id is used again after its process has ended. Together with the start it is this process, and no later one. */
export interface ProcessIdentity {
  readonly pid: number;
  /** RFC 3339. */
  readonly started_at: string;
}

/** On Linux the start is estimated from the clock, which can be adjusted in between. */
const START_TOLERANCE_MS = 1000;

/** In milliseconds since the epoch. Null when no such process lives, which a zombie does not. */
function startOf(pid: number): number | null {
  const found = readProcessIdentity(pid);
  return found && !found.exited ? found.startTimeMicros / 1000 : null;
}

/** Adds the start to each. Throws when one of them is no living process. */
export function identifyProcesses<T extends { readonly pid: number }>(processes: readonly T[]): (T & ProcessIdentity)[] {
  return processes.map((process) => {
    const start = startOf(process.pid);
    if (start === null) throw new Error(`process ${process.pid} does not live`);
    return { ...process, started_at: new Date(start).toISOString() };
  });
}

/** Those that live no more: also a zombie, and one whose id another process has now. */
export function findEnded(identities: readonly ProcessIdentity[]): ProcessIdentity[] {
  return identities.filter(({ pid, started_at }) => {
    const start = startOf(pid);
    return start === null || !(Math.abs(start - Date.parse(started_at)) <= START_TOLERANCE_MS);
  });
}

/** The processes that listen on a local TCP port. Throws when the system does not tell which. */
export async function listenersOn(port: number): Promise<number[]> {
  const connections = await si.networkConnections();
  return connections
    .filter(({ state, localPort }) => state === "LISTEN" && localPort === String(port))
    .map(({ pid }) => {
      if (!pid) throw new Error(`the process that listens on port ${port} cannot be found out`);
      return pid;
    });
}
