import { existsSync } from "node:fs";
import { join } from "node:path";
import { gitChecked } from "./git.ts";

/**
 * Per-worktree state of a git operation that is still running (rebase, merge, cherry-pick, revert, am). It lives
 * in the worktree's own gitdir and is deleted with the worktree; a rebase --autostash keeps the user's stash there.
 */
const OPERATION_STATE: Array<[string, string]> = [
  ["rebase-merge", "rebase"],
  ["rebase-apply", "rebase or am"],
  ["MERGE_HEAD", "merge"],
  ["CHERRY_PICK_HEAD", "cherry-pick"],
  ["REVERT_HEAD", "revert"],
  ["sequencer", "cherry-pick or revert sequence"],
];

export async function gitOperationInProgress(wsPath: string): Promise<string | undefined> {
  const gitDir = (await gitChecked(["rev-parse", "--absolute-git-dir"], wsPath)).trim();
  return OPERATION_STATE.find(([name]) => existsSync(join(gitDir, name)))?.[1];
}
