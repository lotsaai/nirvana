// Both agents against their real models. Costs money, so it runs only with NIRVANA_INTEGRATION=1; a missing login then
// fails the tests.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { readTranscript, type AgentEvent, type AgentSessionId } from "../../src/index.ts";
import {
  INTEGRATION,
  TEST_TIMEOUT_MS,
  makeSandbox,
  reapAndVerify,
  requireClaudeCredentials,
  requirePiCredentials,
  runChild,
  type Sandbox,
} from "./helpers.ts";

const sessionOf = (events: AgentEvent[]): AgentSessionId => {
  for (const e of events) if (e.type === "status" && e.status === "session_started") return e.sessionId;
  throw new Error("no session");
};

for (const kind of ["claude", "pi"] as const) {
  describe.skipIf(!INTEGRATION)(`${kind} with its real model`, () => {
    let sb: Sandbox;
    beforeEach(async () => {
      if (kind === "claude") requireClaudeCredentials();
      else requirePiCredentials();
      sb = await makeSandbox(`${kind}-it`);
    });
    afterEach(() => sb?.cleanup());

    test(
      "a session that was killed during a tool call continues in the same workspace",
      async () => {
        const ws = await sb.mk("killed");
        const done = join(ws.path, "done.txt");
        const prompt = "First run `sleep 25` with the bash tool. After it finishes, create done.txt containing exactly: ok";
        const first = await runChild(sb, { kind, ws, prompt }, { killAfterToolCallMs: 1500 });
        expect(first.exitSignal).toBe("SIGKILL");
        expect((await reapAndVerify(ws.path, first.killedTree)).survivors).toEqual([]);
        expect(existsSync(done)).toBe(false);
        const second = await runChild(sb, { kind, ws, resume: { sessionId: sessionOf(first.events) } });
        expect(second.events.at(-1)).toMatchObject({ type: "result", outcome: "completed" });
        expect(readFileSync(done, "utf8").trim()).toBe("ok");
      },
      TEST_TIMEOUT_MS,
    );

    test(
      "a question is answered in another workspace, from the transcript",
      async () => {
        const ws = await sb.mk("asks");
        const prompt =
          "Before doing anything else, use your tool for asking the owner a question (as your only tool call) to ask which color " +
          "to use, with the options Red and Blue. Then create color.txt containing the chosen color.";
        const first = await runChild(sb, { kind, ws, prompt });
        const question = first.events.at(-1);
        if (question?.type !== "question") throw new Error(`no question: ${JSON.stringify(question)}`);
        const sessionId = sessionOf(first.events);
        const transcript = await readTranscript(kind, sessionId, ws);
        const other = await sb.mk("continues");
        const reply = { questionId: question.questionId, text: "Blue" };
        const second = await runChild(sb, { kind, ws: other, resume: { sessionId, transcript, reply } });
        expect(second.events.at(-1)).toMatchObject({ type: "result", outcome: "completed" });
        expect(readFileSync(join(other.path, "color.txt"), "utf8")).toMatch(/blue/iu);
        expect(second.events.find((e) => e.type === "usage")?.outputTokens).toBeGreaterThan(0);
      },
      TEST_TIMEOUT_MS,
    );
  });
}
