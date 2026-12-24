import type { CommitId } from "@nirvana/nirvanad/model";
export type PullRequest = {
  url: string;
  open: boolean;
  draft: boolean;
  /** The PR branch and its last commit. */
  branch: string;
  commit: CommitId;
  body: string;
};

export type NewPullRequest = { branch: string; base: string; title: string; body: string; draft: boolean };
