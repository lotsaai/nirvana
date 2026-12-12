import type { ExecResult } from "./types.ts";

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
