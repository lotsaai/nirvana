import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { AgentAdapter, AgentEvent } from "@nirvana/agents";
import type { Workspace } from "@nirvana/workspace";

// The agent of the tests. The prompt is a JSON list with the steps of each run; a run ends after its steps.

export type Step = AgentEvent | "hang" | "crash" | "escape" | { wait: number };

export default function createScriptedAgent(): AgentAdapter {
  let aborted = () => {};
  const abort = new Promise<void>((resolve) => (aborted = resolve));
  const input: string[] = [];

  async function* run(ws: Workspace, sessionId: string): AsyncGenerator<AgentEvent> {
    const counter = join(ws.path, "count");
    const n = existsSync(counter) ? Number(readFileSync(counter, "utf8")) : 0;
    writeFileSync(counter, String(n + 1));
    appendFileSync(join(ws.path, "inputs"), `${JSON.stringify([sessionId, ...input])}\n`);
    const runs = JSON.parse(readFileSync(join(ws.path, "script"), "utf8")) as Step[][];
    for (const step of runs[Math.min(n, runs.length - 1)] ?? []) {
      if (step === "crash") process.kill(process.pid, "SIGKILL");
      else if (step === "escape") {
        const child = Bun.spawn(["setsid", "sleep", "300"], { stdio: ["ignore", "ignore", "ignore"] });
        writeFileSync(join(ws.path, "escaped"), String(child.pid));
      } else if (step === "hang") {
        await abort;
        return yield { type: "result", outcome: "aborted", summary: "aborted" };
      } else if ("wait" in step) await Bun.sleep(step.wait);
      else yield step;
    }
  }

  return {
    start: ({ prompt }, ws) => {
      writeFileSync(join(ws.path, "script"), prompt);
      return run(ws, "new");
    },
    resume: (sessionId, ws) => run(ws, sessionId),
    fork: async (sessionId) => sessionId,
    steer: async (msg) => void input.push(msg),
    answer: async (_, reply) => void input.push(reply),
    abort: async () => aborted(),
  };
}
