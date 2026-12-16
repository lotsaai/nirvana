/**
 * Opt-in integration tests: the Claude adapter against the real model (costs a few cents). Skipped unless
 * NIRVANA_INTEGRATION=1. With the flag set, a missing credential (no CLAUDE_CODE_OAUTH_TOKEN and no
 * ~/.claude/.credentials.json login) FAILS the tests (it never skips). The token is never printed.
 *
 *   NIRVANA_INTEGRATION=1 bun test packages/agents/test/integration/claude.integration.test.ts
 *
 * Env knobs:
 *   NIRVANA_IT_CLAUDE_MODEL  model (default claude-haiku-4-5)
 *   NIRVANA_IT_STDERR=1      forward the claude CLI's stderr (debugging)
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { createClaudeAdapter } from "../../src/claude.ts";
import type { AgentRun, ResultEnvelope, ResumeHandle } from "../../src/types.ts";
import { must } from "../helpers.ts";
import { INTEGRATION, TEST_TIMEOUT_MS, makeSandbox, reapAndVerify, requireClaudeCredentials, runChild, type Sandbox } from "./helpers.ts";

const MODEL = process.env.NIRVANA_IT_CLAUDE_MODEL ?? "claude-haiku-4-5";
const CHILD = join(import.meta.dir, "child-claude.ts");
const adapter = createClaudeAdapter({
  model: MODEL,
  stderr: (d) => {
    if (process.env.NIRVANA_IT_STDERR) process.stderr.write(`[claude stderr] ${d}`);
  },
});

async function drive(r: AgentRun): Promise<ResultEnvelope> {
  for await (const _ of r.events) {
    /* drain */
  }
  return r.result();
}

/** Usage of one settled result must be real: tokens counted, and a plausible per-run (not cumulative-garbage) cost. */
function expectUsage(r: ResultEnvelope) {
  expect(r.usage.inputTokens + r.usage.outputTokens).toBeGreaterThan(0);
  expect(r.usage.outputTokens).toBeGreaterThan(0);
  expect(typeof r.usage.costUsd).toBe("number");
  const cost = must(r.usage.costUsd, "a reported cost");
  expect(cost).toBeGreaterThan(0);
  expect(cost).toBeLessThan(1);
}

describe.skipIf(!INTEGRATION)(`claude adapter (real model ${MODEL})`, () => {
  let sb: Sandbox;

  beforeEach(async () => {
    requireClaudeCredentials();
    sb = await makeSandbox("claude-it", "claude");
  });
  afterEach(async () => {
    await sb?.cleanup();
  });

  test(
    "small real task in a worktree",
    async () => {
      const ws = await sb.mk("it-a");
      const a = await drive(
        adapter.start(
          { taskId: "it-a", prompt: "Create hello.ts that prints hi, then run it with `bun hello.ts`. Be brief.", env: sb.agentEnv },
          ws,
        ),
      );
      expect(a.status, a.summary).toBe("completed");
      expect(existsSync(join(ws.path, "hello.ts"))).toBe(true);
      expectUsage(a);
    },
    TEST_TIMEOUT_MS,
  );

  test(
    "SIGKILL a child mid-run, reap orphaned claude processes, resume; usage/cost across resume",
    async () => {
      const ws = await sb.mk("it-b");
      const handleFile = join(sb.root, "handleB.json");
      const doneFile = join(ws.path, "done.txt");
      const prompt = "First run `sleep 25` with the Bash tool. After it finishes, create done.txt containing exactly: ok";
      const b1 = await runChild(
        sb,
        CHILD,
        { mode: "start", ws, prompt, model: MODEL, handleFile, env: sb.agentEnv },
        { ...process.env, ...sb.agentEnv },
        {
          killAfterToolCallMs: 1500,
        },
      );
      expect(b1.events.some((e) => e.event.type === "tool_call")).toBe(true); // saw a tool_call before kill
      // killed by SIGKILL (OS-reported) and never settled / produced a result
      expect(b1.killSent).toBe(true);
      expect(b1.exitSignal).toBe("SIGKILL");
      expect(b1.events.some((e) => e.event.type === "settled")).toBe(false);
      expect(b1.result).toBeUndefined();
      expect(existsSync(doneFile)).toBe(false); // absent after the kill, before resume

      const reaped = await reapAndVerify(ws.path, b1.killedTree);
      console.log(`orphaned: ${reaped.orphaned ? `YES ${JSON.stringify(reaped.left)}` : "NO"}`);
      expect(reaped.survivors).toEqual([]); // nothing of the killed run survives (cwd in worktree or descended from child)
      expect(existsSync(doneFile)).toBe(false); // still absent after cleanup, before resume

      const handle: ResumeHandle = JSON.parse(await readFile(handleFile, "utf8"));
      const b2 = await runChild(
        sb,
        CHILD,
        {
          mode: "resume",
          ws,
          model: MODEL,
          handle,
          handleFile,
          env: sb.agentEnv,
          prompt: "You were interrupted. Continue the task; skip the sleep if already done.",
        },
        { ...process.env, ...sb.agentEnv },
      );
      expect(b2.result?.status).toBe("completed");
      expect(b2.result?.handle.sessionId).toBe(handle.sessionId);
      const doneText = existsSync(doneFile) ? await readFile(doneFile, "utf8") : undefined;
      expect(["ok", "ok\n"]).toContain(doneText as string);
      // usage/cost across resume: the resumed run reports its own tokens and a per-run cost, not the restored total
      expectUsage(must(b2.result, "the resumed run result"));
    },
    TEST_TIMEOUT_MS,
  );

  test(
    "question round trip (AskUserQuestion, streaming input)",
    async () => {
      const ws = await sb.mk("it-c");
      const c1 = await drive(
        adapter.start(
          {
            taskId: "it-c",
            env: sb.agentEnv,
            prompt:
              "Before doing anything else, use the AskUserQuestion tool (as your only tool call) to ask me which color to use, with options Red and Blue. Then create color.txt containing the chosen color.",
          },
          ws,
        ),
      );
      expect(c1.status).toBe("waiting");
      expect(c1.question).toBeDefined();
      const c2 = await drive(
        adapter.resume(c1.handle, { taskId: "it-c", prompt: "", env: sb.agentEnv }, ws, {
          answer: { questionId: must(c1.question, "a pending question").questionId, text: "Blue" },
        }),
      );
      expect(c2.status, c2.summary).toBe("completed");
      const f = join(ws.path, "color.txt");
      const content = existsSync(f) ? (await readFile(f, "utf8")).trim() : "";
      expect(content).toMatch(/blue/iu); // the answer took effect
      // usage across the pause/answer: both legs report usage
      expectUsage(c1);
      expectUsage(c2);
    },
    TEST_TIMEOUT_MS,
  );
});
