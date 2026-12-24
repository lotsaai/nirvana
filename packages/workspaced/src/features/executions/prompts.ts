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
    ? `Merge the PR branch into your work: its last commit is ${o.tip}. The commit you finish on must contain it.`
    : "The PR branch does not exist yet, so there is nothing to merge.";
  return `Publish the work in this workspace for the pull request with the branch ${o.branch}.

1. Check the work against the job below.
2. Commit it on the branch that is checked out. Delete files that do not belong in the repository.
3. ${merge}
4. End the message of the commit you finish on with this trailer, on a line of its own after an empty line. A merge commit is
   no exception. If there is nothing to commit, make no commit for it.

   ${o.trailer}

5. Write the final message as your last message: what was done, how it was checked and what is still open. It becomes the text of the pull request.

Do not push and do not open a pull request.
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
pull request. Change no files, commit nothing and do not push.
${o.asked ? "\nThe work is unfinished: the agent ended with the question below.\n" : ""}
<job>
${o.prompt}
</job>

<last-message-of-the-agent>
${o.lastMessage}
</last-message-of-the-agent>
`;
}
