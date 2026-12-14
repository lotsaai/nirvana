import { run, safeEnv, type ExecResult } from "@nirvana/workspace";

/** Never prompt, and never let a repository URL pick a transport outside this list (e.g. `ext::` helpers). */
const env = () => safeEnv({ GIT_TERMINAL_PROMPT: "0", GIT_ALLOW_PROTOCOL: "file:https:ssh" });

export const git = (argv: string[], cwd: string): Promise<ExecResult> => run(["git", ...argv], cwd, env());

export async function gitChecked(argv: string[], cwd: string): Promise<string> {
  const r = await git(argv, cwd);
  if (r.code !== 0 || r.timedOut) {
    throw new Error(`git ${argv.join(" ")} failed (exit ${r.code}${r.timedOut ? ", timed out" : ""}): ${r.stderr.trim() || r.stdout.trim()}`);
  }
  return r.stdout;
}
