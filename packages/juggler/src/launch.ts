import { join } from "node:path";

/** What the launcher is told. */
export interface Launch {
  readonly command: readonly string[];
  readonly cwd: string;
  readonly path: string | undefined;
  /** How long the program has to end after SIGTERM, in milliseconds. */
  readonly grace: number;
}

/** What a launched command has to be started with. */
export const LAUNCH_OPTIONS = {
  /** Bun would load the bunfig.toml and the .env of a folder that is not trusted. */
  cwd: join(import.meta.dir, ".."),
  /** In a process group of its own. On Windows a detached child would get a console instead. */
  detached: process.platform !== "win32",
  /** The guard learns from the end of the channel that this process has gone. */
  ipc: (): void => {},
};

/** Lets a launched command run its program. Nothing of it runs before. */
export function release(child: Bun.Subprocess): void {
  if (child.exitCode === null && child.signalCode === null) child.send("start");
}

/** Requests a stop from the guard. Wait on the child's exit before reusing anything the command was using. */
export function requestStop(child: Bun.Subprocess): void {
  if (child.exitCode !== null || child.signalCode !== null) return;
  if (process.platform === "win32") child.disconnect();
  else child.kill("SIGTERM");
}

/**
 * The command that runs a program so that nothing it has started outlives it, a stop, or this process. All of that has
 * ended when the command has. Use requestStop() so the guard can end its runner.
 */
export function launch({ grace = 2000, ...launched }: Omit<Launch, "grace"> & Partial<Pick<Launch, "grace">>): string[] {
  const told: Launch = { ...launched, grace };
  // As one word: on Unix `bun run` passes its arguments through a shell.
  const argument = Buffer.from(JSON.stringify(told)).toString("base64url");
  const guard = join(import.meta.dir, "guard.ts");
  if (process.platform === "win32") return [process.execPath, guard, argument];
  // Only a script of a package.json also gets the processes that have lost their parent.
  return [process.execPath, guard, process.execPath, "run", "--no-orphans", "--silent", "launch", argument];
}
