import type { AgentEvent, AgentSessionId } from "@nirvana/agents";
import type { Usage } from "../record";
import type { LoggedEvent } from "./types.ts";

/** What the events of one run say. Rebuilt from its file after a restart of the daemon. */
export type Progress = {
  sessionId: AgentSessionId | null;
  /** When something new last came from the agent. */
  outputAt: number;
  /** Text, a tool call or a tool result: a resume was not in vain. */
  progressed: boolean;
  /** Tool calls without a result, and when something last came from each. */
  calls: Map<string, { name: string; at: number }>;
  usage: Usage;
  /** The event that ends a run. */
  last: Extract<AgentEvent, { type: "question" | "result" }> | null;
};

export const newProgress = (startedAt: number): Progress => ({
  sessionId: null,
  outputAt: startedAt,
  progressed: false,
  calls: new Map(),
  usage: { input_tokens: 0, output_tokens: 0 },
  last: null,
});

export function addUsage(a: Usage, b: Usage): Usage {
  const cost = a.cost_usd === undefined && b.cost_usd === undefined ? {} : { cost_usd: (a.cost_usd ?? 0) + (b.cost_usd ?? 0) };
  return { input_tokens: a.input_tokens + b.input_tokens, output_tokens: a.output_tokens + b.output_tokens, ...cost };
}

export function apply(p: Progress, { at, event }: LoggedEvent): void {
  switch (event.type) {
    case "message":
      p.outputAt = at;
      p.progressed = true;
      return;
    case "tool_call":
      p.outputAt = at;
      p.progressed = true;
      p.calls.set(event.callId, { name: event.name, at });
      return;
    case "tool_result":
      p.outputAt = at;
      p.progressed = true;
      p.calls.delete(event.callId);
      return;
    case "usage": {
      const cost = event.costUsd === undefined ? {} : { cost_usd: event.costUsd };
      p.usage = addUsage(p.usage, { input_tokens: event.inputTokens, output_tokens: event.outputTokens, ...cost });
      return;
    }
    case "status": {
      if (event.status === "session_started") p.sessionId = event.sessionId;
      // That a tool is still running is not new output.
      if (event.status !== "tool_output") return;
      p.outputAt = at;
      const call = p.calls.get(event.callId);
      if (call) call.at = at;
      return;
    }
    case "question":
    case "result":
      p.last = event;
  }
}

/** Null while the agent is not hung. `steer` is set when a tool call hangs. */
export function findHang(p: Progress, idleMs: number, now: number): { steer?: string } | null {
  const hung = [...p.calls].filter(([, call]) => now - call.at >= idleMs);
  if (hung.length > 0) {
    const names = hung.map(([id, { name }]) => `${name} (${id})`).join(", ");
    return {
      steer:
        `These tool calls were stopped because they ran for ${idleMs / 1000} seconds without any output: ${names}. ` +
        "Do not repeat them in the same way. Continue the task.",
    };
  }
  return now - p.outputAt >= idleMs ? {} : null;
}
