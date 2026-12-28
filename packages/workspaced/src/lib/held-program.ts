import { closeSync } from "node:fs";
import { join } from "node:path";
import { identifyProcess, OWN_GROUP, type ProcessIdentity } from "./processes.ts";

/** How a program has ended, or why it could not be started. All is null when its group was stopped first. */
export interface ProgramExit {
  readonly code: number | null;
  readonly signal: NodeJS.Signals | number | null;
  readonly error: string | null;
}

export interface HeldProgram {
  /** The leader of the process group, with the pipes of the program. It ends when the group is stopped. */
  readonly leader: Bun.Subprocess<"pipe", "pipe", "inherit">;
  /** What the leader is known by after a restart. Null on Windows. */
  readonly identity: ProcessIdentity | null;
  readonly exited: Promise<ProgramExit>;
  /** Lets the program start. Nothing may be written to it before. */
  start(): void;
}

const HOLDER = join(import.meta.dir, "group-holder.ts");

async function readExit(descriptor: number): Promise<ProgramExit> {
  try {
    // It ends when the leader has closed its side, or has ended.
    const text = await Bun.file(descriptor).text();
    return text === "" ? { code: null, signal: null, error: null } : JSON.parse(text);
  } finally {
    closeSync(descriptor);
  }
}

/**
 * Prepares a program in a process group whose leader stays when the program ends, also after a crash of this process. It
 * starts when the caller has recorded the identity of the leader, and throws when it has none. On Windows there is no such group, and the program starts at once.
 */
export function holdProgram(
  command: readonly string[],
  { cwd, env }: { readonly cwd: string; readonly env: Readonly<Record<string, string | undefined>> },
): HeldProgram {
  if (!OWN_GROUP) {
    const leader = Bun.spawn([...command], { cwd, env, stdin: "pipe", stdout: "pipe", stderr: "inherit" });
    const exited = leader.exited.then(() => ({ code: leader.exitCode, signal: leader.signalCode, error: null }));
    return { leader, identity: null, exited, start: () => {} };
  }
  const leader = Bun.spawn([process.execPath, HOLDER, cwd, ...command], {
    // Bun would load the bunfig.toml and the .env of a folder that is not trusted.
    cwd: "/",
    env,
    detached: true,
    stdio: ["pipe", "pipe", "inherit", "pipe"],
  });
  const [, , , descriptor] = leader.stdio;
  if (typeof descriptor !== "number") throw new Error("the leader has no pipe for its report");
  const identity = identifyProcess(leader.pid);
  if (!identity) {
    leader.kill("SIGKILL");
    closeSync(descriptor);
    throw new Error("the leader of the process group cannot be identified");
  }
  return {
    leader,
    identity,
    exited: readExit(descriptor),
    start: () => {
      leader.stdin.write("\n");
    },
  };
}
