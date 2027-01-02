import { existsSync, mkdirSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { commitId } from "@nirvana/wire";
import type { CommitId, WorkspaceMeta } from "@nirvana/wire";
import type { BaselineFacts, WorkspaceFacts } from "@nirvana/worker";
import { runChecked } from "./lib/commands.ts";
import { removeTree } from "./lib/files.ts";
import {
  changedFiles,
  exclusively,
  findCommit,
  git,
  isAncestor,
  messageOf,
  type Mirror,
  mirrorPath,
  NEVER,
  optionsFor,
  tryGit,
} from "./lib/git.ts";

/** By itself jj leaves out new files that are large. */
const JJ = ["jj", "--no-pager", "--color=never", "--config=snapshot.max-new-file-size=0"];

const jj = async (mirror: Mirror, cwd: string, args: readonly string[]): Promise<string> =>
  (await runChecked([...JJ, ...args], optionsFor(mirror, cwd))).toString().trimEnd();

export function workspaceHub(path: string): string {
  const besideWorkspace = `${path}.jj`;
  if (process.platform !== "win32" || existsSync(besideWorkspace)) return besideWorkspace;
  // Keep the operation store shallow on Windows. Existing collocated workspaces still reference their original hub.
  const executionDir = dirname(path);
  const dataDir = dirname(dirname(executionDir));
  return join(dataDir, "jj", basename(executionDir).replaceAll("-", ""));
}

/** Makes the workspace on its branch. */
export async function createWorkspace(mirror: Mirror, { driver, path, branch, baseSha }: WorkspaceMeta): Promise<void> {
  const repoPath = mirrorPath(mirror);
  await exclusively(mirror, async () => {
    if (driver === "worktree") {
      await git(mirror, ["worktree", "add", "--quiet", "-B", branch, path, baseSha]);
      return;
    }
    await git(mirror, ["update-ref", `refs/heads/${branch}`, baseSha]);
    const hub = workspaceHub(path);
    mkdirSync(dirname(hub), { recursive: true });
    await jj(mirror, repoPath, ["git", "init", "--git-repo", repoPath, hub]);
    await jj(mirror, hub, ["workspace", "add", "--colocate", "-r", `commit_id(${baseSha})`, path]);
    await git(mirror, ["switch", "--quiet", branch], path);
  });
}

/** Removes the workspace with all that is in it, and its branch in the mirror. Nothing may be running in it. */
export async function destroyWorkspace(from: Mirror, { driver, path, branch }: WorkspaceMeta): Promise<void> {
  const mirror = { ...from, signal: NEVER };
  removeTree(path);
  if (driver === "jj") removeTree(workspaceHub(path));
  await exclusively(mirror, async () => {
    // Git keeps one that it was making locked, which `prune` leaves alone. There is none to remove otherwise.
    await tryGit(mirror, ["worktree", "remove", "--force", "--force", path]);
    await git(mirror, ["worktree", "prune"]);
    await git(mirror, ["update-ref", "-d", `refs/heads/${branch}`]);
  });
}

/** A tree or commit with everything that is in the workspace now, except for ignored files. */
export async function snapshotWorkspace(mirror: Mirror, { driver, path }: WorkspaceMeta): Promise<string> {
  if (driver === "jj") return jj(mirror, path, ["log", "--no-graph", "-r", "@", "-T", "commit_id"]);
  await git(mirror, ["add", "--all"], path);
  const tree = await git(mirror, ["write-tree"], path);
  await git(mirror, ["reset", "--quiet"], path);
  return tree;
}

/** Sets the branch to a commit, and the files to those of a snapshot, or of that commit. */
export async function resetWorkspace(
  mirror: Mirror,
  { driver, path, branch }: WorkspaceMeta,
  commit: CommitId,
  snapshot: string | null,
): Promise<void> {
  if (driver === "jj") {
    await exclusively(mirror, async () => {
      // What was fetched into the mirror since is not known to jj yet.
      await jj(mirror, path, ["git", "import"]);
      await jj(mirror, path, ["new", commit]);
      if (snapshot !== null) await jj(mirror, path, ["restore", "--from", snapshot]);
      await jj(mirror, path, ["bookmark", "set", branch, "-r", commit, "--allow-backwards"]);
      await jj(mirror, path, ["git", "export"]);
    });
    return;
  }
  await git(mirror, ["checkout", "--quiet", "--force", "-B", branch, commit], path);
  await git(mirror, ["clean", "--quiet", "-ffd"], path);
  if (snapshot === null) return;
  await git(mirror, ["read-tree", "--reset", "-u", snapshot], path);
  await git(mirror, ["reset", "--quiet"], path);
}

type Leftovers = Pick<WorkspaceFacts, "uncommittedPaths" | "untrackedPaths" | "conflictedPaths"> & { readonly head: CommitId | null };

/** jj has no untracked files, and names the commits of a conflict. */
async function leftoversOfJj(mirror: Mirror, { path, baseSha }: WorkspaceMeta): Promise<Leftovers> {
  const log = (revisions: string, template: string) => jj(mirror, path, ["log", "--no-graph", "-r", revisions, "-T", template]);
  const conflicts = await log(`conflicts() & ${baseSha}..@`, 'commit_id ++ "\\n"');
  const isEmpty = (await log("@", 'if(empty, "yes", "no")')) === "yes";
  const parents = (await log("@", 'parents.map(|c| c.commit_id()).join(",")')).split(",");
  const [parent] = parents;
  return {
    uncommittedPaths: isEmpty ? [] : (await jj(mirror, path, ["diff", "--name-only", "-r", "@"])).split("\n").filter(Boolean),
    untrackedPaths: [],
    conflictedPaths: conflicts.split("\n").filter(Boolean),
    head: parents.length === 1 && parent ? commitId(parent) : null,
  };
}

async function leftoversOfGit(mirror: Mirror, { path }: WorkspaceMeta): Promise<Leftovers> {
  const status = await git(mirror, ["status", "--porcelain", "-z", "--no-renames", "--untracked-files=all"], path);
  const entries = status
    .split("\0")
    .filter(Boolean)
    .map((entry) => ({ code: entry.slice(0, 2), file: entry.slice(3) }));
  const isUntracked = (code: string) => code === "??";
  const isConflict = (code: string) => code.includes("U") || code === "AA" || code === "DD";
  // A merge can be complete in the files, and not be committed.
  const isMerging = (await tryGit(mirror, ["rev-parse", "--verify", "--quiet", "MERGE_HEAD"], path)).code === 0;
  return {
    uncommittedPaths: [
      ...entries.filter(({ code }) => !isUntracked(code) && !isConflict(code)).map(({ file }) => file),
      ...(isMerging ? ["MERGE_HEAD"] : []),
    ],
    untrackedPaths: entries.filter(({ code }) => isUntracked(code)).map(({ file }) => file),
    conflictedPaths: entries.filter(({ code }) => isConflict(code)).map(({ file }) => file),
    head: commitId(await git(mirror, ["rev-parse", "HEAD"], path)),
  };
}

/** How a snapshot or commit differs from the base. Rejects when there is no such object. */
export async function compareWithBase(mirror: Mirror, { baseSha }: WorkspaceMeta, compared: string): Promise<BaselineFacts> {
  const { code, stderr } = await tryGit(mirror, ["diff", "--quiet", baseSha, compared]);
  if (code !== 0 && code !== 1) throw new Error(`the changes cannot be compared: ${stderr}`);
  return { differsFromBase: code === 1, deletedFromBase: await changedFiles(mirror, "deleted", baseSha, compared) };
}

/** What is in the workspace. It is compared with the base as the snapshot has it, or as the head does without one. */
export async function workspaceFacts(mirror: Mirror, workspace: WorkspaceMeta, snapshot: string | null): Promise<WorkspaceFacts> {
  const { driver, path, branch, baseSha } = workspace;
  if (driver === "jj") await exclusively(mirror, () => jj(mirror, path, ["git", "export"]));
  const { head, ...leftovers } = await (driver === "jj" ? leftoversOfJj(mirror, workspace) : leftoversOfGit(mirror, workspace));
  return {
    ...leftovers,
    ...(await compareWithBase(mirror, workspace, snapshot ?? head ?? baseSha)),
    branchTip: await findCommit(mirror, `refs/heads/${branch}`),
    head: head && {
      commit: head,
      message: await messageOf(mirror, head),
      isDescendantOfBase: await isAncestor(mirror, baseSha, head),
    },
  };
}

/** Writes the commits from the base to the branch as a bundle. */
export async function bundleBranch(mirror: Mirror, { branch }: WorkspaceMeta, base: CommitId, head: CommitId, file: string): Promise<void> {
  const ref = `refs/heads/${branch}`;
  const tip = await findCommit(mirror, ref);
  if (tip !== head) throw new Error(`the branch ${branch} is at ${tip ?? "no commit"}, not at ${head}`);
  await git(mirror, ["bundle", "create", "--quiet", file, `${base}..${ref}`]);
}
