import type { BranchName, ExecutionId, PullRequest } from "@nirvana/wire";
import type { WorkspaceFacts } from "../execution";
import type { IntendedPullRequest } from "./types.ts";

export const trailerOf = (work: ExecutionId): string => `Nirvana-Execution: ${work}`;

/** The final message in a commit message, without the trailer of this work. Null when it does not carry that trailer. */
export function finalMessage(commitMessage: string, work: ExecutionId): string | null {
  const lines = commitMessage.replaceAll("\r\n", "\n").trimEnd().split("\n");
  // Only the last paragraph has trailers. The same line further up is text.
  const block = lines.lastIndexOf("") + 1;
  const trailer = lines.indexOf(trailerOf(work), block);
  if (block === 0 || trailer === -1) return null;
  return lines.toSpliced(trailer, 1).join("\n").trimEnd();
}

/** The commit that a workspace is at. Throws when it holds anything that is not in it, or its branch is elsewhere. */
export function requireClean(facts: WorkspaceFacts, branch: BranchName): NonNullable<WorkspaceFacts["head"]> {
  const { conflictedPaths, uncommittedPaths, untrackedPaths, branchTip, head } = facts;
  if (conflictedPaths.length > 0) throw new Error("the workspace has unresolved conflicts");
  const left = [...uncommittedPaths, ...untrackedPaths];
  if (left.length > 0) throw new Error(`the workspace has uncommitted changes: ${left.slice(0, 10).join(", ")}`);
  if (branchTip === null) throw new Error(`the branch ${branch} is gone`);
  if (head?.commit !== branchTip) throw new Error(`the workspace is not on ${branch}`);
  return head;
}

export function requireNoDeletions(files: ReadonlySet<string>): void {
  if (files.size > 0) throw new Error(`the publishing agent deleted ${[...files].slice(0, 10).join(", ")}`);
}

export function requireNoRestored(files: ReadonlySet<string>): void {
  if (files.size > 0) throw new Error(`the publishing agent restored ${[...files].slice(0, 10).join(", ")}`);
}

const normalized = (body: string): string => body.replaceAll("\r\n", "\n").trimEnd();

/** Why a pull request is not the intended one, or null. No update can change that. */
export function mismatchOf(pr: PullRequest, { branch, base }: IntendedPullRequest): string | null {
  if (!pr.open) return "it is closed";
  if (pr.is_from_fork) return "it is from a fork";
  if (pr.branch !== branch) return `its branch is ${pr.branch}, not ${branch}`;
  if (base !== null && pr.base !== base) return `its base is ${pr.base}, not ${base}`;
  return null;
}

/** Why a pull request is not what was intended, or null. Its commit is not looked at. */
export function problemOf(pr: PullRequest, intended: IntendedPullRequest): string | null {
  const { body, draft } = intended;
  const mismatch = mismatchOf(pr, intended);
  if (mismatch !== null) return mismatch;
  if (pr.draft !== draft) return draft ? "it is not a draft" : "it is a draft";
  if (normalized(pr.body) !== normalized(body)) return "its body is not the final message";
  return null;
}
