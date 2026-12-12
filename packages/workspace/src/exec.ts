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

/** Run a command with an argv array (never through a shell). */
export async function run(argv: string[], cwd: string, env?: Record<string, string | undefined>): Promise<ExecResult> {
  const proc = Bun.spawn(argv, {
    cwd,
    stdout: "pipe",
    stderr: "pipe",
    stdin: "ignore",
    ...(env ? { env } : {}),
  });
  const [stdout, stderr, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  return { code, stdout, stderr };
}

/** Like run(), but throws with the command's stderr when it exits non-zero. */
export async function runChecked(argv: string[], cwd: string): Promise<string> {
  const r = await run(argv, cwd);
  if (r.code !== 0) {
    throw new Error(`${argv.join(" ")} failed (exit ${r.code}): ${r.stderr.trim() || r.stdout.trim()}`);
  }
  return r.stdout;
}
