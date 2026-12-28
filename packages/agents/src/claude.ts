import { realpathSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import {
  createSdkMcpServer,
  forkSession,
  query as sdkQuery,
  tool,
  type CanUseTool,
  type HookCallback,
  type Options,
  type SDKMessage,
  type SDKResultMessage,
  type SDKUserMessage,
} from "@anthropic-ai/claude-agent-sdk";
import { safeEnv, type Workspace } from "@nirvana/workspace";
import { Queue } from "./queue.ts";
import { restoreTranscript } from "./transcript.ts";
import type { AgentAdapter, AgentEvent, AgentSessionId, JsonValue, QuestionId, Transcript, Usage } from "./types.ts";
import { agentSessionId, callId, questionId } from "./validators.ts";
import { createVersionControlTool, JOB_RULES, VERSION_CONTROL } from "./version-control.ts";

// Drives Claude Code through `query()` of the Claude Agent SDK, one call per run, in streaming input mode so that
// `steer` can add user messages. A PreToolUse hook returns `defer` for a question: the turn ends with
// `tool_deferred`. A resumed session runs the deferred call again, and the hook then returns the reply as its input.

const QUESTION_TOOL = "AskUserQuestion";
/** Claude Code's own tools that only read files. */
const READ_ONLY_TOOLS = ["Read", "Grep", "Glob"];
const CLAUDE_EFFORTS: readonly NonNullable<Options["effort"]>[] = ["low", "medium", "high", "xhigh", "max"];

function claudeEffort(value: string): NonNullable<Options["effort"]> {
  const match = CLAUDE_EFFORTS.find((e) => e === value);
  if (!match) throw new Error(`thinking_effort "${value}" is not recognized by claude`);
  return match;
}
const CONTINUE =
  "Your previous run was interrupted. Check the current state of the workspace, then continue the task from where you left off.";

export type ClaudeAdapterOptions = {
  /** Default: the default of Claude Code. */
  model?: string;
  /** Default: the default of Claude Code. */
  thinkingEffort?: string;
  /** Appended to the preset system prompt. */
  appendSystemPrompt?: string;
  /** Environment of the agent and its tool commands, besides the allowlisted variables of this process. */
  env?: Record<string, string>;
  /** Default `CLAUDE_CODE_OAUTH_TOKEN` of this process. Without a token the machine's login is used. */
  oauthToken?: string;
  /** Only Claude Code's read-only tools and version control. */
  publishing?: boolean;
  /** For tests: replaces the SDK's `query`. */
  queryFn?: (args: { prompt: AsyncIterable<SDKUserMessage>; options: Options }) => AsyncIterable<SDKMessage>;
};

/** The longest directory name for which Claude Code uses the path alone. */
const MAX_NAME = 200;

/**
 * Where Claude Code keeps the sessions of a directory: its path with every other character replaced by `-`. A long name is
 * cut, and ends with a hash of the path. The SDK has the same rule and does not export it.
 */
function sessionsDir(env: Record<string, string>, cwd: string): string {
  const config = env.CLAUDE_CONFIG_DIR ?? join(env.HOME ?? homedir(), ".claude");
  const path = realpathSync(cwd);
  // One for each UTF-16 code unit.
  const name = path.replaceAll(/[^a-zA-Z0-9]/gu, (c) => "-".repeat(c.length));
  if (name.length <= MAX_NAME) return join(config, "projects", name);
  let hash = 0;
  for (let i = 0; i < path.length; i++) hash = ((hash << 5) - hash + path.charCodeAt(i)) | 0;
  return join(config, "projects", `${name.slice(0, MAX_NAME)}-${Math.abs(hash).toString(36)}`);
}

/** The session file and those of its subagents, by their paths in `dir`. None when the session has no file. */
export async function claudeSessionFiles(
  sessionId: AgentSessionId,
  ws: Workspace,
  env: Record<string, string> = {},
): Promise<{ dir: string; names: string[] }> {
  const dir = sessionsDir(safeEnv(env), ws.path);
  const main = `${sessionId}.jsonl`;
  if (!(await Bun.file(join(dir, main)).exists())) return { dir, names: [] };
  return { dir, names: [main, ...(await Array.fromAsync(new Bun.Glob(`${sessionId}/**/*`).scan({ cwd: dir })))] };
}

/** The session file and those of its subagents, or null when the session has no file. */
export async function readClaudeTranscript(
  sessionId: AgentSessionId,
  ws: Workspace,
  env: Record<string, string> = {},
): Promise<Transcript | null> {
  const { dir, names } = await claudeSessionFiles(sessionId, ws, env);
  const transcript: Transcript = {};
  for (const name of names) transcript[name] = await Bun.file(join(dir, name)).text();
  return names.length > 0 ? transcript : null;
}

// ---------------------------------------------------------------------------------------------------------
// Pure mapping: SDK messages -> AgentEvents

type MapperState = {
  sessionId?: AgentSessionId;
  /** Last result message seen: a run has more than one if a steer started another turn. */
  lastResult?: SDKResultMessage;
  /** Cumulative `total_cost_usd` of the previous result in this run (fallback when the per-result field is absent). */
  prevTotalCost?: number;
  /** The first cumulative total of a resumed run includes the cost of earlier runs, so there is no baseline. */
  resumed: boolean;
};

/**
 * Cost of one result, not the session's running total. Real data (see test fixtures): `total_cost_usd` is
 * cumulative across `resume` (it includes the cost restored from the saved session), while token `usage` is
 * per run. `model_usage_since_last_result` carries exactly this result's spend, so prefer it; otherwise
 * difference consecutive cumulative totals within the run.
 */
function resultCost(m: SDKResultMessage, state: MapperState): number | undefined {
  const total = typeof m.total_cost_usd === "number" ? m.total_cost_usd : undefined;
  // The SDK's types do not declare this field, but real results carry it (see test fixtures).
  const since = (m as SDKResultMessage & { model_usage_since_last_result?: Record<string, { costUSD?: number } | null> })
    .model_usage_since_last_result;
  let delta: number | undefined;
  if (since && typeof since === "object") {
    const entries = Object.values(since);
    const costs: number[] = [];
    for (const v of entries) if (typeof v?.costUSD === "number") costs.push(v.costUSD);
    if (entries.length > 0 && costs.length === entries.length) delta = costs.reduce((a, b) => a + b, 0);
  }
  if (delta === undefined && total !== undefined) {
    if (state.prevTotalCost !== undefined) delta = Math.max(0, total - state.prevTotalCost);
    else if (!state.resumed) delta = total;
    // else: first result of a resumed run, no per-result data and no baseline: omit rather than guess.
  }
  if (total !== undefined) state.prevTotalCost = total;
  return delta;
}

type ToolResultBlock = Extract<Exclude<SDKUserMessage["message"]["content"], string>[number], { type: "tool_result" }>;

function toolResultText(content: ToolResultBlock["content"]): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .map((b) => (b.type === "text" ? String(b.text ?? "") : b.type ? `[${b.type}]` : ""))
      .filter(Boolean)
      .join("\n");
  }
  return content == null ? "" : JSON.stringify(content);
}

function jsonField(v: JsonValue | undefined, key: string): JsonValue | undefined {
  return v !== null && typeof v === "object" && !Array.isArray(v) ? v[key] : undefined;
}

function jsonObject(v: JsonValue | undefined): { [k: string]: JsonValue } {
  return v !== null && typeof v === "object" && !Array.isArray(v) ? v : {};
}

const listOf = (v: JsonValue | undefined): JsonValue[] => (Array.isArray(v) ? v : []);

/** The options of a question, each with what it means. */
const optionsOf = (question: JsonValue | undefined): string[] =>
  listOf(jsonField(question, "options")).map((o) => {
    const description = jsonField(o, "description");
    return `${String(jsonField(o, "label") ?? o)}${description ? `: ${String(description)}` : ""}`;
  });

/** One request can hold several questions. They keep their order, and each its options. */
function questionFromToolUse(id: QuestionId, input: JsonValue): { questionId: QuestionId; text: string; options?: string[] } {
  const questions = listOf(jsonField(input, "questions")).map((q) => ({
    text: String(jsonField(q, "question") ?? ""),
    options: optionsOf(q),
  }));
  const [only, ...others] = questions;
  if (!only) return { questionId: id, text: JSON.stringify(input) };
  if (others.length === 0) return { questionId: id, text: only.text, ...(only.options.length > 0 ? { options: only.options } : {}) };
  return { questionId: id, text: questions.map((q) => [q.text, ...q.options.map((o) => `- ${o}`)].join("\n")).join("\n\n") };
}

/** The answer of a tool, or its error as a failed call. */
const toolAnswer = (answer: Promise<string>) =>
  answer.then(
    (text) => ({ content: [{ type: "text" as const, text }] }),
    (error: Error) => ({ content: [{ type: "text" as const, text: error.message }], isError: true }),
  );

/** The restrictions of the publishing agent. Nothing is inherited from the MCP configuration of the user or the project. */
function publishingOptions(
  ws: Workspace,
  env: Record<string, string> | undefined,
): Pick<Options, "tools" | "allowedTools" | "mcpServers" | "strictMcpConfig" | "settingSources"> {
  // Gateway credentials belong to Claude Code, not Git, jj or their hooks.
  const { ANTHROPIC_AUTH_TOKEN: _token, ...toolEnv } = env ?? {};
  const call = createVersionControlTool(ws, toolEnv);
  const versionControl = tool(VERSION_CONTROL.name, VERSION_CONTROL.description, VERSION_CONTROL.input, (params) =>
    toolAnswer(call(params)),
  );
  const server = createSdkMcpServer({ name: "nirvana", tools: [versionControl], alwaysLoad: true });
  // Settings can name hooks, which are shell commands.
  return {
    tools: READ_ONLY_TOOLS,
    allowedTools: [...READ_ONLY_TOOLS, `mcp__nirvana__${VERSION_CONTROL.name}`],
    mcpServers: { nirvana: server },
    strictMcpConfig: true,
    settingSources: [],
  };
}

/** Map one SDK message to events. Updates `state`. */
function mapMessage(msg: SDKMessage, state: MapperState): AgentEvent[] {
  const out: AgentEvent[] = [];
  if (!state.sessionId && "session_id" in msg && msg.session_id) {
    state.sessionId = agentSessionId(msg.session_id);
    const model = msg.type === "system" && msg.subtype === "init" ? msg.model : undefined;
    out.push({ type: "status", status: "session_started", sessionId: state.sessionId, ...(model ? { model } : {}) });
  }
  if (msg.type === "tool_progress") {
    out.push({
      type: "status",
      status: "tool_running",
      callId: callId(msg.parent_tool_use_id ?? msg.tool_use_id),
      seconds: msg.elapsed_time_seconds,
    });
    return out;
  }
  // What a subagent does is output of the tool call that runs it.
  if ("parent_tool_use_id" in msg && msg.parent_tool_use_id) {
    out.push({ type: "status", status: "tool_output", callId: callId(msg.parent_tool_use_id) });
    return out;
  }
  if (msg.type === "system" && msg.subtype === "api_retry") {
    const message = msg.error_status == null ? msg.error : `HTTP ${msg.error_status}: ${msg.error}`;
    out.push({ type: "status", status: "retrying", attempt: msg.attempt, message });
  } else if (msg.type === "system" && msg.subtype === "session_state_changed") {
    out.push({ type: "status", status: msg.state });
  }

  if (msg.type === "assistant") {
    const blocks = Array.isArray(msg.message?.content) ? msg.message.content : [];
    const text = blocks.map((b) => (b.type === "text" ? b.text : "")).join("");
    if (text.trim()) out.push({ type: "message", text });
    for (const b of blocks) {
      // A tool input is JSON the model produced; the SDK types it as unknown.
      if (b.type === "tool_use") out.push({ type: "tool_call", callId: callId(b.id), name: b.name, input: b.input as JsonValue });
    }
  } else if (msg.type === "user" && !("isReplay" in msg && msg.isReplay)) {
    const content = msg.message?.content;
    if (Array.isArray(content)) {
      for (const b of content) {
        if (b?.type === "tool_result") {
          out.push({ type: "tool_result", callId: callId(b.tool_use_id), isError: !!b.is_error, output: toolResultText(b.content) });
        }
      }
    }
  } else if (msg.type === "result") {
    const u = msg.usage;
    const inputTokens = (u?.input_tokens ?? 0) + (u?.cache_creation_input_tokens ?? 0) + (u?.cache_read_input_tokens ?? 0);
    const outputTokens = u?.output_tokens ?? 0;
    const costUsd = resultCost(msg, state);
    const usage: Usage = { inputTokens, outputTokens, ...(costUsd === undefined ? {} : { costUsd }) };
    out.push({ type: "usage", ...usage });
  }
  return out;
}

const failed = (summary: string): AgentEvent => ({ type: "result", outcome: "failed", summary });
const ABORTED: AgentEvent = { type: "result", outcome: "aborted", summary: "aborted" };

/** The last event of a run whose stream has ended. */
function lastEvent(r: SDKResultMessage | undefined): AgentEvent {
  if (!r) return failed("Claude ended without a result");
  if (r.subtype !== "success") return failed(r.errors.join("; ") || r.subtype);
  if (r.is_error) return failed(r.result || "error result");
  if (r.stop_reason === "tool_deferred" && r.deferred_tool_use) {
    const { id, name, input } = r.deferred_tool_use;
    if (name !== QUESTION_TOOL) return failed(`tool call deferred unexpectedly: ${name}`);
    return { type: "question", ...questionFromToolUse(questionId(id), input as JsonValue) };
  }
  return { type: "result", outcome: "completed", summary: r.result };
}

function userMessage(text: string): SDKUserMessage {
  return { type: "user", message: { role: "user", content: text }, parent_tool_use_id: null };
}

const parsed = (line: string): JsonValue => JSON.parse(line);

/** Whether the session has the result of this tool call. */
function hasToolResult(session: string, toolUseId: string): boolean {
  return session.split("\n").some((line) => {
    if (!line.includes(toolUseId) || !line.includes('"tool_result"')) return false;
    const content = jsonField(jsonField(parsed(line), "message"), "content");
    return (
      Array.isArray(content) && content.some((b) => jsonField(b, "type") === "tool_result" && jsonField(b, "tool_use_id") === toolUseId)
    );
  });
}

export function createClaudeAdapter(opts: ClaudeAdapterOptions = {}): AgentAdapter {
  const queryFn = opts.queryFn ?? sdkQuery;
  const env = safeEnv(opts.env ?? {});
  const input = new Queue<SDKUserMessage>();
  const steers: string[] = [];
  const abortController = new AbortController();
  const aborted = new Promise<"aborted">((resolve) => abortController.signal.addEventListener("abort", () => resolve("aborted")));
  let reply: { questionId: QuestionId; text: string; recovery?: string } | undefined;
  let phase: "new" | "running" | "ended" = "new";

  const questionHook: HookCallback = async (hookInput, toolUseId) => {
    const toolInput = jsonObject("tool_input" in hookInput ? (hookInput.tool_input as JsonValue) : undefined);
    const questions = listOf(toolInput.questions);
    if (questions.length === 0) {
      return {
        hookSpecificOutput: {
          hookEventName: "PreToolUse",
          permissionDecision: "deny",
          permissionDecisionReason: "The call has no question.",
        },
      };
    }
    if (reply && toolUseId === reply.questionId) {
      // The owner gives one reply to the whole request.
      const { text } = reply;
      const answers = Object.fromEntries(questions.map((q) => [String(jsonField(q, "question") ?? ""), text]));
      return {
        hookSpecificOutput: {
          hookEventName: "PreToolUse",
          permissionDecision: "allow",
          updatedInput: { ...toolInput, answers },
          ...(reply.recovery ? { additionalContext: reply.recovery } : {}),
        },
      };
    }
    return { hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "defer" } };
  };
  // AskUserQuestion needs a host permission handler. The hook handles questions before ordinary approvals.
  const canUseTool: CanUseTool = async (_name, toolInput) => ({ behavior: "allow", updatedInput: toolInput });

  const append = [...(opts.publishing ? [] : [JOB_RULES]), ...(opts.appendSystemPrompt ? [opts.appendSystemPrompt] : [])].join("\n\n");
  const failure = (summary: string) => failed(opts.model ? `claude model "${opts.model}": ${summary}` : summary);

  async function* run(ws: Workspace, resumed: string | undefined, first: () => Promise<string[]>): AsyncGenerator<AgentEvent> {
    if (phase !== "new") throw new Error("an adapter drives one run");
    phase = "running";
    const state: MapperState = { resumed: resumed !== undefined };
    try {
      for (const text of [...(await first()), ...steers]) input.push(userMessage(text));
      if (abortController.signal.aborted) return yield ABORTED;
      const token = opts.oauthToken ?? process.env.CLAUDE_CODE_OAUTH_TOKEN;
      const options: Options = {
        cwd: ws.path,
        sandbox: { enabled: false },
        // The token is for Claude Code only, which does not pass it on to its tool commands.
        env: { ...env, ...(token ? { CLAUDE_CODE_OAUTH_TOKEN: token } : {}), ...(opts.publishing ? { ENABLE_TOOL_SEARCH: "false" } : {}) },
        abortController,
        settingSources: ["user", "project"],
        systemPrompt: { type: "preset", preset: "claude_code", ...(append ? { append } : {}) },
        ...(opts.publishing
          ? { permissionMode: "dontAsk", ...publishingOptions(ws, opts.env) }
          : { permissionMode: "default", canUseTool, hooks: { PreToolUse: [{ matcher: QUESTION_TOOL, hooks: [questionHook] }] } }),
        ...(opts.model !== undefined ? { model: opts.model } : {}),
        ...(opts.thinkingEffort !== undefined ? { effort: claudeEffort(opts.thinkingEffort) } : {}),
        ...(resumed ? { resume: resumed } : {}),
      };
      const messages = queryFn({ prompt: input, options })[Symbol.asyncIterator]();
      for (;;) {
        const next = messages.next();
        next.catch(() => {}); // after an abort nobody waits for it
        const n = await Promise.race([aborted, next]);
        if (n === "aborted") return yield ABORTED;
        if (n.done) break;
        yield* mapMessage(n.value, state);
        if (n.value.type === "result") {
          state.lastResult = n.value;
          input.close(); // Claude Code exits once the turn, and any steer it has queued, is done
        }
      }
      const last = lastEvent(state.lastResult);
      yield last.type === "result" && last.outcome === "failed" ? failure(last.summary) : last;
    } catch (e) {
      yield abortController.signal.aborted ? ABORTED : failure(e instanceof Error ? e.message || e.name : String(e));
    } finally {
      phase = "ended";
      input.close();
    }
  }

  return {
    start: (spec, ws) => run(ws, undefined, async () => [spec.prompt]),
    resume: (sessionId, ws, transcript) =>
      run(ws, sessionId, async () => {
        const dir = sessionsDir(env, ws.path);
        const main = `${sessionId}.jsonl`;
        if (transcript) await restoreTranscript(dir, main, transcript);
        // The deferred call is the input of a session that has not had the reply yet.
        const file = Bun.file(join(dir, main));
        const waiting = reply && !((await file.exists()) && hasToolResult(await file.text(), reply.questionId));
        // Give the model the steer with the deferred call, without changing the owner's answer.
        if (reply && waiting && steers.length) reply.recovery = `Worker recovery instructions:\n${steers.splice(0).join("\n\n")}`;
        return waiting || steers.length ? [] : [CONTINUE];
      }),
    async fork(sessionId, atMessage) {
      return agentSessionId((await forkSession(sessionId, atMessage ? { upToMessageId: atMessage } : {})).sessionId);
    },
    async steer(msg) {
      if (phase === "new") steers.push(msg);
      else input.push(userMessage(msg));
    },
    async answer(questionId, text) {
      if (phase !== "new") throw new Error("answer a question before the run starts");
      reply = { questionId, text };
    },
    async abort() {
      abortController.abort();
      input.close();
    },
  };
}
