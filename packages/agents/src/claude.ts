import {
  query as sdkQuery,
  type CanUseTool,
  type HookCallback,
  type Options,
  type PermissionMode,
  type Query,
  type SDKMessage,
  type SDKResultMessage,
  type SDKUserMessage,
} from "@anthropic-ai/claude-agent-sdk";
import { safeEnv, type Workspace } from "@nirvana/workspace";
import type {
  AgentAdapter,
  AgentEvent,
  AgentEventEnvelope,
  AgentRun,
  JsonValue,
  ResultEnvelope,
  ResumeHandle,
  ResumeInput,
  RunStatus,
  SessionSpec,
} from "./types.ts";

/**
 * Claude adapter: drives Claude Code through the Claude Agent SDK's `query()`.
 *
 * - One run = one `query()` call in streaming-input mode (so `steer()` can push user messages). The input
 *   stream is closed as soon as the first `result` arrives, which ends the CLI process after that turn.
 * - Questions: a PreToolUse hook returns `permissionDecision: "defer"` for AskUserQuestion. The CLI ends the
 *   turn with `stop_reason: "tool_deferred"` and `deferred_tool_use` on the result, and saves the session.
 *   `resume(handle, …, { answer })` resumes the session with no new prompt; the CLI re-runs the deferred
 *   tool call, the hook fires again with the same tool_use id, and this time returns `allow` with
 *   `updatedInput.answers` filled in, so the tool returns the owner's answer to the model.
 * - Auth: CLAUDE_CODE_OAUTH_TOKEN is passed to the CLI process only (Claude Code itself does not pass it on to
 *   the Bash commands it runs; see the design doc and the Claude integration test). Without it, the machine's own Claude login is used.
 */

export const QUESTION_TOOLS = ["AskUserQuestion"] as const;

export interface ClaudeAdapterOptions {
  /** Default model when the spec doesn't set one. Unset: the SDK/CLI default. */
  model?: string;
  /**
   * Default "bypassPermissions": the agent works unattended in a throwaway per-task worktree, so there is
   * nobody to approve tool calls. This is NOT a sandbox: commands run as the worker's user.
   */
  permissionMode?: PermissionMode;
  /** Default ["user", "project"]: the machine's own Claude setup (CLAUDE.md, settings, skills) loads. */
  settingSources?: Options["settingSources"];
  /** Where to read the token. Default process.env.CLAUDE_CODE_OAUTH_TOKEN. */
  oauthToken?: () => string | undefined;
  /** Test seam: replace the SDK's query(). */
  queryFn?: (args: { prompt: AsyncIterable<SDKUserMessage>; options: Options }) => AsyncIterable<SDKMessage>;
  /** Receives the CLI's stderr (for debugging). Default: dropped. */
  stderr?: (data: string) => void;
}

// ---------------------------------------------------------------------------------------------------------
// Pure mapping: SDK messages -> AgentEvents

export interface ClaudeMapperState {
  cwd: string;
  handle?: ResumeHandle;
  /** Last result message seen (a run may see more than one if a steer started another turn). */
  lastResult?: Extract<SDKMessage, { type: "result" }>;
  usage: { inputTokens: number; outputTokens: number; costUsd?: number };
  /** Cumulative `total_cost_usd` of the previous result in this run (fallback when the per-result field is absent). */
  prevTotalCost?: number;
  /** The run resumes a saved session: its first cumulative total includes earlier runs' cost, so there is no baseline. */
  resumed?: boolean;
}

/**
 * Cost of one result, not the session's running total. Real data (see test fixtures): `total_cost_usd` is
 * cumulative across `resume` (it includes the cost restored from the saved session), while token `usage` is
 * per run. `model_usage_since_last_result` carries exactly this result's spend, so prefer it; otherwise
 * difference consecutive cumulative totals within the run.
 */
function resultCost(m: SDKResultMessage, state: ClaudeMapperState): number | undefined {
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

export function newMapperState(cwd: string, resumed = false): ClaudeMapperState {
  return { cwd, ...(resumed ? { resumed } : {}), usage: { inputTokens: 0, outputTokens: 0 } };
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

/** Turn a deferred question-tool call into the question event payload. */
export function questionFromToolUse(id: string, input: JsonValue): { questionId: string; text: string; options?: string[] } {
  const questions = jsonField(input, "questions");
  const qs: JsonValue[] = Array.isArray(questions) ? questions : [];
  const single = jsonField(input, "question");
  if (qs.length === 0) return { questionId: id, text: typeof single === "string" ? single : JSON.stringify(input) };
  const text = qs.map((q) => String(jsonField(q, "question") ?? "")).join("\n");
  const rawOpts = qs.length === 1 ? jsonField(qs[0], "options") : undefined;
  const opts = Array.isArray(rawOpts) ? rawOpts.map((o) => String(jsonField(o, "label") ?? o)) : undefined;
  return opts && opts.length ? { questionId: id, text, options: opts } : { questionId: id, text };
}

/** Map one SDK message to zero or more events. Mutates `state` (session handle, last result, usage). */
export function mapClaudeMessage(msg: SDKMessage, state: ClaudeMapperState): AgentEvent[] {
  const out: AgentEvent[] = [];
  if (!state.handle && "session_id" in msg && typeof msg.session_id === "string" && msg.session_id) {
    state.handle = { agent: "claude", sessionId: msg.session_id, cwd: state.cwd };
    out.push(
      msg.type === "system" && msg.subtype === "init" && msg.model
        ? { type: "session_started", handle: state.handle, model: msg.model }
        : { type: "session_started", handle: state.handle },
    );
  }
  // Subagent (Task tool) traffic is nested under parent_tool_use_id; v0 reports only the top-level agent.
  if ("parent_tool_use_id" in msg && msg.parent_tool_use_id) return out;

  if (msg.type === "assistant") {
    const blocks = Array.isArray(msg.message?.content) ? msg.message.content : [];
    const text = blocks.map((b) => (b.type === "text" ? b.text : "")).join("");
    if (text.trim()) out.push({ type: "assistant_text", text });
    for (const b of blocks) {
      // A tool input is JSON the model produced; the SDK types it as unknown.
      if (b.type === "tool_use") out.push({ type: "tool_call", callId: b.id, name: b.name, input: b.input as JsonValue });
    }
  } else if (msg.type === "user" && !("isReplay" in msg && msg.isReplay)) {
    const content = msg.message?.content;
    if (Array.isArray(content)) {
      for (const b of content) {
        if (b?.type === "tool_result") {
          out.push({ type: "tool_result", callId: b.tool_use_id, isError: !!b.is_error, output: toolResultText(b.content) });
        }
      }
    }
  } else if (msg.type === "result") {
    state.lastResult = msg;
    const u = msg.usage;
    const inputTokens = (u?.input_tokens ?? 0) + (u?.cache_creation_input_tokens ?? 0) + (u?.cache_read_input_tokens ?? 0);
    const outputTokens = u?.output_tokens ?? 0;
    const costUsd = resultCost(msg, state);
    state.usage.inputTokens += inputTokens;
    state.usage.outputTokens += outputTokens;
    if (costUsd !== undefined) state.usage.costUsd = (state.usage.costUsd ?? 0) + costUsd;
    out.push(costUsd === undefined ? { type: "usage", inputTokens, outputTokens } : { type: "usage", inputTokens, outputTokens, costUsd });
  }
  return out;
}

export type RunOutcome = { kind: "ended" } | { kind: "aborted" } | { kind: "error"; message: string };

/** The trailing events of a run: possibly a question or error, then `settled` (always last). */
export function finishClaudeRun(state: ClaudeMapperState, outcome: RunOutcome): AgentEvent[] {
  if (outcome.kind === "aborted") return [{ type: "settled", status: "aborted", summary: "aborted" }];
  if (outcome.kind === "error") {
    return [
      { type: "error", message: outcome.message },
      { type: "settled", status: "failed", summary: outcome.message },
    ];
  }
  const r = state.lastResult;
  if (!r) {
    const message = "Claude session ended without a result";
    return [
      { type: "error", message },
      { type: "settled", status: "failed", summary: message },
    ];
  }
  if (r.subtype === "success" && r.stop_reason === "tool_deferred" && r.deferred_tool_use) {
    const d = r.deferred_tool_use;
    if ((QUESTION_TOOLS as readonly string[]).includes(d.name)) {
      const q = questionFromToolUse(d.id, d.input as JsonValue);
      return [
        { type: "question", ...q },
        { type: "settled", status: "waiting", summary: q.text },
      ];
    }
    const message = `tool call deferred unexpectedly: ${d.name}`;
    return [
      { type: "error", message },
      { type: "settled", status: "failed", summary: message },
    ];
  }
  if (r.subtype !== "success" || r.is_error) {
    const errs = r.subtype !== "success" && Array.isArray(r.errors) ? r.errors : [];
    const message = errs.length ? errs.join("; ") : r.subtype !== "success" ? r.subtype : String(r.result || "error result");
    return [
      { type: "error", message },
      { type: "settled", status: "failed", summary: message },
    ];
  }
  return [{ type: "settled", status: "completed", summary: String(r.result ?? "") }];
}

/** Convenience for tests: map a whole recorded message list. */
export function mapClaudeMessages(msgs: SDKMessage[], cwd: string, outcome: RunOutcome = { kind: "ended" }): AgentEvent[] {
  const state = newMapperState(cwd);
  return [...msgs.flatMap((m) => mapClaudeMessage(m, state)), ...finishClaudeRun(state, outcome)];
}

// ---------------------------------------------------------------------------------------------------------
// Plumbing

/** Unbounded single-consumer async queue. */
class Channel<T> implements AsyncIterable<T> {
  private items: T[] = [];
  private waiters: ((r: IteratorResult<T>) => void)[] = [];
  private closed = false;
  get isClosed() {
    return this.closed;
  }
  push(item: T) {
    if (this.closed) throw new Error("channel closed");
    const w = this.waiters.shift();
    if (w) w({ value: item, done: false });
    else this.items.push(item);
  }
  close() {
    if (this.closed) return;
    this.closed = true;
    for (const w of this.waiters.splice(0)) w({ value: undefined, done: true });
  }
  [Symbol.asyncIterator](): AsyncIterator<T> {
    return {
      next: () => {
        const item = this.items.shift();
        if (item !== undefined) return Promise.resolve({ value: item, done: false });
        if (this.closed) return Promise.resolve({ value: undefined, done: true });
        return new Promise((resolve) => this.waiters.push(resolve));
      },
    };
  }
}

function userMessage(text: string): SDKUserMessage {
  return { type: "user", message: { role: "user", content: text }, parent_tool_use_id: null } as SDKUserMessage;
}

const DEFAULT_CONTINUE = "Continue the task where you left off.";

export function createClaudeAdapter(opts: ClaudeAdapterOptions = {}): AgentAdapter {
  const queryFn = opts.queryFn ?? ((args) => sdkQuery(args) as Query);
  const readToken = opts.oauthToken ?? (() => process.env.CLAUDE_CODE_OAUTH_TOKEN);

  function launch(spec: SessionSpec, ws: Workspace, resume?: { handle: ResumeHandle; input?: ResumeInput | undefined }): AgentRun {
    const state = newMapperState(ws.path, resume !== undefined);
    const events = new Channel<AgentEventEnvelope>();
    const input = new Channel<SDKUserMessage>();
    const abortController = new AbortController();
    let seq = 0;
    let settled = false;
    let abortRequested = false;
    let question: ResultEnvelope["question"];
    let summary = "";
    let finalStatus: RunStatus = "failed";
    let resolveResult!: (r: ResultEnvelope) => void;
    const resultPromise = new Promise<ResultEnvelope>((r) => (resolveResult = r));

    const emit = (event: AgentEvent) => {
      if (settled) return;
      events.push({ seq: ++seq, ts: new Date().toISOString(), event });
      if (event.type === "question")
        question = { questionId: event.questionId, text: event.text, ...(event.options ? { options: event.options } : {}) };
      if (event.type === "settled") {
        settled = true;
        finalStatus = event.status;
        summary = event.summary ?? "";
        events.close();
        input.close();
        resolveResult({
          agent: "claude",
          taskId: spec.taskId,
          status: finalStatus,
          summary,
          usage: { ...state.usage },
          handle: state.handle ?? resume?.handle ?? { agent: "claude", sessionId: "", cwd: ws.path },
          ...(finalStatus === "waiting" && question ? { question } : {}),
        });
      }
    };
    const finish = (outcome: RunOutcome) => {
      for (const e of finishClaudeRun(state, outcome)) emit(e);
    };

    // The answer to a deferred question, if this run delivers one.
    const answer = resume?.input && "answer" in resume.input ? resume.input.answer : undefined;

    const questionHook: HookCallback = async (hookInput, toolUseID) => {
      // The SDK types tool_input as unknown; for AskUserQuestion it is a JSON object.
      const toolInput = jsonObject("tool_input" in hookInput ? (hookInput.tool_input as JsonValue) : undefined);
      const questions = toolInput.questions;
      const qs: JsonValue[] = Array.isArray(questions) ? questions : [];
      // The contract carries one answer per question, so a batch cannot be answered faithfully.
      if (qs.length !== 1) {
        return {
          hookSpecificOutput: {
            hookEventName: "PreToolUse",
            permissionDecision: "deny",
            permissionDecisionReason:
              "The owner can answer only one question at a time. Call AskUserQuestion again with exactly one question " +
              "(as your only tool call), and ask the next one after you get the answer.",
          },
        };
      }
      if (answer && toolUseID === answer.questionId) {
        const answers: Record<string, string> = { [String(jsonField(qs[0], "question") ?? "")]: answer.text };
        return {
          hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "allow", updatedInput: { ...toolInput, answers } },
        };
      }
      return { hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "defer" } };
    };
    // The SDK offers AskUserQuestion to the model only when something can answer permission prompts (a
    // canUseTool callback or permissionPromptToolName; with permissionPrompts: "none" "Claude's questions ... are
    // not offered to the model"). So a canUseTool must be supplied even though it is never consulted under
    // bypassPermissions (the SDK warns CLAUDE_SDK_CAN_USE_TOOL_SHADOWED); the PreToolUse hook decides questions.
    const canUseTool: CanUseTool = async (_toolName, toolInput) => ({ behavior: "allow", updatedInput: toolInput });

    // The first user message goes on the input stream before the run is returned, so a steer() made right after
    // start() can never overtake the task prompt. (An answer resume has none: the deferred tool call is the input.)
    const first = !resume
      ? spec.prompt
      : resume.input && "prompt" in resume.input
        ? resume.input.prompt
        : answer
          ? undefined
          : DEFAULT_CONTINUE;
    if (first !== undefined) input.push(userMessage(first));

    const run = async () => {
      // abort() before the deferred launch ran has already settled the run; do no SDK work at all.
      if (abortRequested || settled) return;
      if (resume) {
        const h = resume.handle;
        if (h.agent !== "claude" || !h.sessionId)
          return finish({ kind: "error", message: `not a resumable claude handle: ${JSON.stringify(h)}` });
        if (typeof h.cwd === "string" && h.cwd !== ws.path) {
          return finish({ kind: "error", message: `handle cwd ${h.cwd} does not match workspace ${ws.path}` });
        }
      }
      const token = readToken();
      // safeEnv: allowlisted worker vars + spec.env. The token is added for the CLI process itself.
      const env: Record<string, string> = { ...safeEnv(spec.env ?? {}), ...(token ? { CLAUDE_CODE_OAUTH_TOKEN: token } : {}) };
      const permissionMode = opts.permissionMode ?? "bypassPermissions";
      const model = spec.model ?? opts.model;
      const options: Options = {
        cwd: ws.path,
        env,
        abortController,
        settingSources: opts.settingSources ?? ["user", "project"],
        systemPrompt: { type: "preset", preset: "claude_code", ...(spec.appendSystemPrompt ? { append: spec.appendSystemPrompt } : {}) },
        permissionMode,
        ...(permissionMode === "bypassPermissions" ? { allowDangerouslySkipPermissions: true } : {}),
        ...(model ? { model } : {}),
        ...(resume ? { resume: resume.handle.sessionId } : {}),
        canUseTool,
        hooks: { PreToolUse: [{ matcher: QUESTION_TOOLS.join("|"), hooks: [questionHook] }] },
        stderr: opts.stderr ?? (() => {}),
      };

      try {
        for await (const msg of queryFn({ prompt: input, options })) {
          if (abortRequested) break;
          for (const e of mapClaudeMessage(msg, state)) emit(e);
          // One turn per run: closing the input lets the CLI exit once the turn (and any steer it queued) is done.
          if (msg.type === "result") input.close();
        }
        finish(abortRequested ? { kind: "aborted" } : { kind: "ended" });
      } catch (err) {
        finish(
          abortRequested ? { kind: "aborted" } : { kind: "error", message: err instanceof Error ? err.message || err.name : String(err) },
        );
      }
    };
    // Start on the next tick so callers can attach to `events` first; run() itself never throws.
    queueMicrotask(
      () =>
        void run().catch((err: Error | string) =>
          finish({ kind: "error", message: err instanceof Error ? err.message || err.name : String(err) }),
        ),
    );

    return {
      events,
      async steer(text: string) {
        if (settled) throw new Error("run already settled");
        if (input.isClosed) throw new Error("the turn already finished; resume the session with a prompt instead");
        input.push(userMessage(text));
      },
      async abort() {
        if (!settled && !abortRequested) {
          abortRequested = true;
          abortController.abort();
          input.close();
          // Settle now rather than waiting for the SDK stream to notice: abort() must not hang on a stuck CLI.
          finish({ kind: "aborted" });
        }
        await resultPromise;
      },
      result: () => resultPromise,
    };
  }

  return {
    kind: "claude",
    start: (spec, ws) => launch(spec, ws),
    resume: (handle, spec, ws, input) => launch(spec, ws, { handle, input }),
  };
}
