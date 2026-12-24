import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join } from "node:path";
import { brand } from "./helpers.ts";
import type { AgentAdapter, AgentEvent } from "@nirvana/agents";
import type { Workspace } from "@nirvana/workspace";

// The agent that does the jobs of daemon.test.ts. Its prompt says what it does.

export type Task = { write?: string; unreadable?: boolean; wait?: number; ask?: string | undefined; fail?: string };

export default function createJobAgent(): AgentAdapter {
  let reply = "";
  /** As Pi keeps it, so that the daemon finds the transcript. */
  const remember = (ws: Workspace, line: string) => {
    const dir = join(homedir(), ".nirvana/sessions/pi", basename(ws.path));
    mkdirSync(dir, { recursive: true });
    appendFileSync(join(dir, "0_session.jsonl"), `${JSON.stringify({ line })}\n`);
  };
  async function* work(ws: Workspace, task: Task): AsyncGenerator<AgentEvent> {
    yield { type: "status", status: "session_started", sessionId: brand("session") };
    if (task.write) writeFileSync(join(ws.path, task.write), `${task.write}\n`);
    if (task.unreadable) writeFileSync(join(ws.path, "unreadable"), "", { mode: 0 });
    if (task.wait) await Bun.sleep(task.wait);
    yield { type: "usage", inputTokens: 10, outputTokens: 1 };
    if (task.ask !== undefined) yield { type: "question", questionId: brand("q"), text: task.ask };
    else if (task.fail) yield { type: "result", outcome: "failed", summary: task.fail };
    else yield { type: "result", outcome: "completed", summary: "worked" };
  }
  return {
    start({ prompt }, ws) {
      remember(ws, prompt);
      return work(ws, JSON.parse(prompt) as Task);
    },
    async *resume(_, ws, transcript) {
      remember(ws, `resumed with ${reply}, knowing ${Object.values(transcript ?? {}).join("")}`);
      yield* work(ws, { write: `reply-${reply}.txt` });
    },
    fork: async (sessionId) => sessionId,
    steer: async () => {},
    answer: async (_, text) => void (reply = text),
    abort: async () => process.exit(0),
  };
}
