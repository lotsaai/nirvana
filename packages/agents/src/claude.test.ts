import { afterEach, beforeEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  getSessionMessages,
  type HookCallback,
  type Options,
  type PreToolUseHookInput,
  type SDKMessage,
  type SDKUserMessage,
} from "@anthropic-ai/claude-agent-sdk";
import type { Workspace } from "@nirvana/workspace";
import { createClaudeAdapter } from "./claude.ts";
import { SDK_ENV } from "./native.ts";
import { isSessionStored, readTranscript, sessionWrittenAt } from "./index.ts";
import type { AgentEvent, AgentSessionId, QuestionId } from "./types.ts";
import { brand } from "../test/helpers.ts";

// The SDK is replaced by recordings of real runs (test/fixtures).

type QueryArgs = { prompt: AsyncIterable<SDKUserMessage>; options: Options };
const fixture = (name: string): Promise<SDKMessage[]> => Bun.file(join(import.meta.dir, "../test/fixtures", `claude-${name}.json`)).json();
const QUESTION_ID = brand<QuestionId>("toolu_01C3JCX9dBM49CL61ZdUH9EU");
const SESSION = brand<AgentSessionId>("8b84d6f7-f25b-4adf-b87e-c9fccda92f48");

let dir: string;
let ws: Workspace;
let env: Record<string, string>;
const workspace = (name: string): Workspace => {
  const path = join(dir, name);
  mkdirSync(path);
  return {
    driver: "worktree",
    executionId: brand(name),
    path,
    branch: brand(`agent/${name}`),
    repoPath: dir,
    baseSha: brand("0".repeat(40)),
  };
};
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "claude-test-"));
  env = { CLAUDE_CONFIG_DIR: join(dir, "config") };
  ws = workspace("e1");
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const sessionFile = (w: Workspace, id = SESSION) => join(dir, "config/projects", w.path.replaceAll(/[^a-zA-Z0-9]/gu, "-"), `${id}.jsonl`);
const writeSession = (w: Workspace, text: string) => {
  mkdirSync(dirname(sessionFile(w)), { recursive: true });
  writeFileSync(sessionFile(w), text);
};

async function collect(events: AsyncIterable<AgentEvent>): Promise<AgentEvent[]> {
  const out: AgentEvent[] = [];
  for await (const e of events) out.push(e);
  return out;
}

/** Replays messages and records the options and the user messages of the run. */
function recording(messages: SDKMessage[]) {
  const seen: { options?: Options; prompts: string[] } = { prompts: [] };
  const queryFn = ({ prompt, options }: QueryArgs) => {
    seen.options = options;
    void (async () => {
      for await (const m of prompt) seen.prompts.push(String(m.message.content));
    })();
    return (async function* () {
      yield* messages;
    })();
  };
  return { seen, queryFn };
}

const hookOf = (o: Options | undefined): HookCallback => {
  const hook = o?.hooks?.PreToolUse?.[0]?.hooks[0];
  if (!hook) throw new Error("no PreToolUse hook");
  return hook;
};
const ask = (o: Options | undefined, id: string, questions: object[]) =>
  hookOf(o)({ hook_event_name: "PreToolUse", tool_name: "AskUserQuestion", tool_input: { questions } } as PreToolUseHookInput, id, {
    signal: new AbortController().signal,
  });

test("a session is where the SDK looks for it, also when the path of the workspace is long", async () => {
  const before = process.env.CLAUDE_CONFIG_DIR;
  process.env.CLAUDE_CONFIG_DIR = join(dir, "config");
  try {
    for (const name of ["ünï 🙂", `long/${"x".repeat(150)}/${"y".repeat(100)}`]) {
      const path = join(dir, name);
      mkdirSync(path, { recursive: true });
      const entry = {
        type: "user",
        uuid: crypto.randomUUID(),
        parentUuid: null,
        sessionId: SESSION,
        timestamp: "2025-01-01T00:00:00Z",
        cwd: path,
        message: { role: "user", content: "hello" },
      };
      const { queryFn } = recording(await fixture("answer-resume"));
      const transcript = { [`${SESSION}.jsonl`]: `${JSON.stringify(entry)}\n` };
      await collect(createClaudeAdapter({ queryFn, env }).resume(SESSION, { ...ws, path }, transcript));
      expect(await getSessionMessages(SESSION, { dir: path })).toHaveLength(1);
    }
  } finally {
    if (before === undefined) delete process.env.CLAUDE_CONFIG_DIR;
    else process.env.CLAUDE_CONFIG_DIR = before;
  }
});

test("a run gives the session id, the tool call and its result, the usage and last the result", async () => {
  const { seen, queryFn } = recording(await fixture("tool-completion"));
  const events = await collect(
    createClaudeAdapter({ queryFn, env, oauthToken: "tok", appendSystemPrompt: "BE BRIEF" }).start({ prompt: "do it" }, ws),
  );
  expect(events[0]).toMatchObject({ type: "status", status: "session_started", sessionId: "3a18ae41-5321-479c-8c1d-dc8bb54dc2a4" });
  const call = events.find((e) => e.type === "tool_call");
  const result = events.find((e) => e.type === "tool_result");
  expect(call?.name).toBe("Bash");
  expect<object | undefined>(call?.input).toEqual({ command: "bash probe.sh", description: "Run probe.sh script" });
  expect(call?.callId).toBeString();
  expect<string | undefined>(result?.callId).toBe(call?.callId);
  expect(events.filter((e) => e.type === "usage")).toHaveLength(1);
  expect(events.at(-1)).toMatchObject({ type: "result", outcome: "completed" });
  expect(seen.prompts).toEqual(["do it"]);
  expect(seen.options).toMatchObject({ cwd: ws.path, systemPrompt: { append: expect.stringMatching(/do not commit[^]*BE BRIEF$/u) } });
  expect(seen.options?.env).toMatchObject({ CLAUDE_CODE_OAUTH_TOKEN: "tok", ...env });
});

test.each(["init", "assistant"])("Claude refuses an explicit model substitution reported by %s", async (source) => {
  const model = "anthropic/requested";
  const substituted = "claude-haiku-5-5";
  const messages = (await fixture("tool-completion")).map((m) => {
    if (m.type === "system" && m.subtype === "init") return { ...m, model: source === "init" ? substituted : model };
    if (m.type === "assistant") return { ...m, message: { ...m.message, model: source === "assistant" ? substituted : model } };
    return m;
  });
  const { queryFn } = recording(messages);
  const events = await collect(createClaudeAdapter({ queryFn, env, model }).start({ prompt: "x" }, ws));
  expect(events.some((event) => event.type === "tool_call")).toBe(false);
  expect(events.at(-1)).toEqual({
    type: "result",
    outcome: "failed",
    summary: `claude model "${model}": SDK reported model "${substituted}" instead`,
  });
});

test("Claude accepts a matching OpenRouter model despite the stderr notice", async () => {
  const model = "~deepseek/deepseek-flash-latest";
  const messages = (await fixture("tool-completion")).map((m) => {
    if (m.type === "system" && m.subtype === "init") return { ...m, model };
    if (m.type === "assistant") return { ...m, message: { ...m.message, model } };
    return m;
  });
  const queryFn = async function* (args: QueryArgs) {
    expect(args.options.model).toBe(model);
    args.options.stderr?.(`[claude-code:unrecognized_model] ${JSON.stringify({ model, query_source: "sdk" })}\n`);
    yield* recording(messages).queryFn(args);
  };
  expect((await collect(createClaudeAdapter({ queryFn, env, model }).start({ prompt: "x" }, ws))).at(-1)).toMatchObject({
    outcome: "completed",
  });
});

test.each([
  ["sonnet", "claude-sonnet-4-6", "claude-sonnet-4-6-20260301"],
  ["sonnet[1m]", "claude-sonnet-4-6[1m]", "claude-sonnet-4-6"],
  ["sonnet[2m]", "claude-sonnet-4-6[2m]", "claude-sonnet-4-6"],
  ["claude-sonnet-4-6[1M]", "claude-sonnet-4-6[1m]", "claude-sonnet-4-6"],
  ["Claude-Sonnet-4-6", "claude-sonnet-4-6", "claude-sonnet-4-6-20260301"],
  ["opusplan", "claude-opus-4-6", "claude-sonnet-4-6"],
  ["claude-sonnet-4-6", "claude-sonnet-4-6", "claude-sonnet-4-6-20260301"],
] as const)("Claude accepts alias or canonical model %s resolved to %s and %s", async (model, initModel, turnModel) => {
  const messages = (await fixture("tool-completion")).map((m) => {
    if (m.type === "system" && m.subtype === "init") return { ...m, model: initModel };
    if (m.type === "assistant") return { ...m, message: { ...m.message, model: turnModel } };
    return m;
  });
  const events = await collect(createClaudeAdapter({ queryFn: recording(messages).queryFn, env, model }).start({ prompt: "x" }, ws));
  expect(events.at(-1)).toMatchObject({ outcome: "completed" });
});

test.each([
  ["sonnet", "claude-haiku-5-5", "claude-haiku-5-5"],
  ["sonnet[1m]", "claude-sonnet-4-6", "claude-sonnet-4-6"],
  ["sonnet[1m]", "claude-sonnet-4-6[2m]", "claude-sonnet-4-6"],
] as const)("Claude rejects mismatched family or dropped context tag for %s (%s)", async (model, initModel, turnModel) => {
  const messages = (await fixture("tool-completion")).map((m) => {
    if (m.type === "system" && m.subtype === "init") return { ...m, model: initModel };
    if (m.type === "assistant") return { ...m, message: { ...m.message, model: turnModel } };
    return m;
  });
  const events = await collect(createClaudeAdapter({ queryFn: recording(messages).queryFn, env, model }).start({ prompt: "x" }, ws));
  expect(events.at(-1)).toMatchObject({ outcome: "failed", summary: expect.stringContaining("SDK reported model") });
});

test("Claude forwards default model overrides from process env", async () => {
  expect(SDK_ENV.claude).toEqual(
    expect.arrayContaining([
      "ANTHROPIC_DEFAULT_SONNET_MODEL",
      "ANTHROPIC_DEFAULT_OPUS_MODEL",
      "ANTHROPIC_DEFAULT_HAIKU_MODEL",
      "ANTHROPIC_DEFAULT_FABLE_MODEL",
      "CLAUDE_CODE_SUBAGENT_MODEL",
    ]),
  );
  const customModel = "openrouter/anthropic/claude-sonnet-custom";
  const messages = (await fixture("tool-completion")).map((m) => {
    if (m.type === "system" && m.subtype === "init") return { ...m, model: customModel };
    if (m.type === "assistant") return { ...m, message: { ...m.message, model: customModel } };
    return m;
  });
  const events = await collect(
    createClaudeAdapter({
      queryFn: recording(messages).queryFn,
      env: { ...env, ANTHROPIC_DEFAULT_SONNET_MODEL: customModel },
      model: "sonnet",
    }).start({ prompt: "x" }, ws),
  );
  expect(events.at(-1)).toMatchObject({ outcome: "completed" });
});

test("Claude preserves provider errors carried by a synthetic assistant message", async () => {
  const model = "~deepseek/deepseek-flash-latest";
  const messages = (await fixture("tool-completion")).map((m): SDKMessage => {
    if (m.type === "system" && m.subtype === "init") return { ...m, model };
    if (m.type === "assistant") {
      return { ...m, error: "invalid_request" as const, message: { ...m.message, model: "<synthetic>", content: [] } };
    }
    if (m.type === "result" && m.subtype === "success") return { ...m, is_error: true, result: "contract rejection" };
    return m;
  });
  const events = await collect(createClaudeAdapter({ queryFn: recording(messages).queryFn, env, model }).start({ prompt: "x" }, ws));
  expect(events.at(-1)).toMatchObject({ outcome: "failed", summary: expect.stringContaining("contract rejection") });
});

test.each([{ input: { bad: NaN } }, { input: ["array"] }, { input: "scalar" }, { input: null }])(
  "Claude does not emit malformed SDK tool input %j",
  async ({ input }) => {
    const messages = (await fixture("tool-completion")).map((m) =>
      m.type === "assistant"
        ? { ...m, message: { ...m.message, content: m.message.content.map((b) => (b.type === "tool_use" ? { ...b, input } : b)) } }
        : m,
    );
    const events = await collect(createClaudeAdapter({ queryFn: recording(messages).queryFn, env }).start({ prompt: "x" }, ws));
    expect(events.some((event) => event.type === "tool_call")).toBe(false);
    expect(events.at(-1)).toMatchObject({ outcome: "failed", summary: expect.stringContaining("SDK tool input must be a JSON object") });
  },
);

test("Claude preserves nested JSON and own keys in tool input", async () => {
  const input: object = JSON.parse('{"__proto__":{"nested":[true,null,3,{"text":"ok"}]}}');
  const messages = (await fixture("tool-completion")).map((m) =>
    m.type === "assistant"
      ? { ...m, message: { ...m.message, content: m.message.content.map((b) => (b.type === "tool_use" ? { ...b, input } : b)) } }
      : m,
  );
  const events = await collect(createClaudeAdapter({ queryFn: recording(messages).queryFn, env }).start({ prompt: "x" }, ws));
  expect(JSON.stringify(events.find((event) => event.type === "tool_call")?.input)).toBe(
    '{"__proto__":{"nested":[true,null,3,{"text":"ok"}]}}',
  );
});

test("the environment of this process does not reach the agent", async () => {
  process.env.NIRVANA_WORKER_TOKEN = "s3cret";
  try {
    const { seen, queryFn } = recording(await fixture("tool-completion"));
    await collect(createClaudeAdapter({ queryFn, env }).start({ prompt: "x" }, ws));
    expect(JSON.stringify(seen.options?.env)).not.toContain("s3cret");
  } finally {
    delete process.env.NIRVANA_WORKER_TOKEN;
  }
});

test("a question is deferred and ends the run", async () => {
  const { seen, queryFn } = recording(await fixture("deferred-question"));
  const events = await collect(createClaudeAdapter({ queryFn, env }).start({ prompt: "x" }, ws));
  expect(events.at(-1)).toEqual({
    type: "question",
    questionId: QUESTION_ID,
    questions: [
      {
        text: "Which color should I write to color.txt?",
        options: ["Red: Write 'Red' to color.txt", "Blue: Write 'Blue' to color.txt"],
      },
    ],
  });
  expect(await ask(seen.options, QUESTION_ID, [{ question: "q" }])).toMatchObject({ hookSpecificOutput: { permissionDecision: "defer" } });
});

test("a request with several questions is one question, with every option in order, and its reply answers all", async () => {
  const questions = [
    { question: "Which branch?", options: [{ label: "main", description: "Development" }, { label: "release" }] },
    { question: "Which region?", options: [{ label: "east" }, { label: "west" }] },
  ];
  const deferred = (await fixture("deferred-question")).map((m) =>
    m.type === "result"
      ? ({ ...m, deferred_tool_use: { id: QUESTION_ID, name: "AskUserQuestion", input: { questions } } } as SDKMessage)
      : m,
  );
  const { seen, queryFn } = recording(deferred);
  const adapter = createClaudeAdapter({ queryFn, env });
  await adapter.answer(QUESTION_ID, "release, in the east");
  expect((await collect(adapter.start({ prompt: "x" }, ws))).at(-1)).toEqual({
    type: "question",
    questionId: QUESTION_ID,
    questions: [
      { text: "Which branch?", options: ["main: Development", "release"] },
      { text: "Which region?", options: ["east", "west"] },
    ],
  });
  expect(await ask(seen.options, "another", questions)).toMatchObject({ hookSpecificOutput: { permissionDecision: "defer" } });
  const answers = { "Which branch?": "release, in the east", "Which region?": "release, in the east" };
  expect(await ask(seen.options, QUESTION_ID, questions)).toMatchObject({
    hookSpecificOutput: { permissionDecision: "allow", updatedInput: { answers } },
  });
  expect(await ask(seen.options, "t", [])).toMatchObject({ hookSpecificOutput: { permissionDecision: "deny" } });
});

test.each([
  [{ label: { value: "Blue" } }, "label"],
  [{ label: "Blue", description: { text: "Use blue" } }, "description"],
])("Claude rejects a malformed question option %j", async (option, field) => {
  const messages = (await fixture("deferred-question")).map((m) =>
    m.type === "result" && m.subtype === "success"
      ? {
          ...m,
          deferred_tool_use: {
            id: QUESTION_ID,
            name: "AskUserQuestion",
            input: { questions: [{ question: "Which?", options: [option] }] },
          },
        }
      : m,
  );
  const events = await collect(createClaudeAdapter({ queryFn: recording(messages).queryFn, env }).start({ prompt: "x" }, ws));
  expect(events.at(-1)).toMatchObject({ outcome: "failed", summary: expect.stringContaining(`question option ${field}`) });
});

test("Claude's SDK receives inherited transport and OS settings but no unrelated credentials", async () => {
  const inherited = {
    HTTP_PROXY: "http://proxy.invalid:8080",
    HTTPS_PROXY: "http://proxy.invalid:8443",
    NO_PROXY: "localhost",
    SSL_CERT_FILE: join(dir, "ca.pem"),
    NODE_EXTRA_CA_CERTS: join(dir, "extra-ca.pem"),
    SYSTEMROOT: join(dir, "windows"),
    USERPROFILE: join(dir, "profile"),
    COMSPEC: join(dir, "cmd.exe"),
    ANTHROPIC_AUTH_TOKEN: "gateway-test-token",
    CLAUDE_CODE_OAUTH_TOKEN: "claude-test-token",
  };
  const ambient = { ...inherited, NIRVANA_WORKER_TOKEN: "worker-test-token", PI_CODING_AGENT_DIR: join(dir, "pi") };
  const before = Object.entries(ambient).map(([key]) => [key, process.env[key]] as const);
  Object.assign(process.env, ambient);
  try {
    const { seen, queryFn } = recording(await fixture("tool-completion"));
    await collect(createClaudeAdapter({ queryFn, env }).start({ prompt: "x" }, ws));
    expect(seen.options?.env).toMatchObject({ ...inherited, ...env });
    expect(seen.options?.env).not.toHaveProperty("NIRVANA_WORKER_TOKEN");
    expect(seen.options?.env).not.toHaveProperty("PI_CODING_AGENT_DIR");
  } finally {
    for (const [key, value] of before) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
});

test("the publishing agent has only read-only tools and version control, also when it is resumed", async () => {
  for (const start of [true, false]) {
    const { seen, queryFn } = recording(await fixture("tool-completion"));
    const adapter = createClaudeAdapter({ queryFn, env, publishing: true, workExecution: ws.executionId });
    await collect(start ? adapter.start({ prompt: "x" }, ws) : adapter.resume(SESSION, ws));
    expect(seen.options).toMatchObject({ tools: ["Read", "Grep", "Glob"], strictMcpConfig: true, env: { ENABLE_TOOL_SEARCH: "false" } });
    expect(seen.options?.settingSources).toEqual([]); // the hooks of the user and the project are in their settings
    expect(Object.keys(seen.options?.mcpServers ?? {})).toEqual(["nirvana"]);
    expect(seen.options?.allowedTools?.filter((name) => name.startsWith("mcp__"))).toEqual(["mcp__nirvana__version_control"]);
  }
});

test("a reply continues the session in another workspace from the transcript", async () => {
  writeSession(ws, '{"type":"user"}\n');
  const subagent = join(dirname(sessionFile(ws)), SESSION, "subagents", "a.jsonl");
  mkdirSync(dirname(subagent), { recursive: true });
  writeFileSync(subagent, "sub\n");
  utimesSync(sessionFile(ws), 1, 1);
  utimesSync(subagent, 2, 2);
  expect(await isSessionStored("claude", SESSION, ws, { env })).toBe(true);
  expect(await sessionWrittenAt("claude", SESSION, ws, { env })).toBe(2000);
  const transcript = await readTranscript("claude", SESSION, ws, { env });
  if (!transcript) throw new Error("no transcript");
  expect(Object.keys(transcript).sort()).toEqual([`${SESSION}.jsonl`, `${SESSION}/subagents/a.jsonl`]);

  const other = workspace("e2");
  const { seen, queryFn } = recording(await fixture("answer-resume"));
  const adapter = createClaudeAdapter({ queryFn, env });
  const events = adapter.resume(SESSION, other, transcript);
  await adapter.answer(QUESTION_ID, "Blue");
  expect((await collect(events)).at(-1)).toMatchObject({ type: "result", outcome: "completed" });
  expect(seen.options?.resume).toBe(SESSION);
  expect(seen.prompts).toEqual([]); // the deferred call is the input
  expect(readFileSync(sessionFile(other), "utf8")).toBe('{"type":"user"}\n');
  expect(await ask(seen.options, QUESTION_ID, [{ question: "Which?" }])).toMatchObject({
    hookSpecificOutput: { permissionDecision: "allow", updatedInput: { answers: { "Which?": "Blue" } } },
  });
  expect(await ask(seen.options, "another", [{ question: "Which?" }])).toMatchObject({
    hookSpecificOutput: { permissionDecision: "defer" },
  });
});

test("recovery instructions accompany a deferred answer without becoming part of the selection", async () => {
  const { seen, queryFn } = recording(await fixture("answer-resume"));
  const adapter = createClaudeAdapter({ queryFn, env });
  const events = adapter.resume(SESSION, ws);
  await adapter.answer(QUESTION_ID, "Blue");
  await adapter.steer("Do not repeat the command");
  await collect(events);
  expect(seen.prompts).toEqual([]);
  expect(await ask(seen.options, QUESTION_ID, [{ question: "Which?" }])).toMatchObject({
    hookSpecificOutput: {
      updatedInput: { answers: { "Which?": "Blue" } },
      additionalContext: expect.stringContaining("Do not repeat the command"),
    },
  });
});

test("a session that already has the reply continues without it, and the transcript does not replace it", async () => {
  const progress = `${JSON.stringify({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: QUESTION_ID }] } })}\n`;
  writeSession(ws, progress);
  const { seen, queryFn } = recording(await fixture("answer-resume"));
  const adapter = createClaudeAdapter({ queryFn, env });
  const events = adapter.resume(SESSION, ws, { [`${SESSION}.jsonl`]: "old\n" });
  await adapter.answer(QUESTION_ID, "Blue");
  await collect(events);
  expect(readFileSync(sessionFile(ws), "utf8")).toBe(progress);
  expect(seen.prompts).toHaveLength(1);
  expect(seen.prompts[0]).toContain("interrupted");
});

test("a transcript cannot write outside the session directory", async () => {
  const { queryFn } = recording([]);
  const events = await collect(
    createClaudeAdapter({ queryFn, env }).resume(SESSION, ws, { [`${SESSION}.jsonl`]: "x", "../../escaped": "x" }),
  );
  expect(events.at(-1)).toMatchObject({ type: "result", outcome: "failed" });
  expect(existsSync(join(dir, "config/escaped"))).toBe(false);
});

test("a steer before a resume is the message that the session continues with", async () => {
  writeSession(ws, "{}\n");
  const { seen, queryFn } = recording(await fixture("answer-resume"));
  const adapter = createClaudeAdapter({ queryFn, env });
  const events = adapter.resume(SESSION, ws);
  await adapter.steer("the command hung");
  await collect(events);
  expect(seen.prompts).toEqual(["the command hung"]);
  expect(adapter.steer("late")).rejects.toThrow(/ended/u);
});

test("statuses tell a tool that is running from one that has output", async () => {
  const base = await fixture("tool-completion");
  const extra = [
    { type: "tool_progress", tool_use_id: "t", tool_name: "Bash", parent_tool_use_id: null, elapsed_time_seconds: 30, session_id: "s" },
    { type: "assistant", parent_tool_use_id: "task", message: { content: [{ type: "text", text: "inner" }] }, session_id: "s" },
    { type: "system", subtype: "api_retry", attempt: 2, error_status: 429, error: "rate_limit", session_id: "s" },
  ] as SDKMessage[];
  const events = await collect(createClaudeAdapter({ queryFn: recording([...extra, ...base]).queryFn, env }).start({ prompt: "x" }, ws));
  expect(events.filter((e) => e.type === "status").slice(1, 4)).toEqual([
    { type: "status", status: "tool_running", callId: brand("t"), seconds: 30 },
    { type: "status", status: "tool_output", callId: brand("task") },
    { type: "status", status: "retrying", attempt: 2, message: "HTTP 429: rate_limit" },
  ]);
  expect(events).not.toContainEqual({ type: "message", text: "inner" });
});

test("abort ends a run that hangs", async () => {
  const messages = await fixture("tool-completion");
  const adapter = createClaudeAdapter({
    env,
    queryFn: async function* () {
      yield* messages.slice(0, 2);
      await new Promise(() => {});
    },
  });
  const events: AgentEvent[] = [];
  for await (const e of adapter.start({ prompt: "x" }, ws)) {
    events.push(e);
    if (e.type === "tool_call" || events.length === 1) await adapter.abort();
  }
  expect(events.at(-1)).toMatchObject({ type: "result", outcome: "aborted" });
});

test("an error result, a thrown error and a stream without a result are failures with their reason", async () => {
  const base = await fixture("tool-completion");
  const bad = base.map((m) =>
    m.type === "result" ? ({ ...m, subtype: "error_max_turns", is_error: true, errors: ["hit max turns"] } as SDKMessage) : m,
  );
  const last = async (queryFn: (a: QueryArgs) => AsyncIterable<SDKMessage>) =>
    (await collect(createClaudeAdapter({ queryFn, env }).start({ prompt: "x" }, ws))).at(-1);
  expect(await last(recording(bad).queryFn)).toEqual({ type: "result", outcome: "failed", summary: "hit max turns" });
  expect(await last(recording([]).queryFn)).toMatchObject({ outcome: "failed" });
  const throwing = async function* () {
    yield* bad.slice(0, 1);
    throw new Error("boom");
  };
  expect(await last(throwing)).toEqual({ type: "result", outcome: "failed", summary: "boom" });
});

test("the cost of a resumed run does not include that of earlier runs", async () => {
  const usage = async (messages: SDKMessage[], resumed: boolean) => {
    const a = createClaudeAdapter({ queryFn: recording(messages).queryFn, env });
    return (await collect(resumed ? a.resume(SESSION, ws) : a.start({ prompt: "x" }, ws))).find((e) => e.type === "usage")?.costUsd;
  };
  expect(await usage(await fixture("answer-resume"), true)).toBeCloseTo(0.00050189, 8);
  const cumulative = (await fixture("tool-completion")).map((m) =>
    m.type === "result"
      ? (JSON.parse(JSON.stringify({ ...m, total_cost_usd: 5, model_usage_since_last_result: undefined })) as SDKMessage)
      : m,
  );
  expect(await usage(cumulative, true)).toBeUndefined();
  expect(await usage(cumulative, false)).toBe(5);
});
