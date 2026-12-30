import { type CommitId, type PullRequest, pullRequestIdentity, type PullRequestUrl } from "@nirvana/wire";
import type { Execution } from "../execution";
import { whileConfirmed } from "../leases";
import { mismatchOf, problemOf } from "./rules.ts";
import type { Forge, IntendedPullRequest } from "./types.ts";

function requireSame(pr: PullRequest, url: PullRequestUrl): void {
  if (pullRequestIdentity(pr.url) !== pullRequestIdentity(url)) {
    throw new Error(`the forge returned the pull request ${pr.url} instead of ${url}`);
  }
}

/** Every call waits until the worker is connected and has the lease, and is given up when that ends. */
async function call<T>({ effects, lease }: Execution, operation: (forge: Forge, signal: AbortSignal) => Promise<T>): Promise<T> {
  await lease.confirmed();
  return operation(effects.forge, whileConfirmed(lease));
}

/** The pull request that the job names, which has to accept work. */
export async function readTarget(execution: Execution, url: PullRequestUrl): Promise<PullRequest> {
  const { repo } = execution.record.grant.job;
  const pr = await call(execution, (forge, signal) => forge.read({ repo, url }, signal));
  requireSame(pr, url);
  if (!pr.open) throw new Error(`the pull request ${url} is closed`);
  if (pr.is_from_fork) throw new Error(`the pull request ${url} is from a fork, to which nothing can be pushed`);
  return pr;
}

async function requireCommit({ effects, lease }: Execution, pr: PullRequest, commit: CommitId | null): Promise<void> {
  if (commit === null || pr.commit === commit) return;
  // Someone may have pushed on top of the commit since.
  const { repo } = lease.grant.job;
  await effects.repository.fetch(repo, pr.branch, whileConfirmed(lease));
  if (!(await effects.repository.isAncestor(repo, commit, pr.commit))) {
    throw new Error(`the pull request ${pr.url} does not contain ${commit}`);
  }
}

/** Creates the pull request, or updates the one that there is. The forge returns it as it is then, and that is checked. */
export async function publishPullRequest(
  execution: Execution,
  intended: IntendedPullRequest & { readonly title: string; readonly commit: CommitId | null },
): Promise<PullRequestUrl> {
  const { job, publishing } = execution.record.grant;
  const { repo } = job;
  const { branch, base, title, body, draft, commit } = intended;
  const accept = async (pr: PullRequest, url = pr.url): Promise<PullRequestUrl> => {
    const problem = problemOf(pr, intended);
    if (problem !== null) throw new Error(`the pull request ${pr.url} is not as intended: ${problem}`);
    await requireCommit(execution, pr, commit);
    return url;
  };
  const update = async (url: PullRequestUrl): Promise<PullRequestUrl> => {
    const pr = await call(execution, (forge, signal) => forge.update({ url, body, draft }, signal));
    requireSame(pr, url);
    return accept(pr, url);
  };

  if (job.target_pr !== null) return update(job.target_pr);
  if (base === null) throw new Error("a new pull request needs a base");
  const reuse = async (): Promise<PullRequestUrl | null> => {
    const pr = await call(execution, (forge, signal) => forge.find({ repo, branch, base }, signal));
    if (!pr) return null;
    // Another pull request than this one is not touched, although the forge has found it for the branch.
    const mismatch = mismatchOf(pr, intended);
    if (mismatch !== null) throw new Error(`the pull request ${pr.url} is not the intended one: ${mismatch}`);
    return problemOf(pr, intended) === null ? accept(pr) : update(pr.url);
  };
  // The worker that was lost may have got as far as this.
  const existing = publishing ? await reuse() : null;
  if (existing !== null) return existing;
  const created = await call(execution, (forge, signal) => forge.create({ repo, branch, base, title, body, draft }, signal));
  if (created.kind === "created") return accept(created.pr);
  if (created.reason !== "already_open") throw new Error(`the forge refused the pull request: ${created.reason}`);
  const url = await reuse();
  if (url === null) throw new Error(`the forge has a pull request for ${branch}, and does not find it`);
  return url;
}
