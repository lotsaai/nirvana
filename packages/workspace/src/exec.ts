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

export const DEFAULT_TIMEOUT_MS = 10 * 60 * 1000;
export const DEFAULT_MAX_OUTPUT_BYTES = 1024 * 1024;
export const TRUNCATION_MARKER = "\n[output truncated]\n";

export interface RunOptions {
  /** Kill the command after this long. Default 10 minutes. */
  timeoutMs?: number;
  /** Keep at most this many bytes of each of stdout and stderr; the rest is dropped. Default 1 MiB. */
  maxOutputBytes?: number;
  /** runChecked only: throw if stdout was truncated. For callers that parse stdout to make safety decisions. */
  requireCompleteOutput?: boolean;
}

export interface CollectControl {
  /** Set by the runner just before it cancels `reader` itself; only then is a read failure expected. */
  cancelled: boolean;
  /** The reader collect() locked the stream with. Cancel through this: a locked stream's own cancel() rejects. */
  reader?: ReadableStreamDefaultReader<Uint8Array>;
}

/** After the deadline kill, how long to wait for the pipes to close before giving up on them. */
export const GRACE_MS = 500;

/**
 * Read a stream, keeping at most `max` bytes (the rest is drained and discarded so the child never blocks).
 * A read error is swallowed only if the runner cancelled the reader (`ctl.cancelled`); any other is rethrown.
 */
export async function collect(
  stream: ReadableStream<Uint8Array>,
  max: number,
  ctl: CollectControl = { cancelled: false },
): Promise<{ text: string; truncated: boolean }> {
  const chunks: Uint8Array[] = [];
  let kept = 0;
  let truncated = false;
  const reader = stream.getReader();
  ctl.reader = reader;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (kept < max) {
        const part = value.length > max - kept ? value.subarray(0, max - kept) : value;
        chunks.push(part);
        kept += part.length;
        if (part.length < value.length) truncated = true;
      } else if (value.length > 0) {
        truncated = true;
      }
    }
  } catch (e) {
    if (!ctl.cancelled) throw e; // a genuine read failure is not a clean capture
  }
  const text = new TextDecoder().decode(Buffer.concat(chunks)) + (truncated ? TRUNCATION_MARKER : "");
  return { text, truncated };
}

/**
 * Run a command with an argv array (never through a shell). The environment defaults to safeEnv(), never the
 * worker's full environment. The child leads its own process group so a timeout can kill its descendants too.
 *
 * On timeout the group is killed and, after GRACE_MS, the pipes are cancelled so run() returns even if a
 * descendant outside the group (e.g. started with setsid) still holds them open. `timedOut` is then true but
 * `code` is whatever the direct child exited with, which can be 0. Callers must check `timedOut` before `code`.
 */
export async function run(
  argv: string[],
  cwd: string,
  env: Record<string, string> = safeEnv(),
  opts: RunOptions = {},
): Promise<ExecResult> {
  const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const max = opts.maxOutputBytes ?? DEFAULT_MAX_OUTPUT_BYTES;
  const proc = Bun.spawn(argv, { cwd, stdout: "pipe", stderr: "pipe", stdin: "ignore", env, detached: true });

  let timedOut = false;
  const killGroup = () => {
    try {
      process.kill(-proc.pid, "SIGKILL"); // whole process group
    } catch {
      proc.kill("SIGKILL");
    }
  };
  const outCtl: CollectControl = { cancelled: false };
  const errCtl: CollectControl = { cancelled: false };
  const cancelPipes = () => {
    for (const ctl of [outCtl, errCtl]) {
      ctl.cancelled = true;
      void ctl.reader?.cancel().catch(() => {});
    }
  };
  let grace: ReturnType<typeof setTimeout> | undefined;
  const timer = setTimeout(() => {
    timedOut = true;
    killGroup();
    grace = setTimeout(cancelPipes, GRACE_MS);
  }, timeoutMs);

  try {
    const [out, err, code] = await Promise.all([collect(proc.stdout, max, outCtl), collect(proc.stderr, max, errCtl), proc.exited]);
    return {
      code,
      stdout: out.text,
      stderr: err.text,
      timedOut,
      truncated: out.truncated || err.truncated,
      stdoutTruncated: out.truncated,
      ...(timedOut ? { stderr: `${err.text}\n[timed out after ${timeoutMs}ms; killed]\n` } : {}),
    };
  } catch (e) {
    killGroup(); // a pipe failed: don't leave the command running unobserved
    cancelPipes();
    throw e;
  } finally {
    clearTimeout(timer);
    clearTimeout(grace);
  }
}

/**
 * Like run(), but throws with the command's stderr when it exits non-zero or times out. With
 * `requireCompleteOutput` it also throws when stdout was truncated, so callers that parse stdout for safety
 * decisions fail closed on partial output. Truncated stderr never throws: nobody parses it.
 */
export async function runChecked(
  argv: string[],
  cwd: string,
  env: Record<string, string> = safeEnv(),
  opts: RunOptions = {},
): Promise<string> {
  const r = await run(argv, cwd, env, opts);
  if (r.code !== 0 || r.timedOut) {
    throw new Error(`${argv.join(" ")} failed (exit ${r.code}${r.timedOut ? ", timed out" : ""}): ${r.stderr.trim() || r.stdout.trim()}`);
  }
  if (opts.requireCompleteOutput && r.stdoutTruncated) {
    throw new Error(
      `${argv.join(" ")}: output was truncated at ${opts.maxOutputBytes ?? DEFAULT_MAX_OUTPUT_BYTES} bytes; refusing to use partial output`,
    );
  }
  return r.stdout;
}
