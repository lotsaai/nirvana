import { Console } from "node:console";
import { writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { createInterface } from "node:readline";
import { agentSessionId, createAgent, questionId, sessionDirectory } from "@nirvana/agents";
import type { AgentAdapter, AgentEvent as SdkEvent, AgentOptions, TranscriptInput } from "@nirvana/agents";
import { nativeFiles } from "@nirvana/agents/native";
import { encodeDef, parseAgentCommand, parseDef } from "@nirvana/wire";
import type { AgentEvent } from "@nirvana/wire";
import type { Workspace } from "@nirvana/workspace";
import { rememberSession, stagedFiles } from "./sdk-sessions.ts";
import { workspaceHub } from "./workspace.ts";

const writeEvent = process.stdout.write.bind(process.stdout);
// Stdout belongs to the protocol, including when an SDK or Pi extension logs.
Object.assign(process.stdout, { write: process.stderr.write.bind(process.stderr) });
Object.assign(globalThis, { console: new Console(process.stderr) });

async function emit(event: AgentEvent): Promise<void> {
  const line = `${encodeDef("AgentEvent", event)}\n`;
  const { promise, resolve, reject } = Promise.withResolvers<null>();
  writeEvent(line, (error) => (error ? reject(error) : resolve(null)));
  await promise;
}

function normalize(event: SdkEvent): AgentEvent | undefined {
  switch (event.type) {
    case "status":
      if (event.status === "session_started") return { type: "status", status: event.status, session_id: event.sessionId };
      if (event.status === "tool_running") return { type: "status", status: event.status, call_id: event.callId, seconds: event.seconds };
      if (event.status === "tool_output") return { type: "status", status: event.status, call_id: event.callId };
      return undefined;
    case "message":
      return event;
    case "tool_call":
      return { type: "tool_call", call_id: event.callId, name: event.name, input: event.input };
    case "tool_result":
      return { type: "tool_result", call_id: event.callId, output: event.output };
    case "usage":
      return {
        type: "usage",
        input_tokens: event.inputTokens,
        output_tokens: event.outputTokens,
        ...(event.costUsd === undefined ? {} : { cost_usd: event.costUsd }),
      };
    case "question":
      return { type: "question", question_id: event.questionId, questions: event.questions };
    case "result":
      return event.outcome === "failed"
        ? { type: "result", outcome: "error", error: event.summary || "the harness failed" }
        : { type: "result", outcome: event.outcome, summary: event.summary };
  }
}

async function controls(lines: AsyncIterator<string>, adapter: AgentAdapter): Promise<void> {
  for (;;) {
    const line = await lines.next();
    if (line.done) return adapter.abort();
    const command = parseAgentCommand(line.value);
    if (command.type === "abort") return adapter.abort();
    if (command.type === "steer") await adapter.steer(command.message);
    else throw new Error("the harness already has a run");
  }
}

async function run(lines: AsyncIterator<string>): Promise<void> {
  const first = await lines.next();
  if (first.done) throw new Error("no run command");
  const spec = parseAgentCommand(first.value);
  if (spec.type !== "run") throw new Error("expected a run command first");
  const { agent, execution_id: execution, session_dir: staged } = spec;
  if (agent !== "claude" && agent !== "pi") throw new Error(`unrecognized harness: ${agent}`);
  const meta = parseDef("WorkspaceMeta", process.argv[2] ?? "");
  if (meta.path !== spec.workspace || execution !== process.env.NIRVANA_EXECUTION_ID) throw new Error("run does not match its workspace");
  if (spec.role === "publishing" && meta.branch !== spec.branch) throw new Error("publishing branch does not match its workspace");
  process.chdir(meta.path);
  const common = { ...meta, executionId: execution };
  const workspace: Workspace =
    meta.driver === "worktree"
      ? { ...common, driver: "worktree" }
      : { ...common, driver: "jj", hubPath: workspaceHub(meta.path), workspaceName: basename(meta.path) };
  const env: Record<string, string> = { NIRVANA_EXECUTION_ID: execution };
  if (agent === "claude") env.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC = "1";
  const options: AgentOptions = {
    env,
    sessionDir: `${staged}.pi`,
    ...(spec.role === "publishing"
      ? { publishing: true, workExecution: spec.work_execution_id }
      : {
          ...(spec.model === undefined ? {} : { model: spec.model }),
          ...(spec.thinking_effort === undefined ? {} : { thinkingEffort: spec.thinking_effort }),
        }),
  };
  const adapter = createAgent(agent, options);
  if (process.argv[3] === "steer") {
    const line = await lines.next();
    if (line.done) throw new Error("no recovery steer");
    const command = parseAgentCommand(line.value);
    if (command.type !== "steer") throw new Error("expected the recovery steer");
    await adapter.steer(command.message);
  }
  if (spec.reply) await adapter.answer(questionId(spec.reply.question_id), spec.reply.text);
  const directory = sessionDirectory(agent, workspace, options);
  let events: AsyncIterable<SdkEvent>;
  if (spec.mode === "resume") {
    const session = agentSessionId(spec.session_id);
    const native = await nativeFiles({ agent, directory, session }).next();
    let restored: TranscriptInput | undefined;
    if (native.done) {
      const entries: [string, Uint8Array][] = [];
      for await (const name of stagedFiles(staged)) {
        entries.push([name.replaceAll("\\", "/"), await Bun.file(join(staged, name)).bytes()]);
      }
      if (!entries.length) throw new Error(`${agent} session ${session} is missing`);
      restored = Object.fromEntries(entries);
    }
    events = adapter.resume(session, workspace, restored);
  } else {
    events = adapter.start({ prompt: spec.prompt }, workspace);
  }
  const report = async (): Promise<void> => {
    let lastOutput = 0;
    for await (const event of events) {
      if (event.type === "status" && event.status === "session_started") {
        rememberSession(staged, { agent, directory, session: event.sessionId });
      } else if (event.type === "status" && event.status === "output" && Date.now() - lastOutput >= 250) {
        lastOutput = Date.now();
        writeFileSync(`${staged}.output`, "");
      }
      if (event.type === "question" && spec.role === "publishing") throw new Error("a publishing agent cannot ask a question");
      const normalized = normalize(event);
      if (normalized) await emit(normalized);
    }
  };
  // An abort controls the run, but the resulting event still goes to stdout.
  const badControl = Promise.withResolvers<never>();
  void controls(lines, adapter).catch(badControl.reject);
  await Promise.race([report(), badControl.promise]);
}

const input = createInterface({ input: process.stdin, crlfDelay: Infinity });
try {
  await run(input[Symbol.asyncIterator]());
} catch (error) {
  const message = error instanceof Error ? error.message || error.name : String(error);
  await emit({ type: "result", outcome: "error", error: message || "the SDK child failed" });
} finally {
  input.close();
}
process.exit(0);
