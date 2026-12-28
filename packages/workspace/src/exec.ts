import { AsyncLocalStorage } from "node:async_hooks";
import type { ExecResult } from "./types.ts";

/** What a command may inherit from the worker. Everything else, secrets included, is dropped. */
const INHERITED_ENV = [
  "PATH",
  "HOME",
  "USER",
  "LOGNAME",
  "SHELL",
  "LANG",
  "LC_ALL",
  "TERM",
  "TMPDIR",
  "TZ",
  // Where the user's configuration of git, jj and the forge's command is, and how they sign in.
  "XDG_CONFIG_HOME",
  "GIT_CONFIG_GLOBAL",
  "JJ_CONFIG",
  "GH_CONFIG_DIR",
  "SSH_AUTH_SOCK",
  "XDG_RUNTIME_DIR",
  "DBUS_SESSION_BUS_ADDRESS",
];

/** Build a workspace command's environment: an allowlist of the worker's variables plus explicit extras. */
export function safeEnv(extra: Record<string, string> = {}): Record<string, string> {
  const env: Record<string, string> = {};
  for (const key of INHERITED_ENV) {
    const value = process.env[key];
    if (value !== undefined) env[key] = value;
  }
  return { ...env, ...extra };
}

const interrupts = new AsyncLocalStorage<AbortSignal>();

/** When the signal is aborted, every command that `fn` runs is stopped, and `fn` gets the signal's reason as an error. */
export const interruptible = <T>(signal: AbortSignal, fn: () => Promise<T>): Promise<T> => interrupts.run(signal, fn);

/** Waits for `promise`, but not longer than until the surrounding `interruptible` is interrupted. */
export async function untilInterrupted<T>(promise: Promise<T>): Promise<T> {
  const signal = interrupts.getStore();
  if (!signal) return promise;
  signal.throwIfAborted();
  const { promise: interrupted, reject } = Promise.withResolvers<never>();
  const onAbort = () => reject(signal.reason as Error);
  signal.addEventListener("abort", onAbort);
  try {
    return await Promise.race([promise, interrupted]);
  } finally {
    signal.removeEventListener("abort", onAbort);
  }
}

/** How long a command that is stopped has to remove its lock files. */
const STOP_GRACE_MS = 5000;

async function stopGroup(proc: Bun.Subprocess): Promise<void> {
  const signalGroup = (name: "SIGTERM" | "SIGKILL") => {
    try {
      process.kill(-proc.pid, name);
    } catch {
      // nothing is left of the group
    }
  };
  signalGroup("SIGTERM");
  await Promise.race([proc.exited, Bun.sleep(STOP_GRACE_MS)]);
  signalGroup("SIGKILL");
  await proc.exited;
}

/**
 * Run a command with an argv array (never through a shell) to its end, and return its whole output. The environment
 * defaults to safeEnv(), never the worker's full environment. There is no time limit: how long a fetch or a checkout
 * takes depends on the repository. Only `interruptible` ends a command early.
 */
export async function run(argv: string[], cwd: string, env: Record<string, string> = safeEnv()): Promise<ExecResult> {
  const signal = interrupts.getStore();
  signal?.throwIfAborted();
  // In a group of its own what the command starts, such as ssh, is stopped with it. The commands of an agent are not
  // interruptible and stay in the agent's group.
  const proc = Bun.spawn(argv, { cwd, env, stdin: "ignore", stdout: "pipe", stderr: "pipe", detached: signal !== undefined });
  try {
    const output = Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
    const [stdout, stderr, code] = await untilInterrupted(output);
    return { code, stdout, stderr };
  } catch (e) {
    await stopGroup(proc);
    throw e;
  }
}

/** Like run(), but returns stdout, and throws with the command's stderr when it exits non-zero. */
export async function runChecked(argv: string[], cwd: string, env: Record<string, string> = safeEnv()): Promise<string> {
  const r = await run(argv, cwd, env);
  if (r.code !== 0) throw new Error(`${argv.join(" ")} failed (exit ${r.code}): ${r.stderr.trim() || r.stdout.trim()}`);
  return r.stdout;
}
