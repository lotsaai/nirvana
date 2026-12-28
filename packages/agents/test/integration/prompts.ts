/** The trailer of a final commit that names the job execution whose checkpoint holds the work. */
export const EXECUTION_TRAILER = "Nirvana-Execution";

/** What the publishing agent is told: its task in docs/design/v0.md, 5.10, and the facts of this job. */
export function publishingPrompt(o: {
  prompt: string;
  lastMessage: string;
  asked: boolean;
  branch: string;
  tip: string | null;
  /** Names the job execution whose checkpoint holds the work. */
  trailer: string;
}): string {
  const merge = o.tip
    ? `Merge the PR branch into your work: its last commit is ${o.tip}. The commit you finish on must contain it. If files have a
   conflict, read them, give each its merged content with \`resolve\`, and conclude the merge with \`commit\`.`
    : "The PR branch does not exist yet, so there is nothing to merge.";
  return `Publish the work in this workspace for the pull request with the branch ${o.branch}.

You have read-only tools and the tool \`version_control\`. There is no shell. Files are changed only by a merge.
Preserve the deletions that the job agent has made, and introduce none.
You do not push, and you do not operate on the forge.

1. Check the work against the job below.
2. Commit it on the branch that is checked out.
3. ${merge}
4. End the message of the commit you finish on with this trailer, on a line of its own after an empty line. A merge commit is
   no exception. If there is nothing to commit, make no commit for it.

   ${o.trailer}

5. Write the final message as your last message: what was done, how it was checked and what is still open. It becomes the text of the pull request.
${o.asked ? "\nThe work is unfinished: the agent ended with the question below.\n" : ""}
<job>
${o.prompt}
</job>

<last-message-of-the-agent>
${o.lastMessage}
</last-message-of-the-agent>
`;
}

/** For work that a lost worker has pushed: only the text of the pull request is missing. */
export function describingPrompt(o: { prompt: string; lastMessage: string; asked: boolean; base: string; commit: string }): string {
  return `The work for the job below is committed and pushed. It is what changed between ${o.base} and ${o.commit}, which is checked out.

Write the final message as your last message: what was done, how it was checked and what is still open. It becomes the text of the
pull request. Use only operations that read: change no file, commit nothing and merge nothing.
${o.asked ? "\nThe work is unfinished: the agent ended with the question below.\n" : ""}
<job>
${o.prompt}
</job>

<last-message-of-the-agent>
${o.lastMessage}
</last-message-of-the-agent>
`;
}
