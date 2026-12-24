import type { CommitId } from "@nirvana/nirvanad/model";
import { createPullRequest, describePullRequest, findPullRequest, markReady, readPullRequest, type PullRequest } from "../forge";
import { defaultBranch, fetchMirror, isIn, resolveBase } from "../workspaces";
import type { Execution } from "../record";

/** The PR that the job's branch has now. */
export async function currentPullRequest({ grant: { job }, branch }: Execution): Promise<PullRequest | null> {
  if (job.target_pr) return readPullRequest(job.target_pr);
  return branch ? findPullRequest(job.repo, branch) : null;
}

/** The base ref if that is a branch, and otherwise the default branch, unless the job names one. */
async function targetBranch({ grant: { job } }: Execution, mirror: string): Promise<string> {
  if (job.target_branch) return job.target_branch;
  const ref = job.base_ref ? (await resolveBase(mirror, job.base_ref)).ref : null;
  return ref?.startsWith("refs/heads/") ? ref.slice("refs/heads/".length) : defaultBranch(mirror);
}

/** Confirms the lease, directly before everything that changes the PR. */
type Hold = () => Promise<void>;

/** The job has completed: a draft that was opened for a question is ready. The draft of a target PR is the admin's. */
export async function markQuestionReady({ grant }: Execution, pr: PullRequest, hold: Hold): Promise<void> {
  if (!pr.draft || (grant.job.target_pr && !grant.question_draft)) return;
  await hold();
  await markReady(pr.url);
}

/** Open or update the PR of the pushed branch, and check that it is open and has the commit. Repeating it is safe. */
export async function openPullRequest(
  e: Execution,
  mirror: string,
  { commit, branch, message, asked }: { commit: CommitId; branch: string; message: string; asked: boolean },
  hold: Hold,
): Promise<string> {
  const { job } = e.grant;
  const existing = await currentPullRequest(e);
  if (existing) {
    await hold();
    await describePullRequest(existing.url, message);
    if (!asked) await markQuestionReady(e, existing, hold);
  } else {
    const base = await targetBranch(e, mirror);
    await hold();
    await createPullRequest(job.repo, { branch, base, title: job.title, body: message, draft: asked });
  }
  const pr = await currentPullRequest(e);
  if (!pr?.open) throw new Error(`the branch ${branch} has no open PR`);
  await fetchMirror(mirror);
  // Someone may have pushed more on top of it.
  if (!(await isIn(mirror, commit, pr.commit))) throw new Error(`the PR ${pr.url} is at ${pr.commit}, without ${commit}`);
  return pr.url;
}
