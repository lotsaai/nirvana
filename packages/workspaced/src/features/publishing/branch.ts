import { branchName, commitId, gitRef } from "@nirvana/wire";
import type { BranchName, CommitId, ExecutionId, GitRef } from "@nirvana/wire";
import {
  createWorkspace,
  type Execution,
  fetchInto,
  finalizeWorkspace,
  findCommit,
  git,
  isAncestor,
  mirrorOf,
  newRuns,
  obtainCommit,
  requirePublishable,
  resetWorkspace,
  runAgent,
  saveRecord,
  snapshotWorkspace,
  tryGit,
  updateMirror,
  whileConfirmed,
  type WorkspaceSource,
} from "../execution";
import { Interrupted } from "../leases";
import { commitPrompt, mergePrompt } from "./prompts.ts";
import { readTarget } from "./pull-request.ts";
import { givenUp, PushRefused, RETRIES, withRetries } from "./retries.ts";
import { finalMessage } from "./rules.ts";
import type { CommittedWork, FinishedWork } from "./types.ts";

/** The stage in which the commits of someone else are merged, before the work is pushed again. */
const RESOLVE_CONFLICT = "resolve_conflict";

const upstream = (branch: string): GitRef => gitRef(`refs/remotes/origin/${branch}`);

/** The execution that did the work, which a replacement publishes. */
export const workOf = ({ record: { grant } }: Execution): ExecutionId => grant.publishing?.work_execution_id ?? grant.execution_id;

/** The branch that the work is published on. */
export function publicationBranch({ record: { grant, workspace } }: Execution): BranchName {
  const branch = grant.publishing?.branch ?? workspace?.branch;
  if (branch === undefined) throw new Error("the execution has no workspace");
  return branch;
}

/** A branch, a tag or a full commit id. Any other expression is refused. */
async function resolveBase(execution: Execution, ref: GitRef): Promise<CommitId> {
  // Otherwise git would evaluate what follows the name, such as `main~1`.
  const isName = (await tryGit(execution, mirrorOf(execution), ["check-ref-format", `refs/heads/${ref}`])).code === 0;
  const commit = isName ? ((await findCommit(execution, upstream(ref))) ?? (await findCommit(execution, `refs/tags/${ref}`))) : null;
  if (commit) return commit;
  if (/^([0-9a-f]{40}|[0-9a-f]{64})$/u.test(ref)) {
    const id = commitId(ref);
    if (await obtainCommit(execution, id)) return id;
  }
  throw new Error(`the repository has no branch, tag or commit ${ref}`);
}

/** Where the work starts, and the branch that it goes to: that of the target, or a new one. */
export async function findSource(execution: Execution): Promise<WorkspaceSource> {
  const { job, resume, execution_id } = execution.record.grant;
  await updateMirror(execution);
  const target = job.target_pr;
  const pr = target === null ? null : await withRetries(execution, "read_target", () => readTarget(execution, target));
  const branch = pr?.branch ?? branchName(`nirvana/${execution_id}`);
  const baseRef = job.base_ref ?? gitRef(branch);
  if (resume) {
    const { commit } = resume.question;
    if (!(await obtainCommit(execution, commit))) throw new Error(`the commit of the question is gone: ${commit}`);
    return { branch, baseSha: commit, baseRef };
  }
  return { branch, baseSha: await resolveBase(execution, pr ? gitRef(pr.branch) : baseRef), baseRef };
}

/** The branch that a new pull request goes into. */
export async function destinationOf(execution: Execution): Promise<BranchName> {
  const { target_branch, base_ref, repo } = execution.record.grant.job;
  if (target_branch !== null) return target_branch;
  if (base_ref !== null && (await findCommit(execution, upstream(base_ref)))) return branchName(base_ref);
  const head = await git(execution, mirrorOf(execution), ["ls-remote", "--symref", repo, "HEAD"], whileConfirmed(execution));
  const { name } = /^ref: refs\/heads\/(?<name>\S+)\tHEAD$/mu.exec(head)?.groups ?? {};
  if (name === undefined) throw new Error("the repository has no default branch");
  return branchName(name);
}

async function filesBetween(execution: Execution, filter: "D" | "MT", from: string, to: string): Promise<Set<string>> {
  const args = ["diff", "--name-only", "--no-renames", `--diff-filter=${filter}`, "-z", from, to];
  return new Set((await git(execution, mirrorOf(execution), args)).split("\0").filter(Boolean));
}

/** The files of the first that the second does not have. */
const deletedFiles = (execution: Execution, from: string, to: string): Promise<Set<string>> => filesBetween(execution, "D", from, to);

function requireNoDeletions(files: ReadonlySet<string>): void {
  if (files.size > 0) throw new Error(`the publishing agent deleted ${[...files].slice(0, 10).join(", ")}`);
}

function requireNoRestored(files: ReadonlySet<string>): void {
  if (files.size > 0) throw new Error(`the publishing agent restored ${[...files].slice(0, 10).join(", ")}`);
}

const messageOf = (execution: Execution, commit: CommitId): Promise<string> =>
  git(execution, mirrorOf(execution), ["show", "--no-patch", "--format=%B", commit]);

/** The work, when its message fits into the result. */
function publishable({ record }: Execution, work: CommittedWork): CommittedWork {
  const { end } = record.job;
  if (end?.kind === "completed" || end?.kind === "question") requirePublishable(record, end, work);
  return work;
}

/** The commit with its final message, which a replacement has to find by it. */
async function describe(execution: Execution, commit: CommitId): Promise<CommittedWork> {
  const message = finalMessage(await messageOf(execution, commit), workOf(execution));
  if (!message) throw new Error(`the commit ${commit} lacks the final message or the trailer of its execution`);
  return publishable(execution, { commit, message });
}

/** The work that is ready to be published, or null when there is none yet. */
export function recordedWork({ record }: Execution): FinishedWork | null {
  const { commit, message } = record.publication;
  return message === null ? null : { commit, message };
}

export function recordWork(execution: Execution, { commit, message }: FinishedWork): void {
  Object.assign(execution.record.publication, { commit, message });
  saveRecord(execution);
}

/** Goes on with the publishing agent that the record has, or starts one. */
async function runPublisher(execution: Execution, prompt: string): Promise<void> {
  const { publication } = execution.record;
  publication.publisher ??= newRuns();
  const task = { role: "publishing", prompt, work: workOf(execution), branch: publicationBranch(execution) } as const;
  const end = await runAgent(execution, publication.publisher, task);
  publication.publisher = null;
  saveRecord(execution);
  if (end?.kind === "failed") throw new Error(`the publishing agent failed: ${end.reason}`);
  if (end?.kind !== "completed") throw new Error("the publishing agent asked a question");
}

/** Has everything that the job agent changed committed on the branch. */
export async function commitWork(execution: Execution, lastMessage: string): Promise<FinishedWork> {
  const { record } = execution;
  const { publication, workspace } = record;
  if (!workspace) throw new Error("the execution has no workspace");
  let isUntouched = publication.snapshot === null;
  const snapshot = (publication.snapshot ??= await snapshotWorkspace(execution, workspace));
  saveRecord(execution);
  const mirror = mirrorOf(execution);
  const changes = await tryGit(execution, mirror, ["diff", "--quiet", workspace.baseSha, snapshot]);
  if (changes.code === 0) return { commit: null, message: lastMessage };
  if (changes.code !== 1) throw new Error(`the changes cannot be compared: ${changes.stderr}`);

  const deleted = await deletedFiles(execution, workspace.baseSha, snapshot);
  return withRetries(execution, "commit_work", async () => {
    // A publishing agent that was interrupted goes on where it was. A new one finds the work as the job agent left it.
    if (!isUntouched && !publication.publisher) await resetWorkspace(execution, workspace, workspace.baseSha, snapshot);
    isUntouched = false;
    await runPublisher(execution, commitPrompt(workspace.branch, workOf(execution), lastMessage));
    const commit = await finalizeWorkspace(execution, workspace);
    if (commit === workspace.baseSha) throw new Error("the publishing agent committed nothing");
    if (!(await isAncestor(execution, workspace.baseSha, commit))) throw new Error("the branch does not start at its base any more");
    requireNoDeletions(await deletedFiles(execution, snapshot, commit));
    requireNoRestored(deleted.difference(await deletedFiles(execution, workspace.baseSha, commit)));
    return describe(execution, commit);
  });
}

/** Brings the branch in the mirror up to date with the one upstream. */
async function fetchBranch(execution: Execution): Promise<void> {
  const branch = publicationBranch(execution);
  const refspec = `+refs/heads/${branch}:${upstream(branch)}`;
  await fetchInto(execution, execution.record.grant.job.repo, [refspec], whileConfirmed(execution));
}

/** Has the commits of someone else merged into the work. */
async function mergeCompeting(execution: Execution, ours: CommittedWork): Promise<CommittedWork> {
  const { record } = execution;
  const branch = publicationBranch(execution);
  const ref = upstream(branch);
  // An agent that was interrupted goes on with the commits that it was given.
  const isResumed = record.publication.publisher !== null;
  if (!isResumed) await fetchBranch(execution);
  const theirs = await findCommit(execution, ref);
  if (theirs === null) throw new Error(`${ref} is gone`);
  // The worker has ended right after the merge, or their commits were taken back.
  if (await isAncestor(execution, theirs, ours.commit)) return ours;
  // A replacement has no workspace until it needs one.
  const source = { branch, baseSha: ours.commit, baseRef: gitRef(branch) };
  const workspace = record.isWorkspaceReady && record.workspace ? record.workspace : await createWorkspace(execution, source);
  if (!isResumed) await resetWorkspace(execution, workspace, ours.commit, null);
  await runPublisher(execution, mergePrompt(branch, workOf(execution), ref, ours.message));

  const merged = await finalizeWorkspace(execution, workspace);
  for (const side of [ours.commit, theirs]) {
    if (!(await isAncestor(execution, side, merged))) throw new Error(`the merge does not contain ${side}`);
  }
  // A file may be missing when one of the sides deleted it.
  const base = await git(execution, mirrorOf(execution), ["merge-base", ours.commit, theirs]);
  const [deletedByUs, deletedByThem] = [await deletedFiles(execution, base, ours.commit), await deletedFiles(execution, base, theirs)];
  requireNoDeletions((await deletedFiles(execution, ours.commit, merged)).difference(deletedByThem));
  requireNoDeletions((await deletedFiles(execution, theirs, merged)).difference(deletedByUs));
  // A deleted file may only be there when the other side has changed it, which is a conflict that can end either way.
  const changed = (await filesBetween(execution, "MT", base, ours.commit)).union(await filesBetween(execution, "MT", base, theirs));
  const present = deletedByUs.union(deletedByThem).difference(await deletedFiles(execution, base, merged));
  requireNoRestored(present.difference(changed));
  return describe(execution, merged);
}

/** Pushes the work. Throws PushRefused when someone else has pushed commits that it does not contain. */
async function tryPush(execution: Execution, commit: CommitId): Promise<void> {
  const { repo } = execution.record.grant.job;
  const branch = publicationBranch(execution);
  const args = ["push", "--quiet", repo, `${commit}:refs/heads/${branch}`];
  const pushed = await tryGit(execution, mirrorOf(execution), args, whileConfirmed(execution));
  if (pushed.code === 0) return;
  const failure = new Error(`the push of ${branch} failed: ${pushed.stderr}`);
  await fetchBranch(execution).catch((error: Error) => {
    throw error instanceof Interrupted ? error : failure;
  });
  const theirs = await findCommit(execution, upstream(branch));
  if (theirs === null) throw failure;
  // An earlier push got through, of which the worker has not heard.
  if (await isAncestor(execution, commit, theirs)) return;
  if (await isAncestor(execution, theirs, commit)) throw failure;
  throw new PushRefused(`the push of ${branch} was refused: someone else has pushed ${theirs}`);
}

/** Pushes the work, merged with what others push in the meantime, and returns it as it is then. The checkpoint stays as it is. */
export async function pushWork(execution: Execution, finished: CommittedWork): Promise<CommittedWork> {
  const { publication } = execution.record;
  let work = finished;
  const push = () => tryPush(execution, work.commit);
  const merge = async (): Promise<void> => {
    work = await mergeCompeting(execution, work);
    recordWork(execution, work);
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
      if (publication.retries === RETRIES) throw givenUp(execution, error);
      // The count of retries goes on until the merge succeeds.
      publication.stage = RESOLVE_CONFLICT;
    }
    saveRecord(execution);
  }
  return work;
}

/** The work of this execution that is on the branch upstream already: the newest commit with its trailer. */
export async function findPushed(execution: Execution): Promise<CommittedWork | null> {
  const work = workOf(execution);
  const ref = upstream(publicationBranch(execution));
  if ((await findCommit(execution, ref)) === null) return null;
  const args = ["log", "--topo-order", "--fixed-strings", `--grep=Nirvana-Execution: ${work}`, "--format=%H", ref, "--"];
  for (const id of (await git(execution, mirrorOf(execution), args)).split("\n").filter(Boolean)) {
    const commit = await findCommit(execution, id);
    const message = commit && finalMessage(await messageOf(execution, commit), work);
    if (commit && message !== null) return publishable(execution, { commit, message });
  }
  return null;
}

/** Takes the commits of a bundle over into the mirror, as they are. No ref names them: the work is pushed by its commit id. */
export async function importBundle(execution: Execution, file: string): Promise<CommittedWork> {
  const ref = `refs/heads/${publicationBranch(execution)}`;
  const [id = ""] = (await git(execution, mirrorOf(execution), ["bundle", "unbundle", file, ref])).split(" ");
  return describe(execution, commitId(id));
}
