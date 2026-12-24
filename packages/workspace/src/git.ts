import { run, runChecked, safeEnv, type RunOptions } from "./exec.ts";
import type { CommitId } from "./types.ts";
import { commitId } from "./validators.ts";

/** Git lifecycle commands: allowlisted env only (no inherited GIT_DIR/GIT_WORK_TREE/GIT_INDEX_FILE etc.), never prompt. */
export const gitEnv = () => safeEnv({ GIT_TERMINAL_PROMPT: "0" });
export const git = (argv: string[], cwd: string) => run(["git", ...argv], cwd, gitEnv());
export const gitChecked = (argv: string[], cwd: string, opts?: RunOptions) => runChecked(["git", ...argv], cwd, gitEnv(), opts);
/** Safety listings must see every entry; a huge cap (runChecked still throws if even this truncates). */
export const LISTING: RunOptions = { maxOutputBytes: 256 * 1024 * 1024, requireCompleteOutput: true };

/** The commit a ref points at, or undefined when the ref is absent. Any other git failure throws. */
export async function refSha(repo: string, ref: string): Promise<CommitId | undefined> {
  const r = await git(["rev-parse", "--verify", "--quiet", "--end-of-options", `${ref}^{commit}`], repo);
  if (r.timedOut) throw new Error(`git rev-parse ${ref} timed out`);
  if (r.code === 0) return commitId(r.stdout.trim());
  if (r.code === 1) return undefined;
  throw new Error(`git rev-parse ${ref} failed (exit ${r.code}): ${r.stderr.trim()}`);
}
