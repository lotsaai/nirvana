import type { ExecResult } from "./types.ts";

/** Variables a workspace command may inherit from the worker. Everything else, secrets included, is dropped. */
const INHERITED_ENV = ["PATH", "HOME", "USER", "LOGNAME", "SHELL", "LANG", "LC_ALL", "TERM", "TMPDIR", "TZ"];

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
}

/** Read a stream, keeping at most `max` bytes (the rest is drained and discarded so the child never blocks). */
async function collect(stream: ReadableStream<Uint8Array>, max: number): Promise<{ text: string; truncated: boolean }> {
  const chunks: Uint8Array[] = [];
  let kept = 0;
  let truncated = false;
  const reader = stream.getReader();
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
  } catch {
    // Stream cancelled after a timeout; keep what we have.
  }
  const text = new TextDecoder().decode(Buffer.concat(chunks)) + (truncated ? TRUNCATION_MARKER : "");
  return { text, truncated };
}

/**
 * Run a command with an argv array (never through a shell). The environment defaults to safeEnv(), never the
 * worker's full environment. The child leads its own process group so a timeout can kill its descendants too.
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
  let cancelPipes: () => void = () => {};
  const timer = setTimeout(() => {
    timedOut = true;
    killGroup();
    // A descendant outside the group could still hold the pipes open; don't wait for it forever.
    setTimeout(() => cancelPipes(), 500);
  }, timeoutMs);
  cancelPipes = () => {
    void proc.stdout.cancel().catch(() => {});
    void proc.stderr.cancel().catch(() => {});
  };

  try {
    const [out, err, code] = await Promise.all([collect(proc.stdout, max), collect(proc.stderr, max), proc.exited]);
    return {
      code,
      stdout: out.text,
      stderr: err.text,
      timedOut,
      truncated: out.truncated || err.truncated,
      ...(timedOut ? { stderr: `${err.text}\n[timed out after ${timeoutMs}ms; killed]\n` } : {}),
    };
  } finally {
    clearTimeout(timer);
  }
}

/** Like run(), but throws with the command's stderr when it exits non-zero or times out. */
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
  return r.stdout;
}
