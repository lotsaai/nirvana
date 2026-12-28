/** Git of an operator, without the developer's identity, configuration, hooks or credentials. */
const GIT_ENV = {
  HOME: "/nonexistent",
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_TERMINAL_PROMPT: "0",
  GIT_AUTHOR_NAME: "Verification",
  GIT_AUTHOR_EMAIL: "verification@example.test",
  GIT_COMMITTER_NAME: "Verification",
  GIT_COMMITTER_EMAIL: "verification@example.test",
  LC_ALL: "C",
};

/** Without background maintenance, which would outlive the command. */
export const GIT = ["git", "-c", "gc.auto=0", "-c", "maintenance.auto=false"] as const;

type Env = Readonly<Record<string, string | undefined>>;

export interface CommandOutput {
  readonly code: number;
  readonly stdout: Uint8Array;
  readonly stderr: string;
}

/** Runs a command with exactly this environment and returns its output, whatever its exit code. */
export async function run(command: readonly string[], cwd: string, env: Env, input?: Uint8Array): Promise<CommandOutput> {
  const proc = Bun.spawn([...command], { cwd, env, stdin: input ?? "ignore", stdout: "pipe", stderr: "pipe" });
  const [stdout, stderr, code] = await Promise.all([new Response(proc.stdout).bytes(), new Response(proc.stderr).text(), proc.exited]);
  return { code, stdout, stderr };
}

/** Like run, for the bytes of its output. Throws when the command fails. */
export async function runChecked(command: readonly string[], cwd: string, env: Env, input?: Uint8Array): Promise<Uint8Array> {
  const { code, stdout, stderr } = await run(command, cwd, env, input);
  if (code !== 0) {
    throw new Error(`${command.join(" ")} failed (exit ${code}): ${stderr.trim() || new TextDecoder().decode(stdout).trim()}`);
  }
  return stdout;
}

const operatorEnv = (): Env => ({ PATH: process.env.PATH, ...GIT_ENV });

/** Runs git as the operator and returns its output, whatever its exit code. */
export const runGit = (cwd: string, args: readonly string[], input?: Uint8Array): Promise<CommandOutput> =>
  run([...GIT, ...args], cwd, operatorEnv(), input);

/** Runs git as the operator and returns its bytes. Throws when it fails. */
export const gitBytes = (cwd: string, args: readonly string[], input?: Uint8Array): Promise<Uint8Array> =>
  runChecked([...GIT, ...args], cwd, operatorEnv(), input);

/** Like gitBytes, for text. The end of the last line is dropped. */
export async function git(cwd: string, args: readonly string[], input?: Uint8Array): Promise<string> {
  return new TextDecoder().decode(await gitBytes(cwd, args, input)).replace(/\n$/u, "");
}
