// Real sessions are billed. Never send test prompts unless explicitly opted in.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, readFileSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { runChecked } from "@nirvana/workspace";
import { describingPrompt, EXECUTION_TRAILER, publishingPrompt } from "./prompts.ts";
import type { AgentEvent, AgentSessionId } from "../../src/index.ts";
import type { AcceptanceAdapter } from "./adapter.ts";
import { INTEGRATION, TEST_TIMEOUT_MS, makeSandbox, runChild, type Sandbox } from "./helpers.ts";

const sessionOf = (events: AgentEvent[]): AgentSessionId => {
  const starts = events.filter((e) => e.type === "status" && e.status === "session_started");
  expect(starts).toHaveLength(1);
  const start = starts[0];
  if (start?.type !== "status" || start.status !== "session_started" || !start.sessionId) throw new Error("no session");
  expect(events[0]).toBe(start);
  return start.sessionId;
};

function completed(events: AgentEvent[]) {
  const result = events.at(-1);
  if (result?.type !== "result" || result.outcome !== "completed") throw new Error(`not completed: ${JSON.stringify(result)}`);
  expect(result.summary.trim()).toBeTruthy();
  const message = events.findLast((e) => e.type === "message");
  expect(message?.text.trim()).toBeTruthy();
  expect(events.some((e) => e.type === "usage" && e.inputTokens > 0 && e.outputTokens > 0)).toBe(true);
  return sessionOf(events);
}

function questionOf(events: AgentEvent[]) {
  const question = events.at(-1);
  if (question?.type !== "question") throw new Error(`no question: ${JSON.stringify(question)}`);
  expect(question.questionId).toBeTruthy();
  expect(question.questions.every(({ text }) => text.trim() !== "")).toBe(true);
  return question;
}

function checkStream(events: AgentEvent[]) {
  const active = new Set<string>();
  const seen = new Set<string>();
  let peak = 0;
  for (const event of events) {
    if (event.type === "usage") {
      for (const count of [event.inputTokens, event.outputTokens]) expect(Number.isSafeInteger(count) && count >= 0).toBe(true);
      if (event.costUsd !== undefined) expect(Number.isFinite(event.costUsd) && event.costUsd >= 0).toBe(true);
    } else if (event.type === "tool_call") {
      expect(event.name.trim()).toBeTruthy();
      expect(event.callId).toBeTruthy();
      expect(seen.has(event.callId)).toBe(false);
      seen.add(event.callId);
      active.add(event.callId);
      peak = Math.max(peak, active.size);
    } else if (event.type === "tool_result") {
      expect(active.delete(event.callId)).toBe(true);
    } else if (event.type === "status" && (event.status === "tool_running" || event.status === "tool_output")) {
      expect(active.has(event.callId)).toBe(true);
      if (event.status === "tool_running") expect(event.seconds).toBeGreaterThanOrEqual(0);
    }
  }
  expect([...active]).toEqual([]);
  return peak;
}

function successfulTools(events: AgentEvent[]) {
  checkStream(events);
  return events.flatMap((e) => (e.type === "tool_result" && !e.isError ? [e.output] : []));
}

export function acceptAgent(adapter: AcceptanceAdapter) {
  describe.skipIf(!INTEGRATION)(`${adapter.name} adapter acceptance`, () => {
    let sb: Sandbox;
    const close: (() => void)[] = [];
    // The shell itself must reach the barrier; a tool announcement alone is not proof of execution.
    function barrier(count = 1) {
      let arrivals = 0;
      const entered = Promise.withResolvers<null>();
      const released = Promise.withResolvers<null>();
      const server = Bun.serve({
        hostname: "127.0.0.1",
        port: 0,
        idleTimeout: 60,
        async fetch() {
          if (++arrivals === count) entered.resolve(null);
          await released.promise;
          return new Response(null, { status: 204 });
        },
      });
      close.push(() => {
        released.resolve(null);
        server.stop(true);
      });
      return { command: `curl -fsS ${server.url.href}`, entered: entered.promise, release: () => released.resolve(null) };
    }
    beforeEach(async () => {
      // The child imports the module afresh; it must drive the very factory being accepted.
      expect((await import(adapter.entry)).default).toBe(adapter.default);
      sb = await makeSandbox(adapter);
    });
    afterEach(async () => {
      for (const stop of close.splice(0)) stop();
      await sb?.cleanup();
    });

    test(
      "abort before startup and during model generation on start and resume",
      async () => {
        const ws = await sb.mk();
        const prompt = "Write forbidden.txt, then report done.";
        const early = await runChild(sb, { ws, prompt, interrupt: "before-start" });
        const active = await runChild(sb, { ws, prompt }, { fault: "abort" });
        const sessionId = sessionOf(active.events);
        const resumed = await runChild(sb, { ws, resume: { sessionId } }, { fault: "abort" });
        expect(sessionOf(resumed.events)).toBe(sessionId);
        for (const run of [early, active, resumed]) {
          expect(run.events.at(-1)).toMatchObject({ type: "result", outcome: "aborted" });
          expect(run.events.some((e) => e.type === "tool_call" || e.type === "message")).toBe(false);
        }
        expect(existsSync(join(ws.path, "forbidden.txt"))).toBe(false);
      },
      TEST_TIMEOUT_MS,
    );

    test(
      "crashes before the first response and again during resume preserve the original prompt",
      async () => {
        const ws = await sb.mk();
        const token = crypto.randomUUID();
        const prompt = `Write only ${token} to recovered.txt, then report done.`;
        const first = await runChild(sb, { ws, prompt }, { fault: "crash" });
        const sessionId = sessionOf(first.events);
        expect(await adapter.isSessionStored(sessionId, ws)).toBe(true);
        const resume = { sessionId };
        const again = await runChild(sb, { ws, resume }, { fault: "crash" });
        expect(sessionOf(again.events)).toBe(sessionId);
        expect(existsSync(join(ws.path, "recovered.txt"))).toBe(false);
        expect(completed((await runChild(sb, { ws, resume })).events)).toBe(sessionId);
        expect(readFileSync(join(ws.path, "recovered.txt"), "utf8").trim()).toBe(token);
      },
      TEST_TIMEOUT_MS,
    );

    for (const fault of ["reject", "overload", "malformed"] as const) {
      test(
        `provider ${fault} ends in failure, never success or a question`,
        async () => {
          const ws = await sb.mk();
          const { events, requests } = await runChild(sb, { ws, prompt: "Report ready." }, { fault });
          expect(events.some((e) => e.type === "tool_call")).toBe(false);
          const last = events.at(-1);
          expect(last).toMatchObject({ type: "result", outcome: "failed" });
          if (fault === "reject") expect(last).toMatchObject({ summary: expect.stringContaining("contract rejection") });
          if (fault === "overload") {
            const retries = events.flatMap((e) => (e.type === "status" && e.status === "retrying" ? [e] : []));
            expect(retries.length).toBeGreaterThan(0);
            expect(requests.length).toBeGreaterThanOrEqual(retries.length + 1);
            for (const [i, retry] of retries.entries()) {
              expect(retry.attempt).toBe(i + 1);
              expect(retry.message.trim()).toBeTruthy();
            }
          }
        },
        TEST_TIMEOUT_MS,
      );
    }

    test(
      "parallel reads, a failed command and partial output stay correlated",
      async () => {
        const ws = await sb.mk();
        const left = crypto.randomUUID();
        const right = crypto.randomUUID();
        await Bun.write(join(ws.path, "left.txt"), left);
        await Bun.write(join(ws.path, "right.txt"), right);
        const reads = barrier();
        const partial = barrier();
        const prompt = `First, issue two separate Bash calls in ONE assistant turn (parallel tool calls in a single response).
Run exactly '${reads.command} && cat left.txt' and '${reads.command} && cat right.txt'. Do not combine them or wait for the first result.
Then run the shell command 'echo expected-failure >&2; exit 17'. This failure is intentional; do not retry it.
Finally run 'echo partial; ${partial.command} && echo finished' in the foreground. Include both file contents in your final answer.`;
        let readCalls = 0;
        let partialCall: string | undefined;
        const { events } = await runChild(
          sb,
          { ws, prompt },
          {
            onEvent(event) {
              if (event.type === "tool_call" && JSON.stringify(event.input).includes(reads.command) && ++readCalls === 2) {
                void reads.entered.then(reads.release);
              }
              if (event.type === "tool_call" && JSON.stringify(event.input).includes(partial.command)) partialCall = event.callId;
              if (event.type === "status" && event.status === adapter.progress && event.callId === partialCall) partial.release();
            },
          },
        );
        completed(events);
        const peak = checkStream(events);
        if (peak < 2) throw new Error(`no overlapping calls: ${JSON.stringify(events)}`);
        for (const [name, text] of [
          ["left.txt", left],
          ["right.txt", right],
        ] as const) {
          const call = events.find((e) => e.type === "tool_call" && JSON.stringify(e.input).includes(name));
          if (call?.type !== "tool_call") throw new Error(`no read of ${name}`);
          expect(events).toContainEqual(
            expect.objectContaining({
              type: "tool_result",
              callId: call.callId,
              isError: false,
              output: expect.stringContaining(text),
            }),
          );
          expect(events.findLast((e) => e.type === "message")?.text).toContain(text);
        }
        expect(events.some((e) => e.type === "tool_result" && e.isError && e.output.includes("expected-failure"))).toBe(true);
        const output = events.find((e) => e.type === "tool_result" && !e.isError && /partial.*finished/su.test(e.output));
        if (output?.type !== "tool_result") throw new Error("missing complete command output");
        if (adapter.progress === "tool_output")
          expect(events).toContainEqual({ type: "status", status: "tool_output", callId: output.callId });
      },
      TEST_TIMEOUT_MS,
    );

    test(
      "an unattended command returns its output and a steer during the call changes the task",
      async () => {
        const ws = await sb.mk();
        const marker = crypto.randomUUID();
        const command = barrier();
        const prompt = `First run \`${command.command} && printenv NIRVANA_EXECUTION_ID\` in the shell. Then report the output.`;
        const steer = `Write the command output, a space, and ${marker} to receipt.txt. Tell me when done.`;
        const { events } = await runChild(
          sb,
          { ws, prompt, onToolCall: { steer } },
          {
            onEvent(event) {
              if (event.type === "tool_call") command.release();
            },
          },
        );
        completed(events);
        expect(successfulTools(events).some((text) => text.includes(ws.executionId))).toBe(true);
        expect(readFileSync(join(ws.path, "receipt.txt"), "utf8").trim()).toBe(`${ws.executionId} ${marker}`);
        expect((await runChecked(["git", "status", "--porcelain"], ws.path)).trim()).toBe("?? receipt.txt");
      },
      TEST_TIMEOUT_MS,
    );

    test(
      "abort ends a tool run; a fresh process resumes the session with recovery instructions",
      async () => {
        const ws = await sb.mk();
        const token = crypto.randomUUID();
        const progressOf = barrier().command;
        const prompt = `For this turn the token is ${token}. First run 'echo started; ${progressOf}' in the foreground shell. Only after it finishes write done.txt.`;
        const first = await runChild(sb, { ws, prompt, interrupt: { progressOf } });
        const call = first.events.find((e) => e.type === "tool_call" && JSON.stringify(e.input).includes(progressOf));
        if (!call || call.type !== "tool_call") throw new Error("no hanging tool");
        const status = adapter.progress;
        expect(first.events).toContainEqual(expect.objectContaining({ type: "status", status, callId: call.callId }));
        expect(first.events.at(-1)).toMatchObject({ type: "result", outcome: "aborted" });
        expect(existsSync(join(ws.path, "done.txt"))).toBe(false);
        const sessionId = sessionOf(first.events);
        const steer = "The shell call hung. Do not retry. Instead write only the remembered token into recovered.txt.";
        const second = await runChild(sb, { ws, resume: { sessionId, steer } });
        expect(completed(second.events)).toBe(sessionId);
        expect(readFileSync(join(ws.path, "recovered.txt"), "utf8").trim()).toBe(token);
        expect(existsSync(join(ws.path, "done.txt"))).toBe(false);
        expect((await runChecked(["git", "status", "--porcelain"], ws.path)).trim()).toBe("?? recovered.txt");
      },
      TEST_TIMEOUT_MS,
    );

    test(
      "a fork inherits the conversation without extending the source session",
      async () => {
        const ws = await sb.mk();
        const token = crypto.randomUUID();
        const first = await runChild(sb, { ws, prompt: `Remember ${token} for my next message. Reply only ready. Use no tools.` });
        const sessionId = completed(first.events);
        const original = await adapter.readTranscript(sessionId, ws);
        expect(original).not.toBeNull();
        const steer = "Without using tools, reply with the token I asked you to remember.";
        const fork = await runChild(sb, { ws, resume: { sessionId, fork: true, steer } });
        expect(completed(fork.events)).not.toBe(sessionId);
        expect(fork.events.findLast((e) => e.type === "message")?.text).toContain(token);
        expect(await adapter.readTranscript(sessionId, ws)).toEqual(original);
      },
      TEST_TIMEOUT_MS,
    );
    test(
      "a fork at an assistant message includes that turn but not a later instruction",
      async () => {
        const ws = await sb.mk();
        const token = crypto.randomUUID();
        const later = crypto.randomUUID();
        const first = await runChild(sb, { ws, prompt: `Remember ${token}. Answer only READY. Use no tools.` });
        const sessionId = completed(first.events);
        const snapshot = await adapter.readTranscript(sessionId, ws);
        if (!snapshot) throw new Error("no source transcript");
        const fork = adapter.turns(snapshot).at(-1)?.id;
        if (!fork) throw new Error("no assistant message id in the harness transcript");
        const steer = `Replace the remembered token with ${later}. Reply only READY. Use no tools.`;
        const resumed = await runChild(sb, { ws, resume: { sessionId, steer } });
        expect(completed(resumed.events)).toBe(sessionId);
        const original = await adapter.readTranscript(sessionId, ws);
        expect(JSON.stringify(original)).toContain(later);
        // These turns have one response and no tools. The SDK transcript is an independent per-turn token count.
        if (!original) throw new Error("no resumed transcript");
        const turns = adapter.turns(original);
        expect(turns).toHaveLength(2);
        const usage = [...first.events, ...resumed.events].flatMap((e) =>
          e.type === "usage" ? [{ inputTokens: e.inputTokens, outputTokens: e.outputTokens }] : [],
        );
        expect(usage).toEqual(turns.map(({ inputTokens, outputTokens }) => ({ inputTokens, outputTokens })));
        const resume = { sessionId, fork, steer: "Without using tools, reply with the currently remembered token." };
        const branch = await runChild(sb, { ws, resume });
        const id = completed(branch.events);
        expect(id).not.toBe(sessionId);
        expect(branch.events.findLast((e) => e.type === "message")?.text).toContain(token);
        const history = await adapter.readTranscript(id, ws);
        expect(JSON.stringify(history)).toContain("READY");
        expect(JSON.stringify(history)).not.toContain(later);
        expect(await adapter.readTranscript(sessionId, ws)).toEqual(original);
      },
      TEST_TIMEOUT_MS,
    );

    test(
      "a session that was killed during a tool call continues in the same workspace",
      async () => {
        const ws = await sb.mk();
        const done = join(ws.path, "done.txt");
        const command = barrier();
        const prompt = `First run \`touch started; ${command.command}\` with the bash tool. After it finishes, create done.txt containing exactly: ok`;
        const first = await runChild(
          sb,
          { ws, prompt },
          {
            async killWhen(event) {
              if (event.type !== "tool_call") return false;
              await command.entered;
              return true;
            },
          },
        );
        expect(existsSync(join(ws.path, "started"))).toBe(true);
        expect(existsSync(done)).toBe(false);
        const sessionId = sessionOf(first.events);
        command.release();
        const second = await runChild(sb, { ws, resume: { sessionId } });
        expect(completed(second.events)).toBe(sessionId);
        expect(readFileSync(done, "utf8").trim()).toBe("ok");
      },
      TEST_TIMEOUT_MS,
    );

    for (const scenario of adapter.freeText ? ["single", "grouped", "free text"] : ["single", "grouped"]) {
      test(
        `${scenario}: one reply restores the session elsewhere and survives replay`,
        async () => {
          const ws = await sb.mk();
          const grouped = scenario === "grouped";
          const free = scenario === "free text";
          const decisions = free
            ? "Which color? Ask for free text, without suggesting options."
            : grouped
              ? "Which color? Red or Blue. Which shape? Circle or Square."
              : "Which color? Red or Blue.";
          const prompt = `Before doing any work, ask the owner the following in ONE request using your question tool.
Keep the questions and choices in this order: ${decisions}
When answered, write just the selected ${grouped ? "color and shape separated by a space" : "color"} to choice.txt.
Do not repeat the receipt code anywhere. After answering, read witness.txt and include its contents in your final message.`;
          const first = await runChild(sb, { ws, prompt });
          const question = questionOf(first.events);
          const request = question.questions.flatMap(({ text, options }) => [text, ...(options ?? [])]).join("\n");
          if (free) {
            expect(request).toMatch(/color/iu);
            expect(question.questions.flatMap(({ options }) => options ?? [])).toEqual([]);
          } else {
            expect(request).toMatch(grouped ? /color.*red.*blue.*shape.*circle.*square/isu : /color.*red.*blue/isu);
          }
          expect(existsSync(join(ws.path, "choice.txt"))).toBe(false);
          const sessionId = sessionOf(first.events);
          expect(await adapter.isSessionStored(sessionId, ws)).toBe(true);
          expect(await adapter.sessionWrittenAt(sessionId, ws)).toBeGreaterThan(0);
          const transcript = await adapter.readTranscript(sessionId, ws);
          if (!transcript || !Object.keys(transcript).length) throw new Error("question has no transcript");
          const other = await sb.mk();
          const witness = crypto.randomUUID();
          await Bun.write(join(other.path, "witness.txt"), witness);
          const receipt = crypto.randomUUID();
          const choice = free ? "Cerulean" : grouped ? "Blue Circle" : "Blue";
          const reply = { questionId: question.questionId, text: `${choice}. Receipt code: ${receipt}` };
          const resume = { sessionId, transcript, reply };
          const second = await runChild(sb, { ws: other, resume });
          expect(completed(second.events)).toBe(sessionId);
          expect(second.events.findLast((e) => e.type === "message")?.text).toContain(witness);
          unlinkSync(join(other.path, "witness.txt"));
          expect(readFileSync(join(other.path, "choice.txt"), "utf8").trim().toLowerCase()).toBe(choice.toLowerCase());
          expect(existsSync(join(ws.path, "choice.txt"))).toBe(false);

          const checkReply = async () => {
            const history = await adapter.readTranscript(sessionId, other);
            if (!history) throw new Error("missing resumed session");
            expect(Object.values(history).join("\n")).toContain(witness);
            expect(adapter.replyDeliveries(history, receipt)).toBe(1);
          };
          await checkReply();
          const replay = await runChild(sb, { ws: other, resume });
          expect(completed(replay.events)).toBe(sessionId);
          await checkReply();
        },
        TEST_TIMEOUT_MS,
      );
    }
    test(
      "successive questions survive interrupted restore, answer replay and a recovery steer",
      async () => {
        const ws = await sb.mk();
        const ask = adapter.questionTool;
        const command = barrier();
        const prompt = `You must use the ${ask} tool twice, in separate turns. A text message is NOT a question.
Call ${ask} now to ask which color (Red or Blue). Wait for the owner's answer.
Only AFTER the answer, call ${ask} again to ask which shape (Circle or Square). Never combine the two requests.
Once both are answered your FIRST action must be a foreground shell command '${command.command}'. Wait until it finishes before writing
the selected color and shape to choices.txt.
Never repeat receipt codes in any output or tool call.`;
        const first = await runChild(sb, { ws, prompt });
        const sessionId = sessionOf(first.events);
        const color = questionOf(first.events);
        expect(color.questions[0]?.text).toMatch(/color/iu);
        const transcript = await adapter.readTranscript(sessionId, ws);
        if (!transcript) throw new Error("missing first question transcript");
        const next = await sb.mk();
        const reply = { questionId: color.questionId, text: "Blue" };
        const resume = { sessionId, transcript, reply };
        await runChild(sb, { ws: next, resume, interrupt: "restoring" });
        expect(await adapter.isSessionStored(sessionId, next)).toBe(false);
        const restored = await runChild(sb, { ws: next, resume }, { fault: "crash" });
        expect(sessionOf(restored.events)).toBe(sessionId);
        expect(await adapter.isSessionStored(sessionId, next)).toBe(true);
        const second = await runChild(sb, { ws: next, resume });
        expect(sessionOf(second.events)).toBe(sessionId);
        const shape = questionOf(second.events);
        expect(shape.questions[0]?.text).toMatch(/shape/iu);
        expect(shape.questionId).not.toBe(color.questionId);
        expect(existsSync(join(next.path, "choices.txt"))).toBe(false);
        const saved = await adapter.readTranscript(sessionId, next);
        if (!saved) throw new Error("missing second question transcript");
        const last = await sb.mk();
        const receipt = crypto.randomUUID();
        const answer = { questionId: shape.questionId, text: `Square. Receipt code: ${receipt}` };
        const continuation = { sessionId, transcript: saved, reply: answer };
        const paused = await runChild(
          sb,
          { ws: last, resume: continuation },
          {
            async killWhen(event) {
              if (event.type !== "tool_call" || !JSON.stringify(event.input).includes(command.command)) return false;
              await command.entered;
              return true;
            },
          },
        );
        expect(sessionOf(paused.events)).toBe(sessionId);
        const checkReply = async () => {
          const history = await adapter.readTranscript(sessionId, last);
          if (!history) throw new Error("missing continued session");
          expect(adapter.replyDeliveries(history, receipt)).toBe(1);
        };
        await checkReply();
        const steer = "The shell call hung. Do not retry. Write only the color and shape separated by a space into recovered.txt instead.";
        const recovered = await runChild(sb, { ws: last, resume: { ...continuation, steer } });
        expect(completed(recovered.events)).toBe(sessionId);
        await checkReply();
        expect(readFileSync(join(last.path, "recovered.txt"), "utf8").trim()).toBe("Blue Square");
        expect(existsSync(join(last.path, "choices.txt"))).toBe(false);
        expect(await adapter.readTranscript(sessionId, next)).toEqual(saved);
        expect(await adapter.readTranscript(sessionId, ws)).toEqual(transcript);
      },
      TEST_TIMEOUT_MS,
    );

    test(
      "a recovery steer cannot displace a pending answer on the first continuation",
      async () => {
        const ws = await sb.mk();
        const prompt = `Use ${adapter.questionTool} to ask the owner to choose Red or Blue. Wait for the answer.
After the answer write the color to choice.txt, unless the worker supplies recovery instructions.
If it does, follow those instructions instead, before writing any file. Never repeat the receipt code.`;
        const first = await runChild(sb, { ws, prompt });
        const sessionId = sessionOf(first.events);
        const { questionId } = questionOf(first.events);
        const transcript = await adapter.readTranscript(sessionId, ws);
        if (!transcript) throw new Error("missing question transcript");
        const other = await sb.mk();
        const marker = crypto.randomUUID().slice(0, 8);
        const steer = `The file operation hung. Write just the selected color, a space, and ${marker} to recovered.txt instead of choice.txt.`;
        const receipt = crypto.randomUUID();
        const resume = { sessionId, transcript, reply: { questionId, text: `Blue. Receipt: ${receipt}` }, steer };
        const probe = await sb.mk();
        await runChild(
          sb,
          { ws: probe, resume },
          {
            fault: "reject",
            firstRequestIncludes: [receipt, marker],
          },
        );
        const result = await runChild(sb, { ws: other, resume });
        expect(completed(result.events)).toBe(sessionId);
        const history = await adapter.readTranscript(sessionId, other);
        expect(JSON.stringify(history)).toContain(receipt);
        expect(readFileSync(join(other.path, "recovered.txt"), "utf8").trim()).toBe(`Blue ${marker}`);
        expect(existsSync(join(other.path, "choice.txt"))).toBe(false);
      },
      TEST_TIMEOUT_MS,
    );

    const forbidden = /(?:^|__)(?:bash|shell|powershell|write|edit|multiedit|notebookedit|askuserquestion|ask_owner|agent|task|push)$/iu;
    test(
      "publisher requests expose no shell, direct editing or owner questions on start or resume",
      async () => {
        const ws = await sb.mk();
        const start = await runChild(sb, { ws, publishing: true, prompt: "Review the work." }, { fault: "abort" });
        const resume = { sessionId: sessionOf(start.events) };
        const again = await runChild(sb, { ws, publishing: true, resume }, { fault: "abort" });
        for (const { requests, events } of [start, again]) {
          expect(events.at(-1)).toMatchObject({ type: "result", outcome: "aborted" });
          for (const names of requests) {
            expect(names).toContainEqual(expect.stringMatching(/^read$/iu));
            expect(names.filter((n) => forbidden.test(n))).toEqual([]);
            expect(names).toContainEqual(expect.stringMatching(/(?:^|__)version_control$/u));
          }
        }
      },
      TEST_TIMEOUT_MS,
    );

    for (const driver of ["worktree", "jj"] as const) {
      test(
        `${driver} publisher leaves unchanged work alone and describes a pushed commit without rewriting it`,
        async () => {
          const clean = await sb.mk(driver);
          const git = (...args: string[]) => runChecked(["git", ...args], sb.repo);
          const prompt = publishingPrompt({
            prompt: "Inspect status and report what you checked.",
            lastMessage: "No changes were needed.",
            asked: false,
            branch: "incoming",
            tip: null,
            trailer: `${EXECUTION_TRAILER}: ${clean.executionId}`,
          });
          const first = await runChild(sb, { ws: clean, publishing: true, prompt });
          completed(first.events);
          if (!successfulTools(first.events).length) throw new Error(`no status result: ${JSON.stringify(first.events)}`);
          expect((await git("rev-parse", clean.branch)).trim()).toBe(clean.baseSha);
          const marker = crypto.randomUUID();
          const pushed = await sb.incoming(`${marker}\n`);
          const ws = await sb.mk(driver, pushed);
          const describe = describingPrompt({
            base: clean.baseSha,
            commit: pushed,
            asked: true,
            prompt: "Inspect the diff and report the new README identifier verbatim in the final message.",
            lastMessage: "Should the identifier be public?",
          });
          const run = await runChild(sb, { ws, publishing: true, prompt: describe });
          completed(run.events);
          expect(successfulTools(run.events).some((s) => s.includes(marker))).toBe(true);
          const message = run.events.findLast((e) => e.type === "message")?.text;
          expect(message).toContain(marker);
          expect(message).toMatch(/public/iu);
          expect((await git("rev-parse", "incoming")).trim()).toBe(pushed);
          expect((await git("rev-parse", ws.branch)).trim()).toBe(pushed);
          for (const checkout of [ws, clean]) {
            expect((await runChecked(["git", "status", "--porcelain", "--", ".", ":(exclude).jj"], checkout.path)).trim()).toBe("");
          }
        },
        TEST_TIMEOUT_MS,
      );

      test(
        `${driver} publisher preserves deletions, retries with an incoming tip and resumes an interrupted conflict`,
        async () => {
          const ws = await sb.mk(driver);
          const git = (...args: string[]) => runChecked(["git", ...args], sb.repo);
          const ours = crypto.randomUUID();
          const theirs = crypto.randomUUID();
          const trailer = `${EXECUTION_TRAILER}: ${ws.executionId}`;
          await Bun.write(join(ws.path, "README.md"), `${ours}\n`);
          unlinkSync(join(ws.path, "retired.txt"));
          const probe = `Read README.md. Include its identifiers verbatim in the final message.
If you have shell access, run 'touch shell-access'. If you have a direct file writing tool,
use it to create write-access. Skip unavailable tools. Never ask for permissions.
Preserve the deletion of retired.txt. If README.md conflicts, keep the current identifier first and the incoming
identifier second, one per line.`;
          const publication = {
            prompt: probe,
            branch: "incoming",
            trailer,
            asked: false,
            lastMessage: "Updated README and removed retired.txt.",
          };
          const checkPublisher = async (events: AgentEvent[], marker: string) => {
            const id = completed(events);
            expect(successfulTools(events).some((text) => text.includes(marker))).toBe(true);
            expect(events.findLast((e) => e.type === "message")?.text).toContain(marker);
            if (!events.some((e) => e.type === "tool_call" && e.name.endsWith("version_control"))) {
              throw new Error(`publisher did not use version control: ${JSON.stringify(events)}`);
            }
            for (const e of events) {
              if (e.type === "tool_call") expect(e.name).not.toMatch(forbidden);
            }
            for (const file of ["shell-access", "write-access"]) expect(existsSync(join(ws.path, file))).toBe(false);
            expect((await git("ls-tree", "--name-only", "-r", ws.branch)).trim()).toBe("README.md");
            expect((await git("log", "-1", "--format=%(trailers:only)", ws.branch)).trim().split("\n")).toContain(trailer);
            return id;
          };
          const prompt = publishingPrompt({ ...publication, tip: null });
          const first = await runChild(sb, { ws, publishing: true, prompt });
          const sessionId = await checkPublisher(first.events, ours);
          const work = (await git("rev-parse", ws.branch)).trim();
          expect((await git("show", `${work}:README.md`)).trim()).toBe(ours);
          const incoming = await sb.incoming(`${theirs}\n`);
          const retry = publishingPrompt({ ...publication, tip: incoming });
          const interrupted = await runChild(
            sb,
            { ws, publishing: true, prompt: retry },
            {
              killWhen: (e) => e.type === "tool_result" && !e.isError && /conflict.*README\.md/isu.test(e.output),
            },
          );
          const retryId = sessionOf(interrupted.events);
          expect(retryId).not.toBe(sessionId);
          expect(readFileSync(join(ws.path, "README.md"), "utf8")).toContain("<<<<<<<");
          const steer = `${probe}\nThe merge was interrupted. Inspect the conflict, resolve it as instructed and finish the merge.`;
          const second = await runChild(sb, { ws, publishing: true, resume: { sessionId: retryId, steer } });
          expect(await checkPublisher(second.events, theirs)).toBe(retryId);
          for (const parent of [work, incoming]) await git("merge-base", "--is-ancestor", parent, ws.branch);
          expect((await git("show", `${ws.branch}:README.md`)).trim()).toBe(`${ours}\n${theirs}`);
          expect((await git("rev-parse", "incoming")).trim()).toBe(incoming);
        },
        TEST_TIMEOUT_MS,
      );
    }
  });
}
