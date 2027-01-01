import { LAUNCH_OPTIONS, launch, release, requestStop } from "@nirvana/juggler";

export interface CommandOptions {
  readonly cwd: string;
  readonly env: Readonly<Record<string, string | undefined>>;
  /** Stops the command, with all that it has started. */
  readonly signal: AbortSignal;
}

export interface CommandOutput {
  readonly code: number;
  readonly stdout: Buffer;
  readonly stderr: string;
}

/**
 * Runs a command, never through a shell, and returns its whole output, whatever its exit code. When the signal has stopped
 * it, that code means nothing, and this rejects with the reason of the signal.
 */
export async function run(command: readonly string[], { cwd, env, signal }: CommandOptions): Promise<CommandOutput> {
  signal.throwIfAborted();
  // The other side of a push to a local repository is a child of git, and would complete the push without it.
  const launched = launch({ command, cwd, path: env.PATH });
  const child = Bun.spawn(launched, { ...LAUNCH_OPTIONS, env, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
  release(child);
  const stop = () => requestStop(child);
  signal.addEventListener("abort", stop);
  try {
    const [stdout, stderr, code] = await Promise.all([child.stdout.bytes(), child.stderr.text(), child.exited]);
    if (code !== 0) signal.throwIfAborted();
    return { code, stdout: Buffer.from(stdout), stderr: stderr.trim() };
  } finally {
    signal.removeEventListener("abort", stop);
  }
}

/** Like run, for the output of a command that has to succeed. */
export async function runChecked(command: readonly string[], options: CommandOptions): Promise<Buffer> {
  const { code, stdout, stderr } = await run(command, options);
  if (code !== 0) throw new Error(`${command.join(" ")} failed (exit ${code}): ${stderr || stdout.toString().trim()}`);
  return stdout;
}
