/**
 * Opt-in integration tests: the Pi adapter against the real model. Skipped unless NIRVANA_INTEGRATION=1.
 * With the flag set, a missing ~/.pi/agent/auth.json FAILS the tests (it never skips).
 *
 *   NIRVANA_INTEGRATION=1 bun test packages/agents/test/integration/pi.integration.test.ts
 *
 * Env knobs:
 *   NIRVANA_IT_PI_MODEL  model id under provider openai-codex (default gpt-6.2-sol)
 *
 * Sessions run in child `bun` processes whose environment is safeEnv() only (child-pi.ts).
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { ModelRuntime, SessionManager, createAgentSession } from "@earendil-works/pi-coding-agent";
import { run, safeEnv } from "@nirvana/workspace";
import type { SessionSpec } from "../../src/types.ts";
import { must } from "../helpers.ts";
import { INTEGRATION, TEST_TIMEOUT_MS, makeSandbox, reapAndVerify, requirePiCredentials, runChild, type Sandbox } from "./helpers.ts";

const MODEL = process.env.NIRVANA_IT_PI_MODEL ?? "gpt-6.2-sol";
/** Provider-qualified, as SessionSpec.model expects. */
const MODEL_REF = `openai-codex/${MODEL}`;
const CHILD = join(import.meta.dir, "child-pi.ts");

describe.skipIf(!INTEGRATION)("pi adapter (real openai-codex model)", () => {
  let sb: Sandbox;
  let sessionDir: string;
  const savedToken = process.env.CLAUDE_CODE_OAUTH_TOKEN;
  const savedDirs = { HOME: process.env.HOME, TMPDIR: process.env.TMPDIR };

  beforeEach(async () => {
    requirePiCredentials();
    // A dummy token in the parent makes the env check meaningful: safeEnv() must strip it.
    process.env.CLAUDE_CODE_OAUTH_TOKEN = "dummy-token-for-env-scrub-check";
    sb = await makeSandbox("pi-it", "pi");
    // The in-process Pi SDK (pong test) and every spawned process read the sandbox, not the real HOME and TMPDIR.
    process.env.HOME = sb.agentEnv.HOME;
    process.env.TMPDIR = sb.agentEnv.TMPDIR;
    sessionDir = join(sb.root, "sessions");
  });
  afterEach(async () => {
    if (savedToken === undefined) delete process.env.CLAUDE_CODE_OAUTH_TOKEN;
    else process.env.CLAUDE_CODE_OAUTH_TOKEN = savedToken;
    for (const [k, v] of Object.entries(savedDirs)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    await sb?.cleanup();
  });

  test(
    "pong: the openai-codex provider answers a one-shot prompt",
    async () => {
      const modelRuntime = await ModelRuntime.create();
      const available = (await modelRuntime.getAvailable()).filter((m) => m.provider === "openai-codex");
      const model = available.find((m) => m.id === MODEL);
      if (!model) throw new Error(`openai-codex/${MODEL} not available; have: ${available.map((m) => m.id).join(", ")}`);
      const { session } = await createAgentSession({
        model,
        modelRuntime,
        thinkingLevel: "low",
        sessionManager: SessionManager.inMemory(),
        noTools: "all",
        cwd: sb.root,
      });
      const types = new Map<string, number>();
      session.subscribe((e) => types.set(e.type, (types.get(e.type) ?? 0) + 1));
      try {
        await session.prompt("Reply with exactly the word: pong");
        expect((session.getLastAssistantText() ?? "").trim().toLowerCase()).toContain("pong");
        expect(types.size).toBeGreaterThan(0);
      } finally {
        session.dispose();
      }
    },
    TEST_TIMEOUT_MS,
  );

  test(
    "small real task in a worktree; session env has no CLAUDE_CODE_OAUTH_TOKEN",
    async () => {
      const env = safeEnv(sb.agentEnv); // the sandbox HOME holds a link to ~/.pi/agent/auth.json; nothing else leaks in
      expect("CLAUDE_CODE_OAUTH_TOKEN" in env).toBe(false);
      const ws = await sb.mk("it-a");
      const spec: SessionSpec = {
        taskId: "it-a",
        model: MODEL_REF,
        prompt:
          "Create hello.ts in the current directory that prints the word hi (console.log). Run it with `bun hello.ts` to confirm. Keep it brief.",
      };
      const a = await runChild(sb, CHILD, { mode: "start", spec, ws, sessionDir }, env);
      expect(a.info.some((m) => m.env?.hasClaudeToken === false)).toBe(true); // the child itself saw no token
      expect(a.info.some((m) => m.env?.hasClaudeToken === true)).toBe(false);
      expect(a.result?.status).toBe("completed");
      expect(existsSync(join(ws.path, "hello.ts"))).toBe(true);
      const ran = await run(["bun", "hello.ts"], ws.path, safeEnv());
      expect(ran.stdout.trim()).toBe("hi");
      // seq strictly increasing 1..n, settled last
      expect(a.events.every((e, i) => e.seq === i + 1)).toBe(true);
      expect(a.events.at(-1)?.event.type).toBe("settled");
    },
    TEST_TIMEOUT_MS,
  );

  test(
    "SIGKILL mid-run, reap orphans, resume in a new process",
    async () => {
      const env = safeEnv(sb.agentEnv);
      const ws = await sb.mk("it-b");
      const spec: SessionSpec = {
        taskId: "it-b",
        model: MODEL_REF,
        prompt:
          "First run `sleep 8 && echo warmed` with the bash tool. After it finishes, create a file named done.txt containing exactly the text ok. Then reply with the word finished.",
      };
      const b1 = await runChild(sb, CHILD, { mode: "start", spec, ws, sessionDir }, env, { killAfterToolCallMs: 1500 });
      // killed by SIGKILL (OS-reported) and never settled
      expect(b1.killSent).toBe(true);
      expect(b1.exitSignal).toBe("SIGKILL");
      expect(b1.result).toBeUndefined();
      expect(b1.events.some((e) => e.event.type === "settled")).toBe(false);

      const started = b1.events.find((e) => e.event.type === "session_started")?.event;
      const handle = started && started.type === "session_started" ? started.handle : undefined;
      expect(handle).toBeDefined();
      expect(existsSync(String(must(handle, "a resume handle").sessionFile))).toBe(true);
      const doneB = join(ws.path, "done.txt");
      expect(existsSync(doneB)).toBe(false); // absent after the kill, before resume

      const reaped = await reapAndVerify(ws.path, b1.killedTree);
      console.log(`orphaned: ${reaped.orphaned ? `YES ${JSON.stringify(reaped.left)}` : "NO"}`);
      expect(reaped.survivors).toEqual([]); // nothing of the killed run survives (cwd in worktree or descended from child)
      expect(existsSync(doneB)).toBe(false); // still absent after cleanup, before resume

      const b2 = await runChild(sb, CHILD, { mode: "resume", spec, ws, sessionDir, handle }, env);
      expect(b2.result?.status).toBe("completed");
      expect(b2.result?.handle.sessionId).toBe(must(handle, "a resume handle").sessionId);
      expect(b2.result?.handle.sessionFile).toBe(must(handle, "a resume handle").sessionFile);
      const doneText = existsSync(doneB) ? readFileSync(doneB, "utf8") : undefined;
      expect(["ok", "ok\n"]).toContain(doneText as string);
    },
    TEST_TIMEOUT_MS,
  );

  test(
    "ask_owner question round trip across two processes",
    async () => {
      const env = safeEnv(sb.agentEnv);
      const ws = await sb.mk("it-c");
      const spec: SessionSpec = {
        taskId: "it-c",
        model: MODEL_REF,
        prompt:
          "Before doing anything else you MUST call the ask_owner tool to ask which greeting word to use, offering options hi and hello. After the owner answers, write exactly that word into greeting.txt, then reply done.",
      };
      const c1 = await runChild(sb, CHILD, { mode: "start", spec, ws, sessionDir }, env);
      expect(c1.result?.status).toBe("waiting");
      const q = c1.result?.question;
      expect(q).toBeDefined();
      const c2 = await runChild(
        sb,
        CHILD,
        {
          mode: "resume",
          spec,
          ws,
          sessionDir,
          handle: must(c1.result, "the first result").handle,
          input: { answer: { questionId: must(q, "a question event").questionId, text: "hello" } },
        },
        env,
      );
      expect(c2.result?.status).toBe("completed");
      const f = join(ws.path, "greeting.txt");
      expect(existsSync(f)).toBe(true);
      expect(readFileSync(f, "utf8").trim()).toBe("hello");
    },
    TEST_TIMEOUT_MS,
  );
});
