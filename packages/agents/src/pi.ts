import { closeSync, existsSync, openSync, readSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import {
  createAgentSession,
  createBashToolDefinition,
  DefaultResourceLoader,
  getAgentDir,
  initTheme,
  ModelRuntime,
  SessionManager,
  SettingsManager,
  type AgentSession,
  type AgentSessionEvent,
  type ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import { safeEnv, type Workspace } from "@nirvana/workspace";
import { createGroupBoundBashOperations } from "./pi-shell.ts";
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
 * Pi adapter: drives the Pi coding agent through `createAgentSession`.
 *
 * Machine setup: like the Pi CLI, the session loads the machine's own Pi setup: settings (including retry
 * policy) and context files/skills from `agentDir` (default ~/.pi/agent) and <workspace>/.pi, and extensions
 * (`loadExtensions`, default true). Extensions are code that runs IN THIS PROCESS with this process's full
 * environment. Isolation is therefore the hosting process's job: run each session in its own process with a
 * scrubbed environment (the daemon does; test/integration/child-pi.ts shows it). Only the bash tool's commands get the
 * allowlisted `safeEnv` environment from this adapter.
 */

type PiModel = NonNullable<NonNullable<Parameters<typeof createAgentSession>[0]>["model"]>;
type ThinkingLevel = NonNullable<NonNullable<Parameters<typeof createAgentSession>[0]>["thinkingLevel"]>;

export const PI_DEFAULT_MODEL = "openai-codex/gpt-6.2-sol";
export const ASK_OWNER_TOOL = "ask_owner";
const ASK_OWNER_PLACEHOLDER = "Question sent to the owner; the answer will follow as the next user message.";
/** The only PI_* variables the bash tool exposes to commands; the worker's own PI_* variables are dropped. */
const PI_SESSION_VARS = ["PI_SESSION_ID", "PI_SESSION_FILE", "PI_PROVIDER", "PI_MODEL", "PI_REASONING_LEVEL"];

const ASK_OWNER_PROMPT =
  "When you are blocked and need a decision or information only the owner can give, call the ask_owner tool " +
  "with your question (and optional answer options). The session is then paused until the owner answers. " +
  "Do not guess when you could ask.";

export interface PiAdapterOptions {
  /** Where Pi session files live. Keep it outside the worktree. Default ~/.nirvana/sessions/pi. */
  sessionDir?: string;
  /** Pi's global config dir (auth.json, context files, skills). Default ~/.pi/agent. */
  agentDir?: string;
  /** Model/auth runtime. Default ModelRuntime.create() on <agentDir>/auth.json and <agentDir>/models.json. Injectable for tests. */
  modelRuntime?: ModelRuntime;
  /** A ready model object; takes precedence over spec.model lookups. Injectable for tests. */
  model?: PiModel;
  /** Used when spec.model is unset. Default openai-codex/gpt-6.2-sol. */
  defaultModel?: string;
  /** Default "low". */
  thinkingLevel?: ThinkingLevel;
  /** Load the machine's Pi extensions (agentDir and <workspace>/.pi), like the Pi CLI. Default true. */
  loadExtensions?: boolean;
}

/** Async queue backing AgentRun.events: unbounded buffer, single consumer, closes after "settled". */
class EventQueue implements AsyncIterable<AgentEventEnvelope> {
  private buf: AgentEventEnvelope[] = [];
  private waiter: (() => void) | undefined;
  private closed = false;
  push(e: AgentEventEnvelope) {
    this.buf.push(e);
    this.wake();
  }
  close() {
    this.closed = true;
    this.wake();
  }
  private wake() {
    const w = this.waiter;
    this.waiter = undefined;
    w?.();
  }
  async *[Symbol.asyncIterator](): AsyncGenerator<AgentEventEnvelope> {
    for (;;) {
      const next = this.buf.shift();
      if (next) {
        yield next;
        continue;
      }
      if (this.closed) return;
      await new Promise<void>((r) => (this.waiter = r));
    }
  }
}

function textOf(content: string | { type: string; text?: string }[] | undefined): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  let text = "";
  for (const c of content) if (c && c.type === "text" && typeof c.text === "string") text += c.text;
  return text;
}

/** Split "provider/model-id" at the first slash. */
export function parseModelRef(ref: string): { provider: string; id: string } | undefined {
  const i = ref.indexOf("/");
  if (i <= 0 || i === ref.length - 1) return undefined;
  return { provider: ref.slice(0, i), id: ref.slice(i + 1) };
}

/**
 * The question a saved session is waiting on: the `details.questionId` of the last successful ask_owner tool
 * result on the active branch that no later user message has answered. Derived from the persisted result (the
 * one the run published), so it survives the run object and the process, and agrees with the published id even
 * when one assistant message called ask_owner several times.
 */
function pendingQuestionId(sm: SessionManager): string | undefined {
  let pending: string | undefined;
  for (const entry of sm.getBranch()) {
    if (entry.type !== "message") continue;
    const m = entry.message;
    if (m.role === "user") pending = undefined;
    else if (m.role === "toolResult" && m.toolName === ASK_OWNER_TOOL && !m.isError) {
      const details = m.details as { questionId?: string } | undefined;
      if (typeof details?.questionId === "string") pending = details.questionId;
    }
  }
  return pending;
}

/** First line of a session file parsed as its header, or an error string. Reads at most 1 MiB. */
function readSessionHeader(file: string): { id?: JsonValue; cwd?: JsonValue } | string {
  const fd = openSync(file, "r");
  try {
    const buf = Buffer.alloc(1 << 20);
    const n = readSync(fd, buf, 0, buf.length, 0);
    const nl = buf.subarray(0, n).indexOf(10);
    const line = buf.subarray(0, nl < 0 ? n : nl).toString("utf8");
    const h: JsonValue = JSON.parse(line);
    return h !== null && typeof h === "object" && !Array.isArray(h) && h.type === "session"
      ? { id: h.id, cwd: h.cwd }
      : "the first line is not a session header";
  } catch (e) {
    return `unreadable session header (${e instanceof Error ? e.message : String(e)})`;
  } finally {
    closeSync(fd);
  }
}

export class PiAdapter implements AgentAdapter {
  readonly kind = "pi" as const;
  private runtimePromise: Promise<ModelRuntime> | undefined;

  constructor(private readonly opts: PiAdapterOptions = {}) {}

  start(spec: SessionSpec, ws: Workspace): AgentRun {
    return new PiRun(this, spec, ws, undefined, undefined).run;
  }

  resume(handle: ResumeHandle, spec: SessionSpec, ws: Workspace, input?: ResumeInput): AgentRun {
    return new PiRun(this, spec, ws, handle, input).run;
  }

  /** @internal */
  get options(): Readonly<PiAdapterOptions> {
    return this.opts;
  }

  /** @internal */
  sessionDir(): string {
    return this.opts.sessionDir ?? join(homedir(), ".nirvana", "sessions", "pi");
  }

  /** @internal */
  agentDir(): string {
    return this.opts.agentDir ?? getAgentDir();
  }

  /** @internal */
  modelRuntime(): Promise<ModelRuntime> {
    if (this.opts.modelRuntime) return Promise.resolve(this.opts.modelRuntime);
    // Same paths the Pi CLI/SDK use for a given agent dir (agent-session-services.js, sdk.js).
    const dir = this.agentDir();
    this.runtimePromise ??= ModelRuntime.create({ authPath: join(dir, "auth.json"), modelsPath: join(dir, "models.json") });
    return this.runtimePromise;
  }
}

export function createPiAdapter(opts?: PiAdapterOptions): PiAdapter {
  return new PiAdapter(opts);
}

class PiRun {
  readonly run: AgentRun;

  private readonly queue = new EventQueue();
  private seq = 0;
  private settled = false;
  private resolveResult!: (r: ResultEnvelope) => void;
  private readonly resultPromise: Promise<ResultEnvelope>;

  private session: AgentSession | undefined;
  private sessionReady!: () => void;
  private readonly sessionReadyPromise = new Promise<void>((r) => (this.sessionReady = r));
  private handle: ResumeHandle | undefined;

  private userAborted = false;
  private abortedSignal!: () => void;
  private readonly abortedPromise = new Promise<"aborted">((r) => (this.abortedSignal = () => r("aborted")));
  private abortPromise: Promise<void> | undefined;
  /** The question ask_owner recorded. Provisional until `questionPublished`: see publishQuestion(). */
  private question: { questionId: string; text: string; options?: string[] } | undefined;
  private questionPublished = false;
  private sm: SessionManager | undefined;
  private failure: string | undefined;
  private lastText = "";
  private modelError: string | undefined;
  private usage = { inputTokens: 0, outputTokens: 0, costUsd: 0, sawCost: false };

  constructor(
    private readonly adapter: PiAdapter,
    private readonly spec: SessionSpec,
    private readonly ws: Workspace,
    private readonly resumeHandle: ResumeHandle | undefined,
    private readonly input: ResumeInput | undefined,
  ) {
    this.resultPromise = new Promise((r) => (this.resolveResult = r));
    this.run = {
      events: this.queue,
      steer: (text) => this.steer(text),
      abort: () => this.abort(),
      result: () => this.resultPromise,
    };
    void this.drive();
  }

  private emit(event: AgentEvent) {
    if (this.settled) return;
    this.queue.push({ seq: ++this.seq, ts: new Date().toISOString(), event });
  }

  private fail(message: string) {
    this.failure ??= message;
    this.emit({ type: "error", message });
  }

  private settle(status: RunStatus, summary: string) {
    if (this.settled) return;
    this.emit({ type: "settled", status, summary });
    this.settled = true;
    this.queue.close();
    const handle = this.handle ?? this.resumeHandle ?? ({ agent: "pi", sessionId: "", sessionFile: "" } satisfies ResumeHandle);
    this.resolveResult({
      agent: "pi",
      taskId: this.spec.taskId,
      status,
      summary,
      usage: {
        inputTokens: this.usage.inputTokens,
        outputTokens: this.usage.outputTokens,
        ...(this.usage.sawCost ? { costUsd: this.usage.costUsd } : {}),
      },
      handle,
      ...(status === "waiting" && this.question && this.questionPublished ? { question: this.question } : {}),
    });
  }

  private async steer(text: string): Promise<void> {
    if (this.settled) throw new Error("run already settled");
    await this.sessionReadyPromise;
    if (this.settled || !this.session) throw new Error("run already settled");
    await this.session.steer(text);
  }

  private abort(): Promise<void> {
    if (this.settled) return this.resultPromise.then(() => {});
    this.userAborted = true;
    this.abortedSignal();
    return this.stopSession()
      .then(() => this.resultPromise)
      .then(() => {});
  }

  /** One shared abort of the underlying session, however many callers ask. */
  private stopSession(): Promise<void> {
    this.abortPromise ??= (async () => {
      await this.sessionReadyPromise;
      try {
        await this.session?.abort();
      } catch {
        // The run settles from drive(); an abort failure must not leak.
      }
    })();
    return this.abortPromise;
  }

  private resolveModel(rt: ModelRuntime): PiModel {
    if (this.adapter.options.model && !this.spec.model) return this.adapter.options.model;
    const ref = this.spec.model ?? this.adapter.options.defaultModel ?? PI_DEFAULT_MODEL;
    const parsed = parseModelRef(ref);
    if (!parsed) throw new Error(`model "${ref}" must be provider-qualified, e.g. ${PI_DEFAULT_MODEL}`);
    const model = rt.getPhysicalModel(parsed.provider, parsed.id);
    if (!model) throw new Error(`model "${ref}" is not known to the Pi model runtime`);
    return model as PiModel;
  }

  private buildTools(): ToolDefinition[] {
    // Pi's own bash tool would hand commands the worker's whole environment (tokens included). Registering a tool
    // with the same name replaces it; its spawn hook rebuilds the environment from the allowlist.
    const bash = createPiBashTool(this.ws.path, this.spec.env);

    // eslint-disable-next-line @typescript-eslint/no-this-alias
    const thisRun = this;
    const askOwner: ToolDefinition = {
      name: ASK_OWNER_TOOL,
      label: "Ask owner",
      description:
        "Ask the human owner a question and pause until they answer. Use when blocked on a decision or information " +
        "only they have. The answer arrives as the next user message.",
      promptSnippet: "Ask the owner a question and pause until answered",
      parameters: {
        type: "object",
        properties: {
          text: { type: "string", description: "The question." },
          options: { type: "array", items: { type: "string" }, description: "Optional suggested answers." },
        },
        required: ["text"],
      },
      async execute(toolCallId, params: { text: string; options?: string[] }) {
        const self = thisRun;
        if (self.question) {
          // Throwing marks the tool result as an error. Only the first ask_owner of a run is ever published.
          throw new Error("A question is already pending with the owner; ask only one question at a time.");
        }
        const options = Array.isArray(params.options) && params.options.length > 0 ? params.options.map(String) : undefined;
        self.question = { questionId: toolCallId, text: String(params.text), ...(options ? { options } : {}) };
        return {
          content: [{ type: "text", text: ASK_OWNER_PLACEHOLDER }],
          details: { questionId: toolCallId },
          terminate: true,
        };
      },
    };
    return [bash as ToolDefinition, askOwner];
  }

  /**
   * Pi's prompt() preflight (input hooks, auth) runs before the SDK marks a run active, and starting a run clears
   * any abort requested meanwhile. So the abort is latched here (`userAborted`) and enforced at the one point every
   * model request and tool execution flows from: the agent loop's start. After that point the run is active and
   * the SDK's own abort() works.
   */
  private guardRunStart(session: AgentSession) {
    const agent = session.agent;
    const prompt = agent.prompt.bind(agent);
    const resumeLoop = agent.continue.bind(agent);
    agent.prompt = ((...args: Parameters<typeof prompt>) => {
      if (this.userAborted) return Promise.reject(new Error("aborted before the run started"));
      return prompt(...args);
    }) as typeof agent.prompt;
    agent.continue = () => {
      if (this.userAborted) return Promise.reject(new Error("aborted before the run started"));
      return resumeLoop();
    };
  }

  /**
   * Publish the provisional question, but only once the SDK has persisted ask_owner's tool result (resume depends
   * on it; listeners run before the SDK appends a message, so execute() and message_end are too early). If the
   * result is not in the saved branch, nothing is published. Returns whether the question is published.
   */
  private publishQuestion(): boolean {
    if (this.questionPublished) return true;
    const q = this.question;
    if (!q || !this.sm || pendingQuestionId(this.sm) !== q.questionId) return false;
    this.questionPublished = true;
    this.emit({ type: "question", ...q });
    return true;
  }

  private onSessionEvent(event: AgentSessionEvent) {
    switch (event.type) {
      case "message_end": {
        const m = event.message;
        if (m.role !== "assistant") return;
        const text = textOf(m.content).trim();
        if (text) {
          this.lastText = text;
          this.emit({ type: "assistant_text", text });
        }
        for (const block of m.content ?? []) {
          if (block?.type === "toolCall") {
            this.emit({ type: "tool_call", callId: block.id, name: block.name, input: block.arguments as JsonValue });
          }
        }
        const u = m.usage;
        if (u) {
          const inputTokens = (u.input ?? 0) + (u.cacheRead ?? 0) + (u.cacheWrite ?? 0);
          const outputTokens = u.output ?? 0;
          const cost = typeof u.cost?.total === "number" ? u.cost.total : undefined;
          this.usage.inputTokens += inputTokens;
          this.usage.outputTokens += outputTokens;
          if (cost !== undefined) {
            this.usage.costUsd += cost;
            this.usage.sawCost = true;
          }
          this.emit({ type: "usage", inputTokens, outputTokens, ...(cost !== undefined ? { costUsd: cost } : {}) });
        }
        // Not final yet: with retries on (the machine's setting) Pi retries a transient error and a later message
        // clears it. If it is still the last outcome when the prompt ends, drive() fails the run.
        this.modelError = m.stopReason === "error" ? m.errorMessage || "model request failed" : undefined;
        return;
      }
      case "tool_execution_end": {
        this.emit({
          type: "tool_result",
          callId: event.toolCallId,
          isError: event.isError,
          output: textOf(event.result?.content),
        });
        return;
      }
      case "turn_end": {
        // A question is pending but the agent loop only stops by itself when every tool of the batch asked to
        // terminate. If ask_owner shared its batch with other tools, stop here, after all results are stored.
        if (this.question && !this.userAborted) {
          this.publishQuestion();
          void this.stopSession();
        }
        return;
      }
      default:
        return;
    }
  }

  private async drive(): Promise<void> {
    let session: AgentSession | undefined;
    try {
      const sessionDir = this.adapter.sessionDir();
      await mkdir(sessionDir, { recursive: true });
      const agentDir = this.adapter.agentDir();
      const rt = await this.adapter.modelRuntime();
      const model = this.resolveModel(rt);

      let sm: SessionManager;
      if (this.resumeHandle) {
        const h = this.resumeHandle;
        const file = h.sessionFile;
        if (h.agent !== "pi" || typeof file !== "string" || !file) throw new Error(`not a resumable pi handle: ${JSON.stringify(h)}`);
        if (!existsSync(file)) {
          throw new Error(`pi session file ${file} does not exist: the session was never persisted; start a new session`);
        }
        const header = readSessionHeader(file);
        if (typeof header === "string") throw new Error(`pi session file ${file}: ${header}`);
        if (header.id !== h.sessionId) {
          throw new Error(`pi session file ${file} is session ${String(header.id)}, not the handle's ${h.sessionId}`);
        }
        if (typeof header.cwd !== "string" || resolve(header.cwd) !== resolve(this.ws.path)) {
          throw new Error(`pi session ${h.sessionId} belongs to ${String(header.cwd)}, not workspace ${this.ws.path}`);
        }
        sm = SessionManager.open(file, sessionDir, this.ws.path);
      } else {
        sm = SessionManager.create(this.ws.path, sessionDir);
      }

      // The machine's own Pi settings (retry policy included), as the Pi CLI reads them.
      const settingsManager = SettingsManager.create(this.ws.path, agentDir);
      // The Pi CLI initialises the theme in every mode (watcher off outside interactive); extensions rely on it.
      initTheme(settingsManager.getTheme(), false);
      const append = [ASK_OWNER_PROMPT];
      if (this.spec.appendSystemPrompt) append.push(this.spec.appendSystemPrompt);
      const resourceLoader = new DefaultResourceLoader({
        cwd: this.ws.path,
        agentDir,
        settingsManager,
        noExtensions: this.adapter.options.loadExtensions === false,
        appendSystemPrompt: append,
      });
      await resourceLoader.reload();

      this.sm = sm;
      const loadErrors = resourceLoader.getExtensions().errors;
      if (loadErrors.length > 0) {
        throw new Error(`pi extension failed to load: ${loadErrors.map((e) => `${e.path}: ${e.error}`).join("; ")}`);
      }

      ({ session } = await createAgentSession({
        cwd: this.ws.path,
        agentDir,
        modelRuntime: rt,
        model,
        thinkingLevel: this.adapter.options.thinkingLevel ?? "low",
        sessionManager: sm,
        settingsManager,
        resourceLoader,
        customTools: this.buildTools(),
      }));
      this.session = session;
      this.guardRunStart(session);
      session.subscribe((e) => this.onSessionEvent(e));
      this.handle = { agent: "pi", sessionId: session.sessionId, sessionFile: session.sessionFile ?? "" };
      this.emit({ type: "session_started", handle: this.handle, model: `${model.provider}/${model.id}` });
      this.sessionReady();

      // The startup lifecycle the Pi CLI's print/rpc modes run before prompting: emits session_start to extensions
      // and runs their resource discovery. Without it extensions that initialise on session_start are half-started.
      // Extension errors (a throwing session_start handler) fail the run rather than being swallowed.
      const extensionErrors: string[] = [];
      const binding = session.bindExtensions({
        mode: "print",
        onError: (err) => extensionErrors.push(`${err.extensionPath} (${err.event}): ${err.error}`),
      });
      binding.catch(() => {});
      await Promise.race([binding, this.abortedPromise]);
      if (!this.userAborted && extensionErrors.length > 0) {
        throw new Error(`pi extension error on startup: ${extensionErrors.join("; ")}`);
      }

      let prompt: string;
      if (!this.resumeHandle) {
        prompt = this.spec.prompt;
      } else if (this.input && "answer" in this.input) {
        const pending = pendingQuestionId(sm);
        const { questionId, text } = this.input.answer;
        if (!pending || pending !== questionId) {
          throw new Error(
            pending
              ? `answer is for question "${questionId}" but the pending question is "${pending}"`
              : `answer is for question "${questionId}" but the session has no pending question`,
          );
        }
        prompt = `Answer from the owner to your question (${questionId}):\n${text}`;
      } else if (this.input && "prompt" in this.input) {
        prompt = this.input.prompt;
      } else {
        prompt =
          "Your previous run was interrupted. Check the current state of the workspace, then continue the task " +
          "from where you left off.";
      }

      if (!this.userAborted) {
        // Race the prompt against abort(): preflight (input hooks, auth) can be slow or stuck, and abort() must not
        // wait for it. The run-start guard above makes the abandoned prompt a no-op if it ever gets that far.
        const prompting = session.prompt(prompt, { expandPromptTemplates: false });
        prompting.catch(() => {});
        await Promise.race([prompting, this.abortedPromise]);
        // An abort during a live run: let the SDK finish stopping it (tools killed) before the session is disposed.
        if (this.userAborted) await this.stopSession();
        else if (this.modelError !== undefined) this.fail(this.modelError);
        else if (this.question && !this.publishQuestion()) this.fail("ask_owner's result was not persisted; no question was published");
      }
    } catch (e) {
      if (!this.userAborted) this.fail(e instanceof Error ? e.message : String(e));
    } finally {
      this.sessionReady();
      try {
        session?.dispose();
      } catch {
        // already torn down
      }
    }

    if (this.userAborted) this.settle("aborted", "aborted");
    else if (this.failure !== undefined) this.settle("failed", this.failure);
    else if (this.question) this.settle("waiting", this.question.text);
    else this.settle("completed", this.lastText);
  }
}

/**
 * The bash tool a Pi session gets: environment rebuilt from the allowlist, and commands that stay in the session's
 * process group (Pi's default puts each command in a new one, out of reach of the daemon's quiesce).
 */
export function createPiBashTool(cwd: string, specEnv: Record<string, string> | undefined) {
  return createBashToolDefinition(cwd, {
    operations: createGroupBoundBashOperations(),
    spawnHook: (ctx) => {
      const env: Record<string, string | undefined> = { ...safeEnv(specEnv ?? {}) };
      for (const k of PI_SESSION_VARS) if (ctx.env[k] !== undefined) env[k] = ctx.env[k];
      return { ...ctx, env };
    },
  });
}
