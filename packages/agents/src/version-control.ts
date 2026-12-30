import { createVersionControl, type Workspace } from "@nirvana/workspace";
import { z } from "zod";

/** The agent that does the job is told this (docs/design/v0.md, 5.10). The publishing agent does what it leaves out. */
export const JOB_RULES =
  "Only change files in the workspace. Make no changes in version control: do not commit, stash, merge, rebase, switch or " +
  "create branches, or push, and do not open or change a pull request. Reading its state and history is fine. " +
  "When you have finished, your changes are checked, committed and published for you.";

// The one tool with which the publishing agent changes something (docs/design/v0.md, 5.10). Both harnesses get it: Claude
// from an MCP server in this process, Pi as a custom tool. It cannot push, run a command or delete a file.

export const VERSION_CONTROL = Object.freeze({
  name: "version_control",
  description:
    "Version control of the workspace. Operations: " +
    "`status`; " +
    "`diff` (since `commit`, by default the last one; of one file with `path`); " +
    "`log` (from `commit`, by default the last one); " +
    "`commit` (everything in the workspace, with `message`; it also concludes a merge that had conflicts); " +
    "`merge` (`commit`, with `message`; it names the files that have a conflict and leaves conflict markers in them); " +
    "`resolve` (`path` gets `content`, the whole merged file); " +
    "`accept_deletion` (of `path`, which has a conflict because one side has deleted it).",
  input: {
    operation: z.enum(["status", "diff", "log", "commit", "merge", "resolve", "accept_deletion"]),
    commit: z.string().optional().describe("A commit id."),
    message: z.string().optional().describe("The commit message, with its trailers."),
    path: z.string().optional().describe("A file, relative to the workspace."),
    content: z.string().optional().describe("The whole content of the merged file."),
  },
});
export type VersionControlInput = z.infer<z.ZodObject<typeof VERSION_CONTROL.input>>;

/** A model cannot read more in one answer. */
const MAX_ANSWER = 50_000;

function need(value: string | undefined, name: string): string {
  if (value === undefined) throw new Error(`this operation needs \`${name}\``);
  return value;
}

/** `env` is that of the agent's tool commands. The answer to a failed operation is an error. */
export function createVersionControlTool(
  ws: Workspace,
  env: Record<string, string> | undefined,
  workExecution: Workspace["executionId"],
): (input: VersionControlInput) => Promise<string> {
  const vc = createVersionControl(ws, env);
  function commitMessage(input: string | undefined): string {
    const message = need(input, "message").replaceAll("\r\n", "\n").trimEnd();
    if (!message.trim()) throw new Error("the commit needs a final message");
    const trailer = `Nirvana-Execution: ${workExecution}`;
    const block = message.lastIndexOf("\n\n");
    const stated =
      block < 0
        ? []
        : message
            .slice(block + 2)
            .split("\n")
            .filter((line) => line.startsWith("Nirvana-Execution:"));
    if (stated.length === 0) return `${message}\n\n${trailer}`;
    if (stated.length !== 1 || stated[0] !== trailer) throw new Error(`the commit must end with ${trailer}`);
    return message;
  }
  function call({ operation, commit, message, path, content }: VersionControlInput): Promise<string> {
    switch (operation) {
      case "status":
        return vc.status();
      case "diff":
        return vc.diff(commit, path);
      case "log":
        return vc.log(commit);
      case "commit":
        return vc.commit(commitMessage(message));
      case "merge":
        return vc.merge(need(commit, "commit"), commitMessage(message));
      case "resolve":
        return vc.resolve(need(path, "path"), need(content, "content"));
      case "accept_deletion":
        return vc.resolve(need(path, "path"), null);
    }
  }
  return async (input) => {
    const answer = await call(input);
    if (answer.length <= MAX_ANSWER) return answer;
    return `${answer.slice(0, MAX_ANSWER)}\n[${answer.length - MAX_ANSWER} more characters: ask for the diff of one \`path\`]`;
  };
}
