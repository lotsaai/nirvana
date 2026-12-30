import type { BranchName, CommitId, ExecutionId } from "@nirvana/wire";

const RULES = `Rules:
- Change nothing but version control. Do not delete a file that is in the workspace now. Keep the deletions that were made.
- Leave no uncommitted change, no untracked file and no conflict behind.
- Do not push, and do not open a pull request.`;

const messageRule = (
  execution: ExecutionId,
): string => `Write the final message as the message of the last commit: what was done, how it was
checked, and what is still open. It becomes the text of the pull request. End it with an empty line and this trailer:

Nirvana-Execution: ${execution}`;

export const commitPrompt = (branch: BranchName, execution: ExecutionId, lastMessage: string): string => `The workspace holds the
work of a coding agent, which is not committed. Check it, and commit all of it on the branch ${branch}.

${messageRule(execution)}

${RULES}

The last message of the agent was:

${lastMessage}`;

export const mergePrompt = (branch: BranchName, execution: ExecutionId, theirs: CommitId, message: string): string => `Someone else has
pushed to the branch ${branch}, so the work on it cannot be pushed. Merge ${theirs} into ${branch}, resolve every conflict so that
both sides keep their purpose, and commit the merge.

${messageRule(execution)}

${RULES}

The final message was:

${message}`;
