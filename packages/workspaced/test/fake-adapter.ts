import { appendFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { waitForEscaped } from "./escapees.ts";
import type { AgentAdapter, AgentEvent, AgentEventEnvelope, AgentRun, ResultEnvelope, SessionSpec } from "@nirvana/agents";
import type { Workspace } from "@nirvana/workspace";

/**
 * The adapter the tests run in the session child (`{module, export}`): its behaviour is the task prompt, a JSON object.
 *   events/intervalMs   how many assistant_text events, and the pause between them
 *   startsLog           a file that gets one line (the pid) when the adapter starts
 *   mode                "complete" (default) | "ask" (settles waiting) | "hang" (never settles) | "throw"
 *   grandchild          a file: spawn `sleep` in the same group, write its pid there, and leave it running
 *   echoEnv             names of environment variables whose values are echoed in an event and in the result
 *   escape              a file: start a `sleep` in a NEW session (as Claude Code's Bash tool does) and a double-forked orphan, write
 *                       their pids there (one per line); both inherit the child's environment
 *   commit              a file name: write and commit it in the workspace (as an agent would)
 */
export type FakeConfig = {
  events?: number;
  intervalMs?: number;
  startsLog?: string;
  mode?: "complete" | "ask" | "hang" | "throw";
  grandchild?: string;
  echoEnv?: string[];
  commit?: string;
  escape?: string;
};

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

export default function create(spec: SessionSpec): AgentAdapter {
  const cfg: FakeConfig = (() => {
    try {
      return JSON.parse(spec.prompt);
    } catch {
      return {};
    }
  })();
  return {
    kind: "claude",
    start(s: SessionSpec, ws: Workspace): AgentRun {
      let resolveResult!: (r: ResultEnvelope) => void;
      const done = new Promise<ResultEnvelope>((r) => (resolveResult = r));
      const ev = (i: number, event: AgentEvent & { i?: number; pid?: number }): AgentEventEnvelope => ({
        seq: i,
        ts: new Date().toISOString(),
        event,
      });
      async function* events(): AsyncGenerator<AgentEventEnvelope> {
        if (cfg.startsLog) appendFileSync(cfg.startsLog, `${process.pid}\n`);
        let n = 0;
        const echoes = (cfg.echoEnv ?? []).map((k) => process.env[k] ?? "").join(" ");
        if (cfg.grandchild) {
          const gc = Bun.spawn(["sleep", "300"], { stdin: "ignore", stdout: "ignore", stderr: "ignore" }); // same process group
          gc.unref();
          writeFileSync(cfg.grandchild, String(gc.pid));
        }
        if (cfg.escape) {
          const sess = Bun.spawn(["setsid", "sleep", "304"], { stdin: "ignore", stdout: "ignore", stderr: "ignore" });
          sess.unref();
          const orphan = Bun.spawnSync(["bash", "-c", `(setsid sleep 305 > /dev/null 2>&1 & echo $!)`]).stdout.toString().trim();
          waitForEscaped(sess.pid, "sleep");
          waitForEscaped(Number(orphan), "sleep");
          writeFileSync(cfg.escape, `${sess.pid}\n${orphan}\n`);
        }
        if (cfg.echoEnv) yield ev(++n, { type: "tool_result", callId: "c", isError: false, output: `env: ${echoes}` });
        for (let i = 1; i <= (cfg.events ?? 3); i++) {
          if (cfg.intervalMs) await sleep(cfg.intervalMs);
          yield ev(++n, { type: "assistant_text", text: `m${i}`, i, pid: process.pid });
        }
        if (cfg.commit) {
          writeFileSync(join(ws.path, cfg.commit), `written by ${s.taskId}\n`);
          const git = (...a: string[]) =>
            Bun.spawnSync(["git", "-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false", ...a], { cwd: ws.path });
          git("add", cfg.commit);
          git("commit", "-q", "-m", "agent work");
        }
        if (cfg.mode === "hang") await new Promise(() => {});
        if (cfg.mode === "throw") throw new Error("fake adapter failure");
        const usage = { inputTokens: 1, outputTokens: 2 };
        const handle = { agent: "claude" as const, sessionId: "fake" };
        if (cfg.mode === "ask") {
          yield ev(++n, { type: "question", questionId: "q1", text: "which one?" });
          yield ev(++n, { type: "settled", status: "waiting" });
          resolveResult({
            agent: "claude",
            taskId: s.taskId,
            status: "waiting",
            summary: "waiting",
            usage,
            handle,
            question: { questionId: "q1", text: "which one?" },
          });
          return;
        }
        yield ev(++n, { type: "settled", status: "completed", summary: "done" });
        resolveResult({
          agent: "claude",
          taskId: s.taskId,
          status: "completed",
          summary: cfg.echoEnv ? `done ${echoes}` : "done",
          usage,
          handle,
        });
      }
      return { events: events(), steer: async () => {}, abort: async () => {}, result: () => done };
    },
    resume: () => {
      throw new Error("not used");
    },
  };
}
