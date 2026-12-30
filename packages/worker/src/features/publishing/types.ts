import type {
  BranchName,
  CommitId,
  ForgeCreatePrParams,
  ForgeFindPrParams,
  ForgeRefusal,
  ForgeUpdatePrParams,
  GitRef,
  PullRequest,
  PullRequestUrl,
  RepositoryUrl,
} from "@nirvana/wire";
import type { Content } from "../../lib/content.ts";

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

export interface ResolvedRevision {
  /** Null when there is no such branch, tag or commit. */
  readonly commit: CommitId | null;
  readonly isBranch: boolean;
  /** Null when the repository does not have one. */
  readonly defaultBranch: BranchName | null;
}

export interface PushRequest {
  readonly repo: RepositoryUrl;
  readonly branch: BranchName;
  readonly commit: CommitId;
  /** The commits that are pushed, or null for a commit that was imported, or merged from what was fetched. */
  readonly work: { readonly base: CommitId; readonly content: Content } | null;
}

/** A repository upstream, and what this worker knows of it. Each signal ends what it is given to, with its reason. */
export interface Repository {
  resolve(repo: RepositoryUrl, ref: GitRef, signal: AbortSignal): Promise<ResolvedRevision>;
  /** A failed push may have reached the remote before the reply was lost. */
  push(request: PushRequest, signal: AbortSignal): Promise<"pushed" | "failed">;

  /** The tip of a branch as it is upstream now. */
  fetch(repo: RepositoryUrl, branch: BranchName, signal: AbortSignal): Promise<CommitId | null>;
  /** The tip of a branch as it was when it was last fetched. */
  fetched(repo: RepositoryUrl, branch: BranchName): Promise<CommitId | null>;
  /** Whether there is such a commit. */
  obtain(repo: RepositoryUrl, commit: CommitId, signal: AbortSignal): Promise<boolean>;
  isAncestor(repo: RepositoryUrl, ancestor: CommitId, commit: CommitId): Promise<boolean>;
  mergeBase(repo: RepositoryUrl, one: CommitId, other: CommitId): Promise<CommitId>;
  changedFiles(repo: RepositoryUrl, kind: "deleted" | "modified", from: CommitId, to: CommitId): Promise<readonly string[]>;
  message(repo: RepositoryUrl, commit: CommitId): Promise<string>;
  /** The commits on a branch as it was last fetched whose message has this text, each before its ancestors. */
  mentioning(repo: RepositoryUrl, branch: BranchName, text: string): Promise<readonly CommitId[]>;
  /** Takes over the commits of a git bundle, and returns the tip that it has for the branch. */
  importWork(repo: RepositoryUrl, branch: BranchName, work: Content): Promise<CommitId>;
}

/** Performs single operations on pull requests. All but a refused creation reject when they fail. */
export interface Forge {
  create(
    request: ForgeCreatePrParams,
    signal: AbortSignal,
  ): Promise<
    { readonly kind: "created"; readonly pr: PullRequest } | { readonly kind: "refused"; readonly reason: ForgeRefusal<"forge_create_pr"> }
  >;
  find(request: ForgeFindPrParams & { readonly base?: BranchName }, signal: AbortSignal): Promise<PullRequest | null>;
  read(request: { readonly repo: RepositoryUrl; readonly url: PullRequestUrl }, signal: AbortSignal): Promise<PullRequest>;
  update(request: ForgeUpdatePrParams, signal: AbortSignal): Promise<PullRequest>;
}
