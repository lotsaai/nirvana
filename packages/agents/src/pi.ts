import { mkdir } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, join } from "node:path";
import {
  createAgentSession,
  createBashToolDefinition,
  createReadOnlyTools,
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
import { z } from "zod";
import { createGroupBoundBashOperations } from "./pi-shell.ts";
import { Queue } from "./queue.ts";
import { findPiSession, restoreTranscript } from "./transcript.ts";
import type {
  AgentAdapter,
  AgentEvent,
  AgentOptions,
  AgentSessionId,
  JsonValue,
  QuestionId,
  Transcript,
  TranscriptInput,
} from "./types.ts";
import { agentSessionId, callId, questionId, sdkToolInput } from "./validators.ts";
import { createVersionControlTool, JOB_RULES, VERSION_CONTROL, type VersionControlInput } from "./version-control.ts";

// Drives Pi through `createAgentSession`. Like the Pi CLI, a session loads the machine's own setup: settings, context
// files, skills and extensions. Extensions run in this process, so the caller gives each run a process of its own with
// a scrubbed environment. Tool commands get the allowlisted environment only.

type SessionOptions = NonNullable<Parameters<typeof createAgentSession>[0]>;
type PiModel = NonNullable<SessionOptions["model"]>;

const PI_THINKING_LEVELS: readonly NonNullable<SessionOptions["thinkingLevel"]>[] = [
  "off",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
];

function piThinkingLevel(value: string): NonNullable<SessionOptions["thinkingLevel"]> {
  const match = PI_THINKING_LEVELS.find((l) => l === value);
  if (!match) throw new Error(`thinking_effort "${value}" is not recognized by pi`);
  return match;
}
const ASK_OWNER_TOOL = "ask_owner";
const ASK_OWNER_PROMPT =
  "When you are blocked and need a decision or information only the owner can give, call ask_owner with every question " +
  "and its optional answer options in one request. The session pauses until the owner answers. Do not guess.";
const CONTINUE =
  "Your previous run was interrupted. Check the current state of the workspace, then continue the task from where you left off.";
/** The variables of Pi that tool commands see. */
const PI_SESSION_VARS = ["PI_SESSION_ID", "PI_SESSION_FILE", "PI_PROVIDER", "PI_MODEL", "PI_REASONING_LEVEL"];
/** How often a message that is being written is reported, in milliseconds. */
const OUTPUT_EVERY = 250;

export type PiAdapterOptions = AgentOptions & {
  readonly thinkingLevel?: SessionOptions["thinkingLevel"];
  /** Pi's configuration. Default `~/.pi/agent`. */
  readonly agentDir?: string;
  /** For tests: models that need no login. */
  readonly modelRuntime?: ModelRuntime;
};

const sessionRoot = (opts: Pick<PiAdapterOptions, "sessionDir">) =>
  opts.sessionDir ?? join(process.env.HOME ?? homedir(), ".nirvana", "sessions", "pi");

export const piSessionDirectory = (ws: Workspace, opts: Pick<PiAdapterOptions, "sessionDir">): string =>
  join(sessionRoot(opts), basename(ws.path));

/** The session file, by its path in `dir`. None when the session has no file. */
export async function piSessionFiles(
  sessionId: AgentSessionId,
  ws: Workspace,
  opts: Pick<PiAdapterOptions, "sessionDir"> = {},
): Promise<{ dir: string; names: string[] }> {
  const dir = piSessionDirectory(ws, opts);
  const name = await findPiSession(dir, sessionId);
  return { dir, names: name ? [name] : [] };
}

/** The session file, or null when the session has none. */
export async function readPiTranscript(
  sessionId: AgentSessionId,
  ws: Workspace,
  opts: Pick<PiAdapterOptions, "sessionDir"> = {},
): Promise<Transcript | null> {
  const { dir, names } = await piSessionFiles(sessionId, ws, opts);
  const [name] = names;
  return name ? { [name.replaceAll("\\", "/")]: await Bun.file(join(dir, name)).text() } : null;
}

const utf8 = new TextDecoder("utf-8", { fatal: true });

/** Pi refuses to continue a session in another directory than the one in its header. */
function moveSession(transcript: TranscriptInput, cwd: string, sessionId: AgentSessionId): { name: string; moved: Transcript } {
  const [entry, ...others] = Object.entries(transcript);
  if (!entry || others.length > 0) throw new Error("the transcript of a pi session is one file");
  const [name, raw] = entry;
  const text = typeof raw === "string" ? raw : utf8.decode(raw);
  const end = text.indexOf("\n");
  const header: JsonValue = JSON.parse(end < 0 ? text : text.slice(0, end));
  if (header === null || typeof header !== "object" || Array.isArray(header) || header.type !== "session")
    throw new Error("the transcript does not start with a pi session header");
  if (header.id !== sessionId) throw new Error(`pi session ${sessionId} contains session ${JSON.stringify(header.id)}`);
  return { name, moved: { [name]: JSON.stringify({ ...header, cwd }) + (end < 0 ? "\n" : text.slice(end)) } };
}

function textOf(content: string | { type: string; text?: string }[] | undefined): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  let text = "";
  for (const c of content) if (c && c.type === "text" && typeof c.text === "string") text += c.text;
  return text;
}

/** Split "provider/model-id" at the first slash. */
function parseModelRef(ref: string): { provider: string; id: string } | undefined {
  const i = ref.indexOf("/");
  if (i <= 0 || i === ref.length - 1) return undefined;
  return { provider: ref.slice(0, i), id: ref.slice(i + 1) };
}

type Question = Omit<Extract<AgentEvent, { type: "question" }>, "type">;
const ownerQuestion = z.object({
  text: z.string().min(1).describe("The question."),
  options: z.array(z.string().min(1)).optional().describe("Suggested answers to this question."),
});
const ownerQuestions = z.object({ questions: z.array(ownerQuestion).min(1) });
const savedQuestionId = { questionId: z.string().min(1) };
const savedQuestion = z.union([ownerQuestions.extend(savedQuestionId), ownerQuestion.extend(savedQuestionId)]);
const questionItems = (items: z.infer<typeof ownerQuestions>["questions"]): Question["questions"] =>
  items.map(({ text, options }) => ({ text, ...(options?.length ? { options } : {}) }));

function appendQuestion(previous: Question | undefined, current: Question): Question {
  if (!previous) return current;
  return { questionId: previous.questionId, questions: [...previous.questions, ...current.questions] };
}

/**
 * The questions that a saved session has asked, and the one that no later user message has answered. They come from the
 * successful ask_owner tool results on the active branch, so they survive the run and its process, and agree with what the
 * run published even when one assistant message called ask_owner several times.
 */
function questionsOf(sm: SessionManager): { asked: Set<QuestionId>; pending?: Question } {
  const asked = new Set<QuestionId>();
  let pending: Question | undefined;
  for (const entry of sm.getBranch()) {
    if (entry.type !== "message") continue;
    const m = entry.message;
    if (m.role === "user") pending = undefined;
    else if (m.role === "toolResult" && m.toolName === ASK_OWNER_TOOL && !m.isError) {
      const details = savedQuestion.parse(m.details);
      const items = "questions" in details ? details.questions : [details];
      pending = appendQuestion(pending, { questionId: questionId(details.questionId), questions: questionItems(items) });
      asked.add(pending.questionId);
    }
  }
  return { asked, ...(pending ? { pending } : {}) };
}

/** The restrictions of the publishing agent. It loads no extensions either: one could replace a tool that is listed here. */
function publishingTools(
  ws: Workspace,
  { env, workExecution }: Extract<PiAdapterOptions, { publishing: true }>,
): Pick<SessionOptions, "tools" | "excludeTools" | "customTools"> {
  const call = createVersionControlTool(ws, env, workExecution);
  // An error in `execute` marks the tool result as one.
  const versionControl: ToolDefinition = {
    name: VERSION_CONTROL.name,
    label: "Version control",
    description: VERSION_CONTROL.description,
    promptSnippet: "Look at the changes, commit them, and merge",
    parameters: z.toJSONSchema(z.object(VERSION_CONTROL.input)) as ToolDefinition["parameters"],
    execute: async (_id, params: VersionControlInput) => ({ content: [{ type: "text", text: await call(params) }], details: {} }),
  };
  const customTools = [versionControl];
  const readOnly = createReadOnlyTools(ws.path);
  return { tools: [...readOnly, ...customTools].map((t) => t.name), excludeTools: ["mcp__*"], customTools };
}

/** Pi's own type for an entry that the model does not see. */
const PROMPT_ENTRY = "nirvana_prompt";

/**
 * A new session, whose file exists from the beginning: an agent that is stopped before its first message leaves a
 * transcript too, and can be resumed. Pi itself would write the file with that message. The prompt is in the file, because
 * the message with it may never be.
 */
async function createSession(cwd: string, dir: string, prompt: string): Promise<SessionManager> {
  const created = SessionManager.create(cwd, dir);
  const file = created.getSessionFile();
  if (!file) throw new Error("the pi session has no file");
  created.appendCustomEntry(PROMPT_ENTRY, { prompt });
  await Bun.write(file, [created.getHeader(), ...created.getEntries()].map((entry) => `${JSON.stringify(entry)}\n`).join(""));
  return SessionManager.open(file, dir);
}

/** The prompt of a session that has no message from the user yet. */
function undeliveredPrompt(sm: SessionManager): string | undefined {
  let prompt: string | undefined;
  for (const entry of sm.getBranch()) {
    if (entry.type === "message" && entry.message.role === "user") return undefined;
    if (entry.type === "custom" && entry.customType === PROMPT_ENTRY) ({ prompt } = entry.data as { prompt: string });
  }
  return prompt;
}

export function createPiAdapter(opts: PiAdapterOptions = {}): AgentAdapter {
  const agentDir = opts.agentDir ?? getAgentDir();
  const events = new Queue<AgentEvent>();
  const steers: string[] = [];
  let phase: "new" | "running" | "ended" = "new";
  let session: AgentSession | undefined;
  let sm: SessionManager | undefined;
  let reply: { questionId: QuestionId; text: string } | undefined;
  let question: Question | undefined;
  let modelError: string | undefined;
  let payloadError: Error | undefined;
  let lastText = "";
  let isAborted = false;
  /** `agent_settled` has arrived since the prompt: the agent has run, and its run is over. */
  let isSettled = false;
  let reportedAt = 0;
  let signalAbort = () => {};
  const aborted = new Promise<void>((resolve) => (signalAbort = resolve));

  function resolveExplicitModel(rt: ModelRuntime, ref: string): PiModel {
    const parsed = parseModelRef(ref);
    if (!parsed) throw new Error(`model "${ref}" is not recognized by pi (must be provider-qualified, e.g. provider/model)`);
    const model = rt.getPhysicalModel(parsed.provider, parsed.id);
    if (!model) throw new Error(`model "${ref}" is not known to the pi model runtime`);
    return model as PiModel;
  }

  const askOwner: ToolDefinition = {
    name: ASK_OWNER_TOOL,
    label: "Ask owner",
    description:
      "Ask the human owner a question and pause until they answer. Use when blocked on a decision or information " +
      "only they have. The answer arrives as the next user message.",
    promptSnippet: "Ask the owner a question and pause until answered",
    parameters: z.toJSONSchema(ownerQuestions) as ToolDefinition["parameters"],
    async execute(toolCallId, params: z.infer<typeof ownerQuestions>) {
      const { questions } = ownerQuestions.parse(params);
      const sent: Question = { questionId: questionId(toolCallId), questions: questionItems(questions) };
      question = appendQuestion(question, sent);
      return {
        content: [{ type: "text", text: "Question sent to the owner; the answer will follow as the next user message." }],
        details: sent,
        terminate: true,
      };
    },
  };

  function onEvent(event: AgentSessionEvent): void {
    if (payloadError) return;
    switch (event.type) {
      case "message_update":
        if (event.message.role !== "assistant" || Date.now() - reportedAt < OUTPUT_EVERY) return;
        reportedAt = Date.now();
        return events.push({ type: "status", status: "output" });
      case "message_end": {
        const m = event.message;
        if (m.role !== "assistant") return;
        const text = textOf(m.content).trim();
        if (text) {
          lastText = text;
          events.push({ type: "message", text });
        }
        // Pi runs no tool of a message that failed.
        const ran = m.stopReason !== "error" && m.stopReason !== "aborted";
        for (const block of m.content) {
          if (!ran || block.type !== "toolCall") continue;
          const parsed = sdkToolInput.safeParse(block.arguments);
          if (!parsed.success) {
            payloadError = parsed.error;
            void session?.abort().catch(() => {});
            return;
          }
          events.push({ type: "tool_call", callId: callId(block.id), name: block.name, input: parsed.data });
        }
        const { input, cacheRead, cacheWrite, output, cost } = m.usage;
        events.push({ type: "usage", inputTokens: input + cacheRead + cacheWrite, outputTokens: output, costUsd: cost.total });
        // Pi may retry: the run failed only if this is still the last outcome when the run ends.
        modelError = m.stopReason === "error" ? m.errorMessage || "model request failed" : undefined;
        return;
      }
      case "tool_execution_update":
        return events.push({ type: "status", status: "tool_output", callId: callId(event.parentToolCallId ?? event.toolCallId) });
      case "tool_execution_end":
        if (event.parentToolCallId) return;
        return events.push({
          type: "tool_result",
          callId: callId(event.toolCallId),
          isError: event.isError,
          output: textOf(event.result?.content),
        });
      case "auto_retry_start":
        return events.push({ type: "status", status: "retrying", attempt: event.attempt, message: event.errorMessage });
      case "agent_start":
        return events.push({ type: "status", status: "running" });
      case "agent_settled":
        isSettled = true;
        return events.push({ type: "status", status: "idle" });
      case "turn_end":
        // Pi ends the run by itself only if every tool of the batch asked for it.
        if (question && !isAborted) void session?.abort().catch(() => {});
        return;
      default:
    }
  }

  /**
   * The checks before a run (input hooks, sign-in) come before Pi marks the run as active, and an abort in that time is
   * forgotten. So the abort is enforced here, where every model request starts.
   */
  function guardStart({ agent }: AgentSession): void {
    const prompt = agent.prompt.bind(agent);
    const resumeLoop = agent.continue.bind(agent);
    const refused = () => Promise.reject(new Error("aborted before the run started"));
    agent.prompt = ((...args: Parameters<typeof prompt>) => (isAborted ? refused() : prompt(...args))) as typeof agent.prompt;
    agent.continue = () => (isAborted ? refused() : resumeLoop());
  }

  async function open(ws: Workspace, manager: SessionManager): Promise<AgentSession> {
    const modelRuntime =
      opts.modelRuntime ??
      (await ModelRuntime.create({ authPath: join(agentDir, "auth.json"), modelsPath: join(agentDir, "models.json") }));
    const settingsManager = SettingsManager.create(ws.path, agentDir, { projectTrusted: !opts.publishing });
    const model = opts.model === undefined ? undefined : resolveExplicitModel(modelRuntime, opts.model);
    initTheme(settingsManager.getTheme(), false); // extensions rely on it
    const resourceLoader = new DefaultResourceLoader({
      cwd: ws.path,
      agentDir,
      settingsManager,
      noExtensions: opts.publishing === true,
      appendSystemPrompt: [
        ...(opts.publishing ? [] : [JOB_RULES, ASK_OWNER_PROMPT]),
        ...(opts.appendSystemPrompt ? [opts.appendSystemPrompt] : []),
      ],
    });
    await resourceLoader.reload();
    const { errors } = resourceLoader.getExtensions();
    if (errors.length > 0) throw new Error(`pi extension failed to load: ${errors.map((e) => `${e.path}: ${e.error}`).join("; ")}`);
    const thinkingLevel =
      opts.thinkingEffort === undefined
        ? (opts.thinkingLevel ?? settingsManager.getDefaultThinkingLevel())
        : piThinkingLevel(opts.thinkingEffort);
    const created = await createAgentSession({
      cwd: ws.path,
      agentDir,
      modelRuntime,
      ...(model === undefined ? {} : { model }),
      ...(thinkingLevel === undefined ? {} : { thinkingLevel }),
      sessionManager: manager,
      settingsManager,
      resourceLoader,
      ...(opts.publishing
        ? publishingTools(ws, opts)
        : // A tool with the name of Pi's own bash tool replaces it.
          { customTools: [createPiBashTool(ws.path, opts.env) as ToolDefinition, askOwner] }),
    });
    session = created.session;
    const activeModel = session.model;
    if (!activeModel || (model === undefined && activeModel.provider === "unknown" && activeModel.id === "unknown")) {
      throw new Error(created.modelFallbackMessage ?? "no pi model is available");
    }
    if (opts.thinkingEffort !== undefined && session.thinkingLevel !== thinkingLevel) {
      throw new Error(`thinking_effort "${opts.thinkingEffort}" was changed to "${session.thinkingLevel}" by pi`);
    }
    guardStart(session);
    session.subscribe(onEvent);
    events.push({
      type: "status",
      status: "session_started",
      sessionId: agentSessionId(session.sessionId),
      model: `${activeModel.provider}/${activeModel.id}`,
    });
    // As the Pi CLI does before it prompts: extensions initialise on session_start.
    const extensionErrors: string[] = [];
    const binding = session.bindExtensions({
      mode: "print",
      onError: (e) => extensionErrors.push(`${e.extensionPath} (${e.event}): ${e.error}`),
    });
    binding.catch(() => {});
    await Promise.race([binding, aborted]);
    if (extensionErrors.length > 0) throw new Error(`pi extension error on startup: ${extensionErrors.join("; ")}`);
    return session;
  }

  /** The message that a resumed session continues with, or the question that it still waits on. */
  function continueWith(manager: SessionManager): string | Question {
    const { asked, pending } = questionsOf(manager);
    if (!pending) {
      if (reply && !asked.has(reply.questionId)) throw new Error(`the pi session did not ask question ${reply.questionId}`);
      const undelivered = undeliveredPrompt(manager);
      if (undelivered !== undefined) return [undelivered, ...steers.splice(0)].join("\n\n");
      return steers.length ? steers.splice(0).join("\n\n") : CONTINUE;
    }
    if (reply?.questionId === pending.questionId) {
      return [`Answer from the owner to your question (${pending.questionId}):\n${reply.text}`, ...steers.splice(0)].join("\n\n");
    }
    if (reply && !asked.has(reply.questionId)) {
      throw new Error(`the reply is to question ${reply.questionId}, but ${pending.questionId} is pending`);
    }
    // The run that asked it ended before it had reported it.
    return pending;
  }

  async function drive(
    ws: Workspace,
    prepare: (dir: string) => Promise<{ manager: SessionManager; prompt: string | Question }>,
  ): Promise<AgentEvent> {
    try {
      const dir = piSessionDirectory(ws, opts);
      await mkdir(dir, { recursive: true });
      const { manager, prompt } = await prepare(dir);
      if (typeof prompt !== "string" && !isAborted) {
        events.push({ type: "status", status: "session_started", sessionId: agentSessionId(manager.getSessionId()) });
        return { type: "question", ...prompt };
      }
      sm = manager;
      const opened = await open(ws, manager);
      if (!isAborted && typeof prompt === "string") {
        isSettled = false; // an extension may have started a run of its own
        const prompting = opened.prompt(prompt, { expandPromptTemplates: false });
        prompting.catch(() => {});
        for (const text of steers.splice(0)) await opened.steer(text);
        await Promise.race([prompting, aborted]);
      }
      if (isAborted) return { type: "result", outcome: "aborted", summary: "aborted" };
      if (payloadError) throw payloadError;
      if (question) {
        // A resume depends on the stored result of the tool call.
        if (questionsOf(sm).pending?.questionId !== question.questionId) throw new Error("the question was not stored in the pi session");
        return { type: "question", ...question };
      }
      if (modelError !== undefined) throw new Error(modelError);
      // An extension can take the prompt for itself, and Pi then returns without having run the agent.
      if (!isSettled) throw new Error("pi did not run the agent: an extension has handled the prompt");
      return { type: "result", outcome: "completed", summary: lastText };
    } catch (e) {
      if (isAborted) return { type: "result", outcome: "aborted", summary: "aborted" };
      return { type: "result", outcome: "failed", summary: e instanceof Error ? e.message : String(e) };
    }
  }

  async function* run(ws: Workspace, prepare: Parameters<typeof drive>[1]): AsyncGenerator<AgentEvent> {
    if (phase !== "new") throw new Error("an adapter drives one run");
    phase = "running";
    void drive(ws, prepare).then((last) => {
      phase = "ended";
      session?.dispose();
      events.push(last);
      events.close();
    });
    yield* events;
  }

  return {
    start: (spec, ws) => run(ws, async (dir) => ({ manager: await createSession(ws.path, dir, spec.prompt), prompt: spec.prompt })),
    resume: (sessionId, ws, transcript) =>
      run(ws, async (dir) => {
        let name = await findPiSession(dir, sessionId);
        if (!name && transcript) {
          const moved = moveSession(transcript, ws.path, sessionId);
          await restoreTranscript(dir, moved.name, moved.moved);
          name = await findPiSession(dir, sessionId);
        }
        if (!name) throw new Error(`pi session ${sessionId} does not exist in ${dir}`);
        const manager = SessionManager.open(join(dir, name), dir);
        const actual = manager.getSessionId();
        if (actual !== sessionId) throw new Error(`pi session ${sessionId} contains session ${actual}`);
        return { manager, prompt: continueWith(manager) };
      }),
    async fork(sessionId, atMessage) {
      const root = sessionRoot(opts);
      const name = await findPiSession(root, sessionId);
      if (!name) throw new Error(`pi session ${sessionId} does not exist in ${root}`);
      const path = join(root, name);
      const manager = SessionManager.open(path, join(path, ".."));
      const at = atMessage ?? manager.getLeafId();
      if (!at || !manager.createBranchedSession(at)) throw new Error(`pi session ${sessionId} has nothing to fork`);
      return agentSessionId(manager.getSessionId());
    },
    async steer(msg) {
      if (phase === "ended") throw new Error("the run has ended");
      if (session && phase === "running") await session.steer(msg);
      else steers.push(msg);
    },
    async answer(questionId, text) {
      if (phase !== "new") throw new Error("answer a question before the run starts");
      reply = { questionId, text };
    },
    async abort() {
      if (phase === "ended") return;
      isAborted = true;
      // Lets Pi stop its tools, but does not wait for a sign-in that hangs.
      if (session) {
        const deadline = Promise.withResolvers<null>();
        const timer = setTimeout(() => deadline.resolve(null), 5000);
        try {
          await Promise.race([session.abort().catch(() => {}), deadline.promise]);
        } finally {
          clearTimeout(timer);
        }
      }
      signalAbort();
    },
  };
}

/**
 * The bash tool a Pi session gets: environment rebuilt from the allowlist, and commands that stay in the session's
 * process group (Pi's default puts each command in a new one).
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
