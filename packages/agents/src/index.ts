import { statSync } from "node:fs";
import { join } from "node:path";
import type { Workspace } from "@nirvana/workspace";
import { claudeSessionFiles, createClaudeAdapter, readClaudeTranscript } from "./claude.ts";
import { createPiAdapter, piSessionFiles, readPiTranscript } from "./pi.ts";
import type { AgentAdapter, AgentKind, Transcript, AgentSessionId } from "./types.ts";

export type {
  AgentSessionId,
  CallId,
  QuestionId,
  AgentAdapter,
  AgentEvent,
  AgentKind,
  AgentStatus,
  JsonValue,
  SessionSpec,
  Transcript,
  Usage,
} from "./types.ts";

export type AgentOptions = {
  /** Claude Code model id or Pi's provider/model-id. */
  model?: string;
  /** Optional thinking effort for the harness. */
  thinkingEffort?: string;
  /** Environment of the agent and its tool commands, besides the allowlisted variables of this process. */
  env?: Record<string, string>;
  appendSystemPrompt?: string;
  /** The agent only reads files, asks nothing, and has no shell. It changes history through the tool `version_control`. */
  publishing?: boolean;
};

export const createAgent = (kind: AgentKind, opts: AgentOptions = {}): AgentAdapter =>
  kind === "claude" ? createClaudeAdapter(opts) : createPiAdapter(opts);

/** The session files of an agent session that ran in the workspace, or null when there are none. */
export const readTranscript = (kind: AgentKind, sessionId: AgentSessionId, ws: Workspace): Promise<Transcript | null> =>
  kind === "claude" ? readClaudeTranscript(sessionId, ws) : readPiTranscript(sessionId, ws);

const sessionFiles = (kind: AgentKind, sessionId: AgentSessionId, ws: Workspace) =>
  kind === "claude" ? claudeSessionFiles(sessionId, ws) : piSessionFiles(sessionId, ws);

/** Whether the harness has the session on disk with what it was asked: from then on it has a transcript and can be resumed. */
export async function isSessionStored(kind: AgentKind, sessionId: AgentSessionId, ws: Workspace): Promise<boolean> {
  const { dir, names } = await sessionFiles(kind, sessionId, ws);
  const [main] = names;
  if (main === undefined) return false;
  // The file of Pi has the prompt from the beginning. Claude Code writes other lines before it.
  return kind === "pi" || (await Bun.file(join(dir, main)).text()).includes('"type":"user"');
}

/** When the harness last wrote to the session's files, in epoch milliseconds. 0 when it has none. */
export async function sessionWrittenAt(kind: AgentKind, sessionId: AgentSessionId, ws: Workspace): Promise<number> {
  const { dir, names } = await sessionFiles(kind, sessionId, ws);
  return Math.max(0, ...names.map((name) => statSync(join(dir, name), { throwIfNoEntry: false })?.mtimeMs ?? 0));
}
