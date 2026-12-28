import type { BranchName, CommitId, ExecutionId } from "./types.ts";

/** A full commit id, as git and the forges print it. */
export function commitId(value: string): CommitId {
  if (!/^([0-9a-f]{40}|[0-9a-f]{64})$/u.test(value)) throw new Error(`not a full commit id: ${JSON.stringify(value)}`);
  return value as CommitId;
}

// Job execution ids become directory names and branch names, so keep them boring.
const EXECUTION_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/u;

export function assertExecutionId(executionId: string): asserts executionId is ExecutionId {
  if (!EXECUTION_ID.test(executionId) || executionId.includes("..") || executionId.endsWith(".lock")) {
    throw new Error(`invalid job execution id: ${JSON.stringify(executionId)}`);
  }
}

/** The private branch of a workspace. It is not the branch of the pull request. */
export const workspaceBranch = (executionId: ExecutionId): BranchName => `nirvana-execution-${executionId}` as BranchName;
