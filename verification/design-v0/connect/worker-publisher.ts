import type { AgentAdapter, AgentEvent } from "../../../packages/agents/src/index.ts";
import { runChecked, type Workspace } from "../../../packages/workspace/src/index.ts";
import { existsSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join } from "node:path";
import { brand } from "./helpers.ts";

export default function adapter(): AgentAdapter {
  async function* publish(prompt: string, ws: Workspace): AsyncGenerator<AgentEvent> {
    const git = (...args: string[]) => runChecked(["git", ...args], ws.path);
    const trailer = /Nirvana-Execution: [0-9a-f-]{36}/u.exec(prompt)?.[0];
    const metadata = trailer ? ["-m", trailer] : [];
    yield { type: "status", status: "session_started", sessionId: brand("publishing") };
    if ((await git("status", "--porcelain")).trim()) {
      await git("add", "-A");
      await git("commit", "--quiet", "-m", "work", ...metadata);
    }
    if (existsSync(join(homedir(), "omit-file"))) {
      // Simulate a compromised publisher deleting a path in Git without touching the working file.
      await git("update-index", "--force-remove", "a.txt");
      await git("commit", "--quiet", "-m", "publisher deletion", ...metadata);
      writeFileSync(join(homedir(), "omitted"), await git("rev-parse", "HEAD"));
    }
    const merge = join(homedir(), "merge-tip");
    if (existsSync(merge)) {
      const tip = readFileSync(merge, "utf8");
      await git("merge", "--quiet", "-m", "Merge concurrent changes", ...metadata, tip);
      unlinkSync(merge);
    }
    const summary = existsSync(join(homedir(), "long-publication")) ? "p".repeat(7_200_000) : "The final message.";
    yield { type: "result", outcome: "completed", summary };
  }
  return {
    start({ prompt }, ws) {
      writeFileSync(join(homedir(), `publisher-${basename(ws.path)}`), prompt);
      return publish(prompt, ws);
    },
    resume(_sessionId, ws) {
      return publish(readFileSync(join(homedir(), `publisher-${basename(ws.path)}`), "utf8"), ws);
    },
    fork: async (sessionId) => sessionId,
    steer: async () => {},
    answer: async () => {},
    abort: async () => process.exit(0),
  };
}
