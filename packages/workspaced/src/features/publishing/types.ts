import type { BranchName, CommitId, PullRequest } from "@nirvana/wire";

/** What a pull request has to be before the job ends. */
export interface IntendedPullRequest extends Pick<PullRequest, "branch" | "body" | "draft"> {
  /** Null for the target of the job, which keeps its own. */
  readonly base: BranchName | null;
}

export interface CommittedWork {
  readonly commit: CommitId;
  readonly message: string;
}

/** The work of an execution, ready to be published. There is no commit when nothing has changed. */
export type FinishedWork = CommittedWork | { readonly commit: null; readonly message: string };
