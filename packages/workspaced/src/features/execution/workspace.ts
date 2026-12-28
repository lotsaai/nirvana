import { createHash } from "node:crypto";
import { mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { commitId } from "@nirvana/wire";
import type { CommitId, WorkspaceMeta } from "@nirvana/wire";
import { type CommandOutput, run, runChecked } from "../../lib/commands.ts";
import { folderOf, saveRecord } from "./persistence.ts";
import type { Execution, WorkspaceSource } from "./types.ts";

// Git and jj run with the configuration and identity of the worker's user (docs/design/v0.md, 5.13).

/** Without maintenance in the background, which would outlive the command. A connection that is dead ends. */
const GIT = ["git", "-c", "gc.auto=0", "-c", "maintenance.auto=false", "-c", "http.lowSpeedLimit=1", "-c", "http.lowSpeedTime=60"];
/** By itself jj leaves out new files that are large. */
const JJ = ["jj", "--no-pager", "--color=never", "--config=snapshot.max-new-file-size=0"];
/** The clean-up also runs when the lease is lost. */
const NEVER = new AbortController().signal;

/** The entry by which every process of an execution is found. */
export const processEntry = ({ grant }: Pick<Execution["record"], "grant">): string => `NIRVANA_EXECUTION_ID=${grant.execution_id}`;

const optionsFor = ({ record, lease }: Execution, cwd: string, signal = lease.lost) => ({
  cwd,
  env: { ...process.env, GIT_TERMINAL_PROMPT: "0", NIRVANA_EXECUTION_ID: record.grant.execution_id },
  signal,
});

/** For what publishes work, which ends at once when the worker is disconnected, or may not have the lease any more. */
export const whileConfirmed = ({ lease }: Execution): AbortSignal => AbortSignal.any([lease.lost, lease.disconnected, lease.expired]);

export const tryGit = (execution: Execution, cwd: string, args: readonly string[], signal?: AbortSignal): Promise<CommandOutput> =>
  run([...GIT, ...args], optionsFor(execution, cwd, signal));

export const git = async (execution: Execution, cwd: string, args: readonly string[], signal?: AbortSignal): Promise<string> =>
  (await runChecked([...GIT, ...args], optionsFor(execution, cwd, signal))).toString().trimEnd();

const jj = async (execution: Execution, cwd: string, args: readonly string[]): Promise<string> =>
  (await runChecked([...JJ, ...args], optionsFor(execution, cwd))).toString().trimEnd();

const mirrorQueues = new Map<string, Promise<null>>();

/** One command at a time changes what the executions share in a mirror. */
async function exclusively<T>(mirror: string, change: () => Promise<T>): Promise<T> {
  const previous = mirrorQueues.get(mirror);
  const { promise, resolve } = Promise.withResolvers<null>();
  mirrorQueues.set(mirror, promise);
  await previous;
  try {
    return await change();
  } finally {
    resolve(null);
  }
}

/** The bare repository in which this worker keeps the objects of an upstream one. */
export const mirrorOf = ({ settings, record }: Execution): string =>
  join(settings.dataDir, "mirrors", `${createHash("sha256").update(record.grant.job.repo).digest("hex").slice(0, 32)}.git`);

/** Fetches from upstream, or from a bundle. The branches of upstream are `refs/remotes/origin/*`. */
export async function fetchInto(execution: Execution, source: string, refspecs: readonly string[], signal?: AbortSignal): Promise<void> {
  const mirror = mirrorOf(execution);
  const args = ["fetch", "--quiet", "--no-tags", "--no-write-fetch-head", source, ...refspecs];
  await exclusively(mirror, () => git(execution, mirror, args, signal));
}

/** Makes the mirror when there is none, and brings it up to date. */
export async function updateMirror(execution: Execution, signal?: AbortSignal): Promise<void> {
  const mirror = mirrorOf(execution);
  await exclusively(mirror, async () => {
    mkdirSync(mirror, { recursive: true });
    await git(execution, mirror, ["init", "--quiet", "--bare", "."]);
    const refspecs = ["+refs/heads/*:refs/remotes/origin/*", "+refs/tags/*:refs/tags/*"];
    const { repo } = execution.record.grant.job;
    await git(execution, mirror, ["fetch", "--quiet", "--prune", "--no-write-fetch-head", repo, ...refspecs], signal);
  });
}

/** The commit of a full ref name or commit id in the mirror. */
export async function findCommit(execution: Execution, name: string): Promise<CommitId | null> {
  const args = ["rev-parse", "--verify", "--quiet", "--end-of-options", `${name}^{commit}`];
  const { code, stdout } = await tryGit(execution, mirrorOf(execution), args);
  return code === 0 ? commitId(stdout.toString().trim()) : null;
}

/** Whether the mirror has the commit, which may have to be fetched by its id. */
export async function obtainCommit(execution: Execution, commit: CommitId, signal?: AbortSignal): Promise<boolean> {
  if (await findCommit(execution, commit)) return true;
  await fetchInto(execution, execution.record.grant.job.repo, [commit], signal).catch(() => {});
  // A fetch that was stopped does not say that there is no such commit.
  signal?.throwIfAborted();
  return (await findCommit(execution, commit)) !== null;
}

export async function isAncestor(execution: Execution, ancestor: CommitId, commit: CommitId): Promise<boolean> {
  return (await tryGit(execution, mirrorOf(execution), ["merge-base", "--is-ancestor", ancestor, commit])).code === 0;
}

/** Makes the workspace on its branch. What an earlier attempt has left behind is removed. */
export async function createWorkspace(execution: Execution, { branch, baseSha, baseRef }: WorkspaceSource): Promise<WorkspaceMeta> {
  const { settings, record } = execution;
  const { driver } = settings;
  const repoPath = mirrorOf(execution);
  const path = join(folderOf(settings.dataDir, record.grant.execution_id), "workspace");
  const workspace: WorkspaceMeta = { driver, path, branch, repoPath, baseSha, baseRef };
  // Until it is complete, it can only be removed.
  Object.assign(record, { workspace, isWorkspaceReady: false });
  saveRecord(execution);
  await destroyWorkspace(execution, workspace);
  await exclusively(repoPath, async () => {
    if (driver === "worktree") {
      await git(execution, repoPath, ["worktree", "add", "--quiet", "-B", branch, path, baseSha]);
      return;
    }
    await git(execution, repoPath, ["update-ref", `refs/heads/${branch}`, baseSha]);
    await jj(execution, repoPath, ["git", "init", "--git-repo", repoPath, path]);
    await jj(execution, path, ["new", baseSha]);
  });
  record.isWorkspaceReady = true;
  saveRecord(execution);
  return workspace;
}

/** Removes the workspace with all that is in it, and its branch in the mirror. No process may be left in it. */
export async function destroyWorkspace(execution: Execution, { path, branch, repoPath }: WorkspaceMeta): Promise<void> {
  rmSync(path, { recursive: true, force: true });
  await exclusively(repoPath, async () => {
    const options = optionsFor(execution, repoPath, NEVER);
    // Git keeps one that it was making locked, which `prune` leaves alone. There is none to remove otherwise.
    await run([...GIT, "worktree", "remove", "--force", "--force", path], options);
    await runChecked([...GIT, "worktree", "prune"], options);
    await runChecked([...GIT, "update-ref", "-d", `refs/heads/${branch}`], options);
  });
}

/** A tree or commit with everything that is in the workspace now, except for ignored files. */
export async function snapshotWorkspace(execution: Execution, { driver, path }: WorkspaceMeta): Promise<string> {
  if (driver === "jj") return jj(execution, path, ["log", "--no-graph", "-r", "@", "-T", "commit_id"]);
  await git(execution, path, ["add", "--all"]);
  const tree = await git(execution, path, ["write-tree"]);
  await git(execution, path, ["reset", "--quiet"]);
  return tree;
}

/** Sets the branch to a commit, and the files to those of a snapshot, or of that commit. */
export async function resetWorkspace(
  execution: Execution,
  { driver, path, branch }: WorkspaceMeta,
  commit: CommitId,
  snapshot: string | null,
): Promise<void> {
  if (driver === "jj") {
    // What was fetched into the mirror since is not known to jj yet.
    await jj(execution, path, ["git", "import"]);
    await jj(execution, path, ["new", commit]);
    if (snapshot !== null) await jj(execution, path, ["restore", "--from", snapshot]);
    await jj(execution, path, ["bookmark", "set", branch, "-r", commit, "--allow-backwards"]);
    await jj(execution, path, ["git", "export"]);
    return;
  }
  await git(execution, path, ["checkout", "--quiet", "--force", "-B", branch, commit]);
  await git(execution, path, ["clean", "--quiet", "-ffd"]);
  if (snapshot === null) return;
  await git(execution, path, ["read-tree", "--reset", "-u", snapshot]);
  await git(execution, path, ["reset", "--quiet"]);
}

/** Exports the branch to the mirror, and returns its tip. Rejects when the workspace holds anything that is not in it. */
export async function finalizeWorkspace(execution: Execution, workspace: WorkspaceMeta): Promise<CommitId> {
  const { driver, path, branch, baseSha } = workspace;
  if (driver === "jj") await jj(execution, path, ["git", "export"]);
  const tip = await findCommit(execution, `refs/heads/${branch}`);
  if (tip === null) throw new Error(`the branch ${branch} is gone`);

  if (driver === "jj") {
    const conflicts = await jj(execution, path, ["log", "--no-graph", "-r", `conflicts() & ${baseSha}..@`, "-T", 'commit_id ++ "\\n"']);
    if (conflicts !== "") throw new Error("the workspace has unresolved conflicts");
    const state = await jj(execution, path, ["log", "--no-graph", "-r", "@", "-T", 'if(empty, parents.map(|c| c.commit_id()).join(","))']);
    if (state !== tip) throw new Error(`the workspace has changes that are not on ${branch}`);
    return tip;
  }
  const status = await git(execution, path, ["status", "--porcelain", "--untracked-files=all"]);
  if (status !== "") throw new Error(`the workspace has uncommitted changes or conflicts: ${status.slice(0, 500)}`);
  const isMerging = (await tryGit(execution, path, ["rev-parse", "--verify", "--quiet", "MERGE_HEAD"])).code === 0;
  if (isMerging) throw new Error("the workspace has a merge that is not committed");
  if ((await git(execution, path, ["rev-parse", "HEAD"])) !== tip) throw new Error(`the workspace is not on ${branch}`);
  return tip;
}
