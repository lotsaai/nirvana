import { branchName, gitRef } from "@nirvana/wire";
import type { BranchName, CommitId, ExecutionId } from "@nirvana/wire";
import type { Content } from "../../lib/content.ts";
import { type Execution, newRuns, prepareWorkspace, requirePublishable, runAgent, saveRecord, type WorkspaceSource } from "../execution";
import { whileConfirmed } from "../leases";
import { commitPrompt, mergePrompt } from "./prompts.ts";
import { readTarget } from "./pull-request.ts";
import { givenUp, PushRefused, RETRIES, withRetries } from "./retries.ts";
import { finalMessage, requireClean, requireNoDeletions, requireNoRestored, trailerOf } from "./rules.ts";
import type { CommittedWork, FinishedWork, ResolvedRevision } from "./types.ts";

/** The stage in which the commits of someone else are merged, before the work is pushed again. */
const RESOLVE_CONFLICT = "resolve_conflict";

/** The execution that did the work, which a replacement publishes. */
export const workOf = ({ record: { grant } }: Execution): ExecutionId => grant.publishing?.work_execution_id ?? grant.execution_id;

/** The branch that the work is published on. */
export function publicationBranch({ record: { grant, workspace } }: Execution): BranchName {
  const branch = grant.publishing?.branch ?? workspace?.branch;
  if (branch === undefined) throw new Error("the execution has no workspace");
  return branch;
}

/** The branch that a new pull request goes into: the one that the job names, the one it starts from, or the default. */
function destinationFrom({ record }: Execution, { isBranch, defaultBranch }: ResolvedRevision): BranchName {
  const { target_branch, base_ref } = record.grant.job;
  if (target_branch !== null) return target_branch;
  if (base_ref !== null && isBranch) return branchName(base_ref);
  if (defaultBranch === null) throw new Error("the repository has no default branch");
  return defaultBranch;
}

/** Where the work starts, and the branch that it goes to: that of the target, or a new one. */
export async function findSource(execution: Execution): Promise<WorkspaceSource> {
  const { effects, lease, record } = execution;
  const { job, resume, execution_id } = record.grant;
  const signal = AbortSignal.any([lease.lost, execution.stopping]);
  const target = job.target_pr;
  const pr = target === null ? null : await withRetries(execution, "read_target", () => readTarget(execution, target));
  const branch = pr?.branch ?? branchName(`nirvana/${execution_id}`);
  const baseRef = job.base_ref ?? gitRef(branch);
  if (resume) {
    const { commit } = resume.question;
    if (!(await effects.repository.obtain(job.repo, commit, signal))) throw new Error(`the commit of the question is gone: ${commit}`);
    return { branch, base: commit, baseRef };
  }
  const ref = pr ? gitRef(pr.branch) : baseRef;
  const revision = await effects.repository.resolve(job.repo, ref, signal);
  if (revision.commit === null) throw new Error(`the repository has no branch, tag or commit ${ref}`);
  if (!pr) record.destination = destinationFrom(execution, revision);
  return { branch, base: revision.commit, baseRef };
}

/** The branch that a new pull request goes into. A continuation and a replacement have yet to find it. */
export async function destinationOf(execution: Execution): Promise<BranchName> {
  const { effects, lease, record } = execution;
  const { target_branch, base_ref, repo } = record.grant.job;
  const known = record.destination ?? target_branch;
  if (known !== null) return known;
  if (base_ref === null) throw new Error("the job has no base");
  record.destination = destinationFrom(execution, await effects.repository.resolve(repo, base_ref, whileConfirmed(lease)));
  return record.destination;
}

/** The work, when its message fits into the result. */
function publishable({ record }: Execution, work: CommittedWork): CommittedWork {
  const { end } = record.job;
  if (end?.kind === "completed" || end?.kind === "question") requirePublishable(record, end, work);
  return work;
}

/** The commit with its final message, which a replacement has to find by it. */
function describe(execution: Execution, { commit, message: text }: CommittedWork): CommittedWork {
  const message = finalMessage(text, workOf(execution));
  if (!message) throw new Error(`the commit ${commit} lacks the final message or the trailer of its execution`);
  return publishable(execution, { commit, message });
}

/** The work that is ready to be published, or null when there is none yet. */
export function recordedWork({ record }: Execution): FinishedWork | null {
  const { commit, message } = record.publication;
  return message === null ? null : { commit, message };
}

export async function recordWork(execution: Execution, { commit, message }: FinishedWork): Promise<void> {
  Object.assign(execution.record.publication, { commit, message });
  await saveRecord(execution);
}

/** Goes on with the publishing agent that the record has, or starts one. */
async function runPublisher(execution: Execution, prompt: string): Promise<void> {
  const { publication } = execution.record;
  publication.publisher ??= newRuns();
  const task = { role: "publishing", prompt, work: workOf(execution), branch: publicationBranch(execution) } as const;
  const end = await runAgent(execution, publication.publisher, task);
  publication.publisher = null;
  await saveRecord(execution);
  if (end?.kind === "failed") throw new Error(`the publishing agent failed: ${end.reason}`);
  if (end?.kind !== "completed") throw new Error("the publishing agent asked a question");
}

/** Has everything that the job agent changed committed on the branch. `outcome` is the final message when that is nothing. */
export async function commitWork(execution: Execution, outcome: string): Promise<FinishedWork> {
  const { record, effects } = execution;
  const { publication, workspace, grant, job } = record;
  const { environment } = effects;
  const { execution_id: id } = grant;
  if (!workspace) throw new Error("the execution has no workspace");
  let isUntouched = record.baseline === null;
  const { ref, facts: known } = record.baseline ?? (await environment.snapshot(id));
  const before = known ?? (await environment.compare(id, ref));
  record.baseline = { ref, facts: before };
  await saveRecord(execution);
  if (!before.differsFromBase) return { commit: null, message: outcome };

  return withRetries(execution, "commit_work", async () => {
    // A publishing agent that was interrupted goes on where it was. A new one finds the work as the job agent left it.
    if (!isUntouched && !publication.publisher) await environment.reset(id, ref);
    isUntouched = false;
    await runPublisher(execution, commitPrompt(workspace.branch, workOf(execution), job.lastMessage ?? outcome));
    const facts = await environment.inspect(id, ref);
    const head = requireClean(facts, workspace.branch);
    if (head.commit === workspace.baseSha) throw new Error("the publishing agent committed nothing");
    if (!head.isDescendantOfBase) throw new Error("the branch does not start at its base any more");
    requireNoDeletions(new Set(facts.deletedSinceSnapshot));
    requireNoRestored(new Set(before.deletedFromBase).difference(new Set(facts.deletedFromBase)));
    return describe(execution, head);
  });
}

/** Has the commits of someone else merged into the work. */
async function mergeCompeting(execution: Execution, ours: CommittedWork): Promise<CommittedWork> {
  const { record, effects, lease } = execution;
  const { environment, repository } = effects;
  const { execution_id: id, job } = record.grant;
  const { repo } = job;
  const branch = publicationBranch(execution);
  // An agent that was interrupted goes on with the commits that it was given.
  const isResumed = record.publication.publisher !== null;
  const theirs = await (isResumed ? repository.fetched(repo, branch) : repository.fetch(repo, branch, whileConfirmed(lease)));
  if (theirs === null) throw new Error(`the branch ${branch} is gone upstream`);
  // The worker has ended right after the merge, or their commits were taken back.
  if (await repository.isAncestor(repo, theirs, ours.commit)) return ours;
  // A replacement has no workspace until it needs one.
  if (!record.workspace) await prepareWorkspace(execution, { branch, base: ours.commit, baseRef: gitRef(branch) });
  if (!isResumed) await environment.checkout(id, ours.commit);
  await runPublisher(execution, mergePrompt(branch, workOf(execution), gitRef(`refs/remotes/origin/${branch}`), ours.message));

  const head = requireClean(await environment.facts(id), branch);
  for (const side of [ours.commit, theirs]) {
    if (!(await repository.isAncestor(repo, side, head.commit))) throw new Error(`the merge does not contain ${side}`);
  }
  // A file may be missing when one of the sides deleted it.
  const base = await repository.mergeBase(repo, ours.commit, theirs);
  const changed = async (kind: "deleted" | "modified", from: CommitId, to: CommitId) =>
    new Set(await repository.changedFiles(repo, kind, from, to));
  const [deletedByUs, deletedByThem] = [await changed("deleted", base, ours.commit), await changed("deleted", base, theirs)];
  requireNoDeletions((await changed("deleted", ours.commit, head.commit)).difference(deletedByThem));
  requireNoDeletions((await changed("deleted", theirs, head.commit)).difference(deletedByUs));
  // A deleted file may only be there when the other side has changed it, which is a conflict that can end either way.
  const modified = (await changed("modified", base, ours.commit)).union(await changed("modified", base, theirs));
  const present = deletedByUs.union(deletedByThem).difference(await changed("deleted", base, head.commit));
  requireNoRestored(present.difference(modified));
  return describe(execution, head);
}

/**
 * Pushes the work, merged with what others push in the meantime, and returns it as it is then. The checkpoint stays as it
 * is. `exported` is the content of the finished work when the caller has it.
 */
export async function pushWork(execution: Execution, finished: CommittedWork, exported: Content | null): Promise<CommittedWork> {
  const { record, effects, lease } = execution;
  const { publication, grant, workspace } = record;
  const { repo } = grant.job;
  const branch = publicationBranch(execution);
  let work = finished;
  let content = exported;
  const push = async (): Promise<void> => {
    // What a replacement publishes was imported, and may have been merged since.
    if (!grant.publishing && workspace) {
      content ??= await effects.environment.exportWork(grant.execution_id, workspace.baseSha, work.commit);
    }
    const sent = content && workspace ? { base: workspace.baseSha, content } : null;
    const { repository } = effects;
    const outcome = await repository.push({ repo, branch, commit: work.commit, work: sent }, whileConfirmed(lease));
    if (outcome === "pushed") return;
    const tip = await repository.fetch(repo, branch, whileConfirmed(lease));
    if (tip !== null) {
      if (await repository.isAncestor(repo, work.commit, tip)) return;
      if (!(await repository.isAncestor(repo, tip, work.commit))) {
        throw new PushRefused(`the push of ${branch} was refused: someone else has pushed to it`);
      }
    }
    throw new Error(`the push of ${branch} failed`);
  };
  const merge = async (): Promise<void> => {
    work = await mergeCompeting(execution, work);
    content = null;
    await recordWork(execution, work);
  };
  while (!publication.isPushed) {
    // A worker that was restarted during a merge goes on with it: another push would only be refused again.
    if (publication.stage === RESOLVE_CONFLICT) {
      await withRetries(execution, RESOLVE_CONFLICT, merge);
      continue;
    }
    try {
      await withRetries(execution, "pushing", push);
      publication.isPushed = true;
    } catch (error) {
      if (!(error instanceof PushRefused)) throw error;
      if (publication.retries === RETRIES) throw await givenUp(execution, error);
      // The count of retries goes on until the merge succeeds.
      publication.stage = RESOLVE_CONFLICT;
    }
    await saveRecord(execution);
  }
  return work;
}

/** The work of this execution that is on the branch upstream already: the newest commit with its trailer. */
export async function findPushed(execution: Execution): Promise<CommittedWork | null> {
  const { repository } = execution.effects;
  const { repo } = execution.record.grant.job;
  const work = workOf(execution);
  const branch = publicationBranch(execution);
  if ((await repository.fetched(repo, branch)) === null) return null;
  for (const commit of await repository.mentioning(repo, branch, trailerOf(work))) {
    const message = finalMessage(await repository.message(repo, commit), work);
    if (message !== null) return publishable(execution, { commit, message });
  }
  return null;
}

/** Takes the commits of a bundle over as they are: the work is pushed by its commit id. */
export async function importBundle(execution: Execution, bundle: Content): Promise<CommittedWork> {
  const { repository } = execution.effects;
  const { repo } = execution.record.grant.job;
  const commit = await repository.importWork(repo, publicationBranch(execution), bundle);
  return describe(execution, { commit, message: await repository.message(repo, commit) });
}
