import { readdirSync, readFileSync, statSync } from "node:fs";

const TERM_GRACE_MS = 2000;
const POLL_MS = 20;

/** Whether a child gets a process group of its own. On Windows it would then outlive this process. */
export const OWN_GROUP = process.platform !== "win32";

/** A process id is used again after its process has ended, but not with the same start. */
export interface ProcessIdentity {
  readonly pid: number;
  readonly group: number;
  /** The boot of the machine, and when the process started in it. */
  readonly start: string;
}

interface ListedProcess extends ProcessIdentity {
  /** What is left of it only waits for its parent. */
  readonly hasEnded: boolean;
  /** Whether the entry is in its environment. */
  readonly isMarked: boolean;
}

/** Null when the process has ended, or is not one of this user. */
function readProc(pid: string, file: "stat" | "environ"): string | null {
  try {
    return readFileSync(`/proc/${pid}/${file}`, "utf8");
  } catch (error) {
    if (error instanceof Error && "code" in error && ["ENOENT", "ESRCH", "EACCES", "EPERM"].includes(String(error.code))) return null;
    throw error;
  }
}

function listWithProc(entry: string): ListedProcess[] {
  const boot = readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim();
  const user = process.getuid?.();
  return readdirSync("/proc").flatMap((pid) => {
    if (!/^\d+$/u.test(pid) || statSync(`/proc/${pid}`, { throwIfNoEntry: false })?.uid !== user) return [];
    const stat = readProc(pid, "stat");
    if (stat === null) return [];
    // The name of the program comes before, in parentheses, and can hold any character. See proc_pid_stat(5).
    const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
    const isMarked = readProc(pid, "environ")?.split("\0").includes(entry) ?? false;
    const hasEnded = fields[0] === "Z" || fields[0] === "X";
    return [{ pid: Number(pid), group: Number(fields[2]), start: `${boot} ${fields[19]}`, hasEnded, isMarked }];
  });
}

function outputOf(...command: readonly string[]): string {
  const { exitCode, stdout, stderr } = Bun.spawnSync([...command], { env: { PATH: process.env.PATH, LC_ALL: "C" } });
  if (exitCode !== 0) throw new Error(`${command.join(" ")} failed (exit ${exitCode}): ${stderr.toString().trim()}`);
  return stdout.toString();
}

/** For macOS, which has no /proc. */
function listWithPs(entry: string): ListedProcess[] {
  const boot = outputOf("sysctl", "-n", "kern.bootsessionuuid").trim();
  const list = (...options: readonly string[]) => {
    const listing = outputOf("ps", ...options, "-ww", "-U", String(process.getuid?.()), "-o", "pid=,pgid=,stat=,lstart=,command=");
    const line = /^\s*(?<pid>\d+)\s+(?<group>\d+)\s+(?<state>\S+)\s+(?<start>\S+\s+\S+\s+\S+\s+\S+\s+\S+)\s(?<command>.*)$/gmu;
    return new Map([...listing.matchAll(line)].map(({ groups = {} }) => [Number(groups.pid), groups]));
  };
  const withoutEnvironment = list();
  return [...list("-E")].flatMap(([pid, { group, state = "", start, command = "" }]) => {
    const known = withoutEnvironment.get(pid);
    // The environment follows the arguments, which must not be taken for it.
    const environment = known?.start === start ? command.slice(known?.command?.length) : "";
    const isMarked = environment.split(" ").includes(entry);
    return [{ pid, group: Number(group), start: `${boot} ${start}`, hasEnded: state.startsWith("Z"), isMarked }];
  });
}

const listProcesses = process.platform === "linux" ? listWithProc : listWithPs;

/** What a child is known by after a restart. It has to be asked for right after the start. Null on Windows. */
export function identifyProcess(pid: number): ProcessIdentity | null {
  if (!OWN_GROUP) return null;
  const found = listProcesses("").find((process) => process.pid === pid);
  return found ? { pid, group: found.group, start: found.start } : null;
}

const keyOf = ({ pid, start }: ProcessIdentity): string => `${pid} ${start}`;

function send(target: number, signal: "SIGTERM" | "SIGKILL"): void {
  try {
    process.kill(target, signal);
  } catch (error) {
    // It has ended in the meantime.
    if (!(error instanceof Error && "code" in error && error.code === "ESRCH")) throw error;
  }
}

/** Asks a child to end, with its process group. It was started with `detached: OWN_GROUP`. */
export function terminate(child: Bun.Subprocess): void {
  if (OWN_GROUP) send(-child.pid, "SIGTERM");
  else child.kill();
}

/**
 * Stops the process group of a leader, and the processes of this user that have this `NAME=value` in their environment,
 * wherever they were started from. Returns when none is left. `child` is the leader, when this process has started it.
 *
 * A group keeps its id as long as one process is in it, and then another one can get that id. When the leader has ended,
 * the group is therefore only known by a process in it: one with the entry, or one that was in it before.
 */
export async function stopProcesses(entry: string, leader: ProcessIdentity | null, child?: Bun.Subprocess): Promise<void> {
  if (!OWN_GROUP) {
    // shortcut: this reaches the children of a process that lives, and nothing after a crash of the daemon or of the child.
    // Windows needs a Job Object that ends its processes when it is closed, before workers run there.
    if (child) await Bun.spawn(["taskkill", "/PID", String(child.pid), "/T", "/F"], { stdout: "ignore", stderr: "ignore" }).exited;
    return;
  }
  const deadline = Date.now() + TERM_GRACE_MS;
  const asked = new Set<number>();
  // This process has watched its child until now.
  let isWatched = child !== undefined && child.pid === leader?.pid;
  let members = new Set<string>();
  for (;;) {
    const processes = listProcesses(entry);
    const groups = new Set(processes.filter(({ pid, group, isMarked }) => isMarked && pid === group).map(({ group }) => group));
    if (leader) {
      const found = processes.find(({ pid }) => pid === leader.pid);
      const present = processes.filter(({ group }) => group === leader.group);
      const isKnown = isWatched || present.some((process) => process.isMarked || members.has(keyOf(process)));
      const isOurs = found ? found.start === leader.start : isKnown;
      if (isOurs) groups.add(leader.group);
      members = new Set(isOurs ? present.map(keyOf) : []);
      isWatched = false;
    }
    const left = processes.filter(({ group, isMarked, hasEnded }) => !hasEnded && (isMarked || groups.has(group)));
    if (left.length === 0) return;
    // A leader that holds the group for a program outlives SIGTERM, and is the last to go.
    const isHeld = asked.size > 0 && left.every(({ pid }) => pid === leader?.pid);
    const isLate = isHeld || Date.now() > deadline;
    for (const target of new Set(left.map(({ pid, group }) => (groups.has(group) ? -group : pid)))) {
      if (isLate) send(target, "SIGKILL");
      else if (!asked.has(target)) send(target, "SIGTERM");
      asked.add(target);
    }
    await Bun.sleep(POLL_MS);
  }
}
