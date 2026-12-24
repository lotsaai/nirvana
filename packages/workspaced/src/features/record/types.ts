import type { AgentSessionId, CommitId, Grant, Model, Result, ExecutionId, LeaseId, QuestionId } from "@nirvana/nirvanad/model";
import type { executions, REPORT, ROLE, runs, STEP, STOP_REASON } from "./schema.ts";

export type Step = (typeof STEP)[number];
export type Execution = typeof executions.$inferSelect;

export type Usage = Result["usage"];
export type Role = (typeof ROLE)[number];
export type StopReason = (typeof STOP_REASON)[number];
export type Run = typeof runs.$inferSelect;

/** How the agent's work ended: with its result, or with a question. */
export type AgentEnd =
  | { kind: "completed"; summary: string; usage: Usage }
  | { kind: "failed"; summary: string; usage: Usage }
  | { kind: "question"; id: QuestionId; text: string; usage: Usage };

/** Finished work that is to be published: who did it, and from which commit. */
export type Work = {
  execution_id: ExecutionId;
  agent: string;
  agent_session_id: AgentSessionId;
  base: CommitId;
  end: Exclude<AgentEnd, { kind: "failed" }>;
};

export type ReportKind = (typeof REPORT)[number];
export type Report =
  | { kind: "job_started"; body: Model["jobStarted"] }
  | { kind: "job_publishing"; body: Record<string, never> }
  | { kind: "branch_pushed"; body: Model["branchPushed"] }
  | { kind: "job_published"; body: Model["jobPublished"] }
  | { kind: "job_finished"; body: Result };
export type PendingReport = Report & { executionId: ExecutionId; leaseId: LeaseId };

export type { Grant };
