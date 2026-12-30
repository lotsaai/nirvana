import { statSync } from "node:fs";
import { join } from "node:path";
import type { Workspace } from "@nirvana/workspace";
import { claudeSessionDirectory, claudeSessionFiles, createClaudeAdapter, readClaudeTranscript } from "./claude.ts";
import { createPiAdapter, piSessionDirectory, piSessionFiles, readPiTranscript } from "./pi.ts";
import type { AgentAdapter, AgentKind, AgentOptions, AgentSessionId, Transcript } from "./types.ts";

export type {
  AgentOptions,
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
  TranscriptInput,
  Usage,
} from "./types.ts";
export { agentSessionId, questionId } from "./validators.ts";

export const createAgent = (kind: AgentKind, opts: AgentOptions = {}): AgentAdapter =>
  kind === "claude" ? createClaudeAdapter(opts) : createPiAdapter(opts);

/** The live native session directory, including while the child is unresponsive. */
export const sessionDirectory = (kind: AgentKind, ws: Workspace, opts: AgentOptions): string =>
  kind === "claude" ? claudeSessionDirectory(ws, opts.env) : piSessionDirectory(ws, opts);

/** The session files of an agent session that ran in the workspace, or null when there are none. */
export const readTranscript = (
  kind: AgentKind,
  sessionId: AgentSessionId,
  ws: Workspace,
  opts: Pick<AgentOptions, "env" | "sessionDir"> = {},
): Promise<Transcript | null> =>
  kind === "claude" ? readClaudeTranscript(sessionId, ws, opts.env) : readPiTranscript(sessionId, ws, opts);

const sessionFiles = (kind: AgentKind, sessionId: AgentSessionId, ws: Workspace, opts: Pick<AgentOptions, "env" | "sessionDir">) =>
  kind === "claude" ? claudeSessionFiles(sessionId, ws, opts.env) : piSessionFiles(sessionId, ws, opts);

/** Whether the harness has the session on disk with what it was asked: from then on it has a transcript and can be resumed. */
export async function isSessionStored(
  kind: AgentKind,
  sessionId: AgentSessionId,
  ws: Workspace,
  opts: Pick<AgentOptions, "env" | "sessionDir"> = {},
): Promise<boolean> {
  const { dir, names } = await sessionFiles(kind, sessionId, ws, opts);
  const [main] = names;
  if (main === undefined) return false;
  // The file of Pi has the prompt from the beginning. Claude Code writes other lines before it.
  return kind === "pi" || (await Bun.file(join(dir, main)).text()).includes('"type":"user"');
}

/** When the harness last wrote to the session's files, in epoch milliseconds. 0 when it has none. */
export async function sessionWrittenAt(
  kind: AgentKind,
  sessionId: AgentSessionId,
  ws: Workspace,
  opts: Pick<AgentOptions, "env" | "sessionDir"> = {},
): Promise<number> {
  const { dir, names } = await sessionFiles(kind, sessionId, ws, opts);
  let latest = 0;
  for (const name of names) latest = Math.max(latest, statSync(join(dir, name), { throwIfNoEntry: false })?.mtimeMs ?? 0);
  return latest;
}
