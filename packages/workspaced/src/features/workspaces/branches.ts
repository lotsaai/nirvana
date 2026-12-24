import { commitId, type CommitId, type ExecutionId, type Workspace } from "@nirvana/workspace";
import { git, gitChecked, LISTING } from "./git.ts";
import { fetchMirror } from "./mirror.ts";

// The PR branch, seen through the mirror. Only the daemon fetches and pushes.

const full = (branch: string) => `refs/heads/${branch}`;

async function resolve(repo: string, name: string): Promise<CommitId | null> {
  const r = await git(["rev-parse", "--verify", "--quiet", "--end-of-options", `${name}^{commit}`], repo);
  return r.code === 0 ? commitId(r.stdout.trim()) : null;
}

/** The last commit of a branch, or null when the forge has no such branch. */
export const branchTip = (mirror: string, branch: string): Promise<CommitId | null> => resolve(mirror, full(branch));

/** Whether `commit` is known and in the history of `of`. */
export async function isIn(mirror: string, commit: CommitId, of: string): Promise<boolean> {
  if ((await resolve(mirror, commit)) === null) return false;
  const r = await git(["merge-base", "--is-ancestor", commit, of], mirror);
  if (r.code > 1 || r.timedOut) throw new Error(`cannot compare ${commit} with ${of}: ${r.stderr.trim()}`);
  return r.code === 0;
}

/** The trailer of a final commit that names the job execution whose checkpoint holds the work. */
export const EXECUTION_TRAILER = "Nirvana-Execution";
const TRAILERS = `%(trailers:key=${EXECUTION_TRAILER},valueonly,separator=%x20)`;

/** The newest commit in the history of `tip` that publishes the work of this job execution, or null. */
export async function findPublished(repo: string, tip: CommitId, executionId: ExecutionId): Promise<CommitId | null> {
  // The search also finds a message that only mentions the trailer, so the trailers themselves are compared.
  const search = ["--topo-order", "--fixed-strings", `--grep=${EXECUTION_TRAILER}: ${executionId}`];
  const listed = await gitChecked(["log", "--no-show-signature", ...search, `--format=%H ${TRAILERS}`, tip], repo, LISTING);
  for (const line of listed.split("\n")) {
    const [commit = "", ...named] = line.trim().split(" ");
    if (named.includes(executionId)) return commitId(commit);
  }
  return null;
}

/** The commit that the workspace has checked out. */
export const headCommit = async (ws: Workspace): Promise<CommitId> => commitId((await gitChecked(["rev-parse", "HEAD"], ws.path)).trim());

/** Whether the workspace has files that are not committed. */
export async function hasUncommitted(ws: Workspace): Promise<boolean> {
  return (await gitChecked(["status", "--porcelain", "--untracked-files=all", "--", ".", ":(exclude).jj"], ws.path)).trim() !== "";
}

/** The branch that the forge's HEAD points at. */
export async function defaultBranch(mirror: string): Promise<string> {
  const listed = await gitChecked(["ls-remote", "--symref", "origin", "HEAD"], mirror);
  const name = /^ref: refs\/heads\/(\S+)\s/u.exec(listed)?.[1];
  if (!name) throw new Error("the repository has no default branch");
  return name;
}

/** `moved`: the branch has commits that `commit` does not have. A branch is only ever moved forward. */
export async function pushCommit(mirror: string, commit: CommitId, branch: string): Promise<"pushed" | "moved"> {
  const pushed = await git(["push", "--quiet", "origin", `${commit}:${full(branch)}`], mirror);
  await fetchMirror(mirror);
  const tip = await branchTip(mirror, branch);
  if (tip && (await isIn(mirror, commit, tip))) return "pushed";
  if (tip && !(await isIn(mirror, tip, commit))) return "moved";
  throw new Error(`the forge did not accept ${commit} for ${branch}: ${pushed.stderr.trim()}`);
}
