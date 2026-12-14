import { existsSync, realpathSync } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";
import { run, runChecked, safeEnv, type RunOptions } from "./exec.ts";

// Task ids become directory names and branch names, so keep them boring.
const TASK_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

export function assertTaskId(taskId: string): void {
  if (!TASK_ID.test(taskId) || taskId.includes("..") || taskId.endsWith(".lock")) {
    throw new Error(`invalid task id: ${JSON.stringify(taskId)}`);
  }
}

/** Git lifecycle commands: allowlisted env only (no inherited GIT_DIR/GIT_WORK_TREE/GIT_INDEX_FILE etc.), never prompt. */
export const gitEnv = () => safeEnv({ GIT_TERMINAL_PROMPT: "0" });
export const git = (argv: string[], cwd: string) => run(["git", ...argv], cwd, gitEnv());
export const gitChecked = (argv: string[], cwd: string, opts?: RunOptions) => runChecked(["git", ...argv], cwd, gitEnv(), opts);
/** Safety listings must see every entry; a huge cap (runChecked still throws if even this truncates). */
export const LISTING: RunOptions = { maxOutputBytes: 256 * 1024 * 1024, requireCompleteOutput: true };

/** The commit a ref points at, or undefined when the ref is absent. Any other git failure throws. */
export async function refSha(repo: string, ref: string): Promise<string | undefined> {
  const r = await git(["rev-parse", "--verify", "--quiet", "--end-of-options", `${ref}^{commit}`], repo);
  if (r.timedOut) throw new Error(`git rev-parse ${ref} timed out`);
  if (r.code === 0) return r.stdout.trim();
  if (r.code === 1) return undefined;
  throw new Error(`git rev-parse ${ref} failed (exit ${r.code}): ${r.stderr.trim()}`);
}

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

/**
 * Throws unless the worktree has nothing git can see that is not committed: no operation in progress, no
 * assume-unchanged/skip-worktree flags (status cannot see edits to those), and a clean status including ignored
 * and untracked files. `ignoreDirs` are top-level directories the driver itself owns (jj's `.jj`).
 */
export async function assertWorktreeClean(taskId: string, wsPath: string, ignoreDirs: string[] = []): Promise<void> {
  const op = await gitOperationInProgress(wsPath);
  if (op) {
    throw new Error(
      `workspace ${taskId} has a ${op} in progress; its state (and any autostash) would be lost with the worktree. ` +
        `Finish or abort it, or pass discardChanges: true`,
    );
  }
  // Status and `worktree remove` both trust the index flags, so edits to files marked assume-unchanged
  // or skip-worktree are invisible to them. Refuse such worktrees rather than lose those edits.
  // -v tags: lowercase = assume-unchanged, S/s = skip-worktree.
  const listed = await gitChecked(["ls-files", "-v", "-z"], wsPath, LISTING);
  const hidden = listed
    .split("\0")
    .filter((e) => e !== "" && (/^[a-z]/.test(e) || e.startsWith("S")))
    .map((e) => e.slice(2));
  if (hidden.length > 0) {
    throw new Error(
      `workspace ${taskId} has tracked files marked assume-unchanged or skip-worktree whose edits git cannot see; ` +
        `clear the flags or pass discardChanges: true\n${hidden.join("\n")}`,
    );
  }
  // --ignored: ignored files are still the agent's files; a "clean" status must not hide them.
  const status = await gitChecked(["status", "--porcelain", "-z", "--ignored", "--untracked-files=all"], wsPath, LISTING);
  const entries = status
    .split("\0")
    .filter((e) => e !== "")
    .filter((e) => !ignoreDirs.some((d) => e.slice(3) === `${d}/` || e.slice(3).startsWith(`${d}/`)));
  if (entries.length > 0) {
    throw new Error(
      `workspace ${taskId} has uncommitted, untracked or ignored files; commit them or pass discardChanges: true\n${entries.join("\n")}`,
    );
  }
}

/**
 * Commits in the worktree's HEAD reflog (and their ancestors) that no branch, tag or remote ref reaches. The
 * reflog dies with the worktree, so these would become unreachable. A detached commit the agent made and then
 * moved away from is the typical case.
 */
export async function headReflogOrphans(wsPath: string): Promise<string[]> {
  const reflog = await gitChecked(["reflog", "show", "--format=%H", "HEAD"], wsPath, LISTING);
  const shas = [
    ...new Set(
      reflog
        .split("\n")
        .map((l) => l.trim())
        .filter(Boolean),
    ),
  ];
  const orphans = new Set<string>();
  // Chunked only to keep argv small; the unreachable set of a union is the union of the unreachable sets.
  for (let i = 0; i < shas.length; i += 200) {
    const out = await gitChecked(["rev-list", ...shas.slice(i, i + 200), "--not", "--branches", "--tags", "--remotes"], wsPath, LISTING);
    for (const l of out.split("\n")) if (l.trim()) orphans.add(l.trim());
  }
  return [...orphans];
}

export function orphanError(taskId: string, orphans: string[]): Error {
  return new Error(
    `workspace ${taskId}: ${orphans.length} commit(s) in the HEAD reflog are not reachable from any branch, tag or remote ` +
      `and would be lost with the worktree; put them on a branch or pass discardChanges: true\n` +
      orphans
        .slice(0, 20)
        .map((s) => s.slice(0, 12))
        .join("\n"),
  );
}

/**
 * Deleting `branch` must not drop work: its tip has to be reachable from some other branch, tag or remote ref.
 * Throws otherwise. An absent branch is fine.
 */
export async function assertBranchSafeToDelete(repo: string, branch: string): Promise<void> {
  const tip = await refSha(repo, `refs/heads/${branch}`);
  if (tip === undefined) return;
  const refs = await gitChecked(
    ["for-each-ref", "--contains", tip, "--format=%(refname)", "refs/heads", "refs/tags", "refs/remotes"],
    repo,
    LISTING,
  );
  const others = refs.split("\n").filter((r) => r.trim() && r.trim() !== `refs/heads/${branch}`);
  if (others.length === 0) {
    throw new Error(
      `refusing to delete ${branch}: its tip ${tip.slice(0, 12)} is not reachable from any other branch, tag or remote, ` +
        `so deleting it would drop committed work. Merge or tag it, or pass discardChanges: true`,
    );
  }
}

/** The repository's canonical git common dir, so symlinked spellings of one mirror share a lock. */
async function canonicalRepoKey(repo: string): Promise<string> {
  const dir = resolve(repo);
  const r = await git(["rev-parse", "--git-common-dir"], dir);
  const common = r.code === 0 ? r.stdout.trim() : "";
  const abs = common === "" ? dir : isAbsolute(common) ? common : resolve(dir, common);
  try {
    return realpathSync(abs);
  } catch {
    return abs; // not a repository: the git commands that follow fail with the real error
  }
}

const repoLocks = new Map<string, Promise<void>>();

/**
 * Run `fn` with no other withRepoLock call for the same repository in this process running. The keeper check and
 * the branch deletion of `destroy({deleteBranch})` must be one step: two branches can be each other's only keeper.
 * In-process only (the daemon is the single writer per machine); callers serialize across processes themselves.
 */
export async function withRepoLock<T>(repo: string, fn: () => Promise<T>): Promise<T> {
  const key = await canonicalRepoKey(repo);
  const prev = repoLocks.get(key) ?? Promise.resolve();
  let release!: () => void;
  const mine = new Promise<void>((r) => (release = r));
  const tail = prev.then(() => mine);
  repoLocks.set(key, tail);
  await prev;
  try {
    return await fn();
  } finally {
    release();
    if (repoLocks.get(key) === tail) repoLocks.delete(key);
  }
}
