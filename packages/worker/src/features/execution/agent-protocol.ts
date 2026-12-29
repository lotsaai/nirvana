import { encodeDef, parseAgentEvent } from "@nirvana/wire";
import type { AgentCommand, AgentEvent, AgentRunCommand } from "@nirvana/wire";
import type { JobRun, PublishingRun } from "./types.ts";

// The lines that an agent reads and writes (docs/design/wire-v0.md, 8.3).

const lineOf = (command: AgentCommand): string => `${encodeDef("AgentCommand", command)}\n`;

function commandOf(request: JobRun | PublishingRun, workspace: string, sessionDir: string): AgentRunCommand {
  const { agent, execution, prompt, session } = request;
  const mode = session === undefined ? ({ mode: "start" } as const) : ({ mode: "resume", session_id: session } as const);
  const common = { type: "run", agent, execution_id: execution, workspace, session_dir: sessionDir, prompt, ...mode } as const;
  if (request.role === "publishing") {
    return { ...common, role: "publishing", work_execution_id: request.workExecution, branch: request.branch };
  }
  const { model, thinkingEffort, reply } = request;
  return {
    ...common,
    role: "job",
    ...(model !== undefined && { model }),
    ...(thinkingEffort !== undefined && { thinking_effort: thinkingEffort }),
    ...(reply && { reply }),
  };
}

/** What an agent is told when it starts, in these folders. */
export const openingLines = (request: JobRun | PublishingRun, workspace: string, sessionDir: string): readonly string[] => [
  lineOf(commandOf(request, workspace, sessionDir)),
  ...(request.steer === undefined ? [] : [lineOf({ type: "steer", message: request.steer })]),
];

export const ABORT_LINE = lineOf({ type: "abort" });

/** Fails at the first line that is no event. */
export async function* readAgentEvents(output: AsyncIterable<Uint8Array>): AsyncGenerator<AgentEvent> {
  const decoder = new TextDecoder();
  let rest = "";
  for await (const chunk of output) {
    const lines = (rest + decoder.decode(chunk, { stream: true })).split("\n");
    // Without its line break, the last one was cut off, or goes on in the next chunk.
    rest = lines.pop() ?? "";
    for (const line of lines) if (line !== "") yield parseAgentEvent(line);
  }
}
