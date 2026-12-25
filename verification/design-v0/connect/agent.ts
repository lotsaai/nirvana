import { appendFileSync, chmodSync, mkdirSync, unlinkSync, writeFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { REQUEST_BODY_LIMIT } from "./worker-limit.ts";
import { basename, join } from "node:path";
import { homedir } from "node:os";
import type { AgentAdapter, AgentEvent } from "../../../packages/agents/src/index.ts";
import type { Workspace } from "../../../packages/workspace/src/index.ts";
import { EXECUTION_ENV } from "../../../packages/workspaced/src/features/processes";
import { brand, must } from "./helpers.ts";

// Stand-in for an external harness, not for daemon supervision or reporting.
export default function adapter(): AgentAdapter {
  let reply = "";
  let steer = "";
  const home = homedir();
  const log = (entry: string) => appendFileSync(join(home, "harness"), `${entry}\n`);
  async function* run(ws: Workspace, task: string, resumed: boolean): AsyncGenerator<AgentEvent> {
    const dir = join(home, ".nirvana/sessions/pi", basename(ws.path));
    mkdirSync(dir, { recursive: true });
    appendFileSync(join(dir, "0_session.jsonl"), `${JSON.stringify({ task, reply, steer })}\n`);
    log(`${task}:${resumed ? "resume" : "start"}:${reply}:${steer}`);
    if (task.startsWith("takeover-"))
      writeFileSync(join(ws.path, "takeover.txt"), `${must(process.env[EXECUTION_ENV], "execution tag")}\n`);
    if (task === "takeover-diff-present") {
      unlinkSync(join(ws.path, "a.txt"));
      chmodSync(join(ws.path, ".gitignore"), 0o755);
      writeFileSync(join(ws.path, "binary.dat"), Uint8Array.of(0, 255, 1, 128));
    }
    if (task === "takeover-diff-absent") {
      const bytes = randomBytes(2 * REQUEST_BODY_LIMIT);
      if (Bun.zstdCompressSync(bytes).length <= REQUEST_BODY_LIMIT) throw new Error("oversize fixture compressed below the request limit");
      writeFileSync(join(ws.path, "large.dat"), bytes);
    }
    yield { type: "status", status: "session_started", sessionId: brand("session") };
    if (task === "limit") process.exit(1);
    if (task === "cancel" || task === "stale") {
      const tool = Bun.spawn(["setsid", "sleep", "45"], { stdio: ["ignore", "ignore", "ignore"] });
      log(`tool:${tool.pid}`);
      await Bun.sleep(45000);
    }
    if (task === "hang" && !resumed) {
      yield { type: "tool_call", name: "bash", callId: brand("hung-call"), input: {} };
      await Bun.sleep(45000);
    }
    if (task.startsWith("slot-") || task === "restart" || (task === "reused-pid" && !resumed)) {
      while (!(await Bun.file(join(home, `release-${task}`)).exists())) await Bun.sleep(25);
    }
    if (task.startsWith("pr-") || task === "question" || task === "race.txt" || task === "reply") writeFileSync(join(ws.path, task), task);
    if (task === "oversize-question" || task === "empty-question") {
      yield { type: "question", questionId: brand("q"), text: task === "empty-question" ? "" : "q".repeat(8 * 1024 * 1024 + 1) };
      return;
    }
    if (task === "oversize-result") {
      yield { type: "result", outcome: "completed", summary: "r".repeat(8 * 1024 * 1024 + 1) };
      return;
    }
    if (task === "large-question") {
      yield { type: "question", questionId: brand("q"), text: "q".repeat(3_600_000) };
      return;
    }
    if (task === "large-result" || task === "large-failure") {
      yield { type: "result", outcome: task === "large-result" ? "completed" : "failed", summary: "r".repeat(7_200_000) };
      return;
    }
    if (task === "failed-session") {
      yield { type: "result", outcome: "failed", summary: "harness error" };
      return;
    }
    if (task === "question") yield { type: "question", questionId: brand("q"), text: "which?" };
    else yield { type: "result", outcome: "completed", summary: "work complete" };
  }
  return {
    start({ prompt }, ws) {
      writeFileSync(join(home, `task-${basename(ws.path)}`), prompt);
      return run(ws, prompt, false);
    },
    async *resume(sessionId, ws, transcript) {
      if (sessionId !== "session") throw new Error("wrong session");
      if (reply && !JSON.stringify(transcript).includes("question")) throw new Error("missing question transcript");
      const task = reply ? "reply" : await Bun.file(join(home, `task-${basename(ws.path)}`)).text();
      yield* run(ws, task, true);
    },
    answer: async (_, text) => void (reply = text),
    steer: async (text) => void (steer = text),
    abort: async () => process.exit(0),
    fork: async (id) => id,
  };
}
