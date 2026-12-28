import { createWireClient, RefusalError } from "@nirvana/wire";
import type { CommitId, ForgeMethod, PullRequest, PullRequestUrl, WireClient } from "@nirvana/wire";
import { type Execution, fetchInto, isAncestor, whileConfirmed } from "../execution";
import { mismatchOf, problemOf } from "./rules.ts";
import type { IntendedPullRequest } from "./types.ts";

/** The forge can have answered about another pull request, whose address would then be reported. */
function requireSame(pr: PullRequest, url: PullRequestUrl): void {
  if (pr.url !== url) throw new Error(`the forge returned the pull request ${pr.url} instead of ${url}`);
}

/**
 * The forge, as docs/design/wire-v0.md, 8.2 has it. Every call waits until the worker is connected and has the lease, and
 * is given up when that ends.
 */
const forgeOf = (execution: Execution): WireClient<ForgeMethod> =>
  createWireClient<ForgeMethod>(async (body) => {
    const { settings, lease } = execution;
    await lease.confirmed();
    const headers = { "Content-Type": "application/json" };
    const signal = AbortSignal.any([AbortSignal.timeout(settings.retry.timeout), whileConfirmed(execution)]);
    return (await fetch(settings.forgeUrl, { method: "POST", headers, body, signal })).text();
  });

/** The pull request that the job names, which has to accept work. */
export async function readTarget(execution: Execution, url: PullRequestUrl): Promise<PullRequest> {
  const { pr } = await forgeOf(execution).call("forge_read_pr", { url });
  requireSame(pr, url);
  if (!pr.open) throw new Error(`the pull request ${url} is closed`);
  if (pr.is_from_fork) throw new Error(`the pull request ${url} is from a fork, to which nothing can be pushed`);
  return pr;
}

async function requireCommit(execution: Execution, pr: PullRequest, commit: CommitId | null): Promise<void> {
  if (commit === null || pr.commit === commit) return;
  // Someone may have pushed on top of the commit since.
  const { repo } = execution.record.grant.job;
  await fetchInto(execution, repo, [`+refs/heads/${pr.branch}:refs/remotes/origin/${pr.branch}`], whileConfirmed(execution));
  if (!(await isAncestor(execution, commit, pr.commit))) throw new Error(`the pull request ${pr.url} does not contain ${commit}`);
}

/** Creates the pull request, or updates the one that there is. The forge returns it as it is then, and that is checked. */
export async function publishPullRequest(
  execution: Execution,
  intended: IntendedPullRequest & { readonly title: string; readonly commit: CommitId | null },
): Promise<PullRequestUrl> {
  const { job, publishing } = execution.record.grant;
  const { repo } = job;
  const { branch, base, title, body, draft, commit } = intended;
  const forge = forgeOf(execution);
  const accept = async (pr: PullRequest): Promise<PullRequestUrl> => {
    const problem = problemOf(pr, intended);
    if (problem !== null) throw new Error(`the pull request ${pr.url} is not as intended: ${problem}`);
    await requireCommit(execution, pr, commit);
    return pr.url;
  };
  const update = async (url: PullRequestUrl): Promise<PullRequestUrl> => {
    const { pr } = await forge.call("forge_update_pr", { url, body, draft });
    requireSame(pr, url);
    return accept(pr);
  };

  if (job.target_pr !== null) return update(job.target_pr);
  if (base === null) throw new Error("a new pull request needs a base");
  const reuse = async (): Promise<PullRequestUrl | null> => {
    const { pr } = await forge.call("forge_find_pr", { repo, branch });
    if (!pr) return null;
    // Another pull request than this one is not touched, although the forge has found it for the branch.
    const mismatch = mismatchOf(pr, intended);
    if (mismatch !== null) throw new Error(`the pull request ${pr.url} is not the intended one: ${mismatch}`);
    return problemOf(pr, intended) === null ? accept(pr) : update(pr.url);
  };
  // The worker that was lost may have got as far as this.
  const existing = publishing ? await reuse() : null;
  if (existing !== null) return existing;
  try {
    return await accept((await forge.call("forge_create_pr", { repo, branch, base, title, body, draft })).pr);
  } catch (error) {
    if (!(error instanceof RefusalError && error.refusal.code === -32020)) throw error;
    const url = await reuse();
    if (url === null) throw new Error(`the forge has a pull request for ${branch}, and does not find it`, { cause: error });
    return url;
  }
}
