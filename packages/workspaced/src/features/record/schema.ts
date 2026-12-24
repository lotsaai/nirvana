import { sql } from "drizzle-orm";
import { check, integer, primaryKey, sqliteTable, text } from "drizzle-orm/sqlite-core";
import type { Grant, Result, AgentSessionId, CommitId, ExecutionId, LeaseId } from "@nirvana/nirvanad/model";
import type { Workspace } from "@nirvana/workspace";
import type { AgentEnd, Report, Usage, Work } from "./types.ts";

// worker.db: the record of work in flight and the reports the control plane has not answered (docs/design/v0.md, 5.4 and
// 5.9). The worker creates no ids: a job execution has the control plane's, and a report is named by its execution and kind.

/** The last step that a job execution completed. A restarted daemon continues after it. */
export const STEP = ["claimed", "prepared", "ended", "uploaded", "merged", "pushed", "finished"] as const;

/** Why the worker stopped a run. Recorded before it stops the run, so that a restarted daemon decides the same. */
export const STOP_REASON = ["hang", "cancel", "stale_lease"] as const;

export const AGENT = ["claude", "pi"] as const;
/** The agent that does the job, and the one that publishes its work. */
export const ROLE = ["job", "publishing"] as const;

/** In report order. */
export const REPORT = ["job_started", "job_publishing", "branch_pushed", "job_published", "job_finished"] as const;

const list = (values: readonly string[]) => sql.raw(values.map((v) => `'${v}'`).join(","));

export const executions = sqliteTable(
  "executions",
  {
    id: text().$type<ExecutionId>().primaryKey(),
    leaseId: text().$type<LeaseId>().notNull(),
    /** `settled`: job_finished has been answered. `lost`: the control plane refused the lease. */
    lease: text({ enum: ["held", "settled", "lost"] })
      .notNull()
      .default("held"),
    /** Seconds. */
    leaseTtl: integer().notNull(),
    /** What the claim gave: the job, and what it resumes or recovers from. */
    grant: text({ mode: "json" }).$type<Grant>().notNull(),
    step: text({ enum: STEP }).notNull().default("claimed"),
    workspace: text({ mode: "json" }).$type<Workspace & { baseRef: string }>(),
    /** Which of the accepted agents runs. Set with the workspace. */
    agent: text({ enum: AGENT }),
    /** The work of a lost worker, whose publication this job execution completes. Null when it publishes its own. */
    work: text({ mode: "json" }).$type<Work>(),
    branch: text(),
    commit: text().$type<CommitId>(),
    /** The final message, written by the publishing agent. */
    message: text(),
    result: text({ mode: "json" }).$type<Result>(),
  },
  (t) => [check("executions_step_ck", sql`${t.step} IN (${list(STEP)})`)],
);

/** One agent of a job execution: its session and its process (docs/design/v0.md, 5.9). */
export const runs = sqliteTable(
  "runs",
  {
    executionId: text().$type<ExecutionId>().notNull(),
    role: text({ enum: ROLE }).notNull(),
    agentSessionId: text().$type<AgentSessionId>(),
    // The identity of the child process, null when none is running. `pidStart` is field 22 of /proc/<pid>/stat.
    pid: integer(),
    pidStart: integer(),
    /** Resumes in a row without new progress of the agent. */
    resumes: integer().notNull().default(0),
    /** Set before the worker stops a run, and cleared when the next one starts. */
    stopReason: text({ enum: STOP_REASON }),
    /** Of the runs that have ended. */
    usage: text({ mode: "json" }).$type<Usage>().notNull(),
    end: text({ mode: "json" }).$type<AgentEnd>(),
  },
  (t) => [
    primaryKey({ columns: [t.executionId, t.role] }),
    check("runs_role_ck", sql`${t.role} IN (${list(ROLE)})`),
    check("runs_stop_ck", sql`${t.stopReason} IS NULL OR ${t.stopReason} IN (${list(STOP_REASON)})`),
  ],
);

/** A report stays here until the control plane has answered it. */
export const reports = sqliteTable(
  "reports",
  {
    executionId: text().$type<ExecutionId>().notNull(),
    kind: text({ enum: REPORT }).notNull(),
    leaseId: text().$type<LeaseId>().notNull(),
    body: text({ mode: "json" }).$type<Report["body"]>().notNull(),
  },
  (t) => [primaryKey({ columns: [t.executionId, t.kind] }), check("reports_kind_ck", sql`${t.kind} IN (${list(REPORT)})`)],
);
