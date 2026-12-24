import { existsSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { brand } from "./helpers.ts";
import type { AgentAdapter, AgentEvent } from "@nirvana/agents";
import { runChecked } from "@nirvana/workspace";

// Commits everything with the trailer and merges the commit that the prompt names, as the publishing agent does.

export default function createPublishingAgent(): AgentAdapter {
  async function* publish(prompt: string, cwd: string): AsyncGenerator<AgentEvent> {
    const git = (...args: string[]) => runChecked(["git", ...args], cwd);
    yield { type: "status", status: "session_started", sessionId: brand("publishing") };
    const trailer = /^ *(Nirvana-Execution: \S+)$/mu.exec(prompt)?.[1];
    const messages = (subject: string) => ["-m", subject, ...(trailer ? ["-m", trailer] : [])];
    // The first time it only says that it has published.
    const forgot = join(cwd, "..", "forgot");
    if (prompt.includes("forget.txt") && !existsSync(forgot)) {
      writeFileSync(forgot, "");
      return yield { type: "result", outcome: "completed", summary: "Nothing to commit." };
    }
    rmSync(join(cwd, "unreadable"), { force: true });
    if ((await git("status", "--porcelain")).trim()) {
      await git("add", "-A");
      await git("commit", "--quiet", ...messages("work"));
    }
    const tip = /its last commit is ([0-9a-f]{40})/u.exec(prompt)?.[1];
    if (tip) await git("merge", "--quiet", ...messages("merge"), tip);
    // Someone else pushes to the PR branch before the daemon does.
    const once = join(cwd, "..", "raced");
    if (prompt.includes("race.txt") && !existsSync(once)) {
      writeFileSync(once, "");
      const branch = /with the branch (\S+)\.\n/u.exec(prompt)?.[1];
      const tree = (await git("rev-parse", "origin-main^{tree}")).trim();
      const other = (await git("commit-tree", tree, "-p", "origin-main", "-m", "from someone else")).trim();
      await git("push", "--quiet", "origin", `${other}:refs/heads/${branch}`);
    }
    yield { type: "result", outcome: "completed", summary: "The final message." };
  }
  return {
    start: ({ prompt }, ws) => publish(prompt, ws.path),
    resume: () => publish("", "/"),
    fork: async (sessionId) => sessionId,
    steer: async () => {},
    answer: async () => {},
    abort: async () => process.exit(0),
  };
}
