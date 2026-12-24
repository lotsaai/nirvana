import { sql } from "drizzle-orm";
import { check, index, integer, sqliteTable, text, uniqueIndex, type AnySQLiteColumn } from "drizzle-orm/sqlite-core";
import {
  JOB_STATUS,
  PUBLICATION,
  RELEASE_REASON,
  TERMINAL_STATUS,
  type RequiredTags,
  type Result,
  type WorkerTags,
  type Workspace,
  type AgentSessionId,
  type CommentId,
  type CommitId,
  type ExecutionId,
  type JobId,
  type LeaseId,
  type WorkerId,
} from "../contract";

// The control object's storage (docs/design/v0.md, 5.2). Every primary key is a UUID v7 and the only source of order.
// `*_at` columns are epoch milliseconds and are data: nothing is ordered by them.

const list = (values: readonly string[]) => sql.raw(values.map((v) => `'${v}'`).join(","));

export const workers = sqliteTable(
  "workers",
  {
    id: text().$type<WorkerId>().primaryKey(),
    host: text().notNull(),
    /** sha256 of the worker's token; the token itself is never stored. */
    token: text().notNull(),
    // As stated when the worker last opened its socket; null before that. The queue never reads them.
    version: text(),
    tags: text({ mode: "json" }).$type<WorkerTags>(),
    capacity: integer(),
  },
  (t) => [uniqueIndex("workers_token").on(t.token)],
);

export const jobs = sqliteTable(
  "jobs",
  {
    id: text().$type<JobId>().primaryKey(),
    key: text(),
    title: text().notNull(),
    prompt: text().notNull(),
    repo: text().notNull(),
    baseRef: text(),
    targetPr: text(),
    targetBranch: text(),
    requiredTags: text({ mode: "json" }).$type<RequiredTags>().notNull().default({}),
    priority: integer().notNull().default(50),
    weight: integer().notNull().default(1),
    /** Seconds. */
    idleTimeout: integer().notNull().default(3600),
    replyId: text()
      .$type<CommentId>()
      .references((): AnySQLiteColumn => comments.id),
    status: text({ enum: JOB_STATUS }).notNull().default("queued"),
    createdAt: integer().notNull(),
  },
  (t) => [
    check("jobs_status_ck", sql`${t.status} IN (${list(JOB_STATUS)})`),
    check("jobs_target_ck", sql`${t.targetPr} IS NULL OR ${t.targetBranch} IS NULL`),
    uniqueIndex("jobs_key").on(t.key),
    // A PR has at most one job that has not ended.
    uniqueIndex("jobs_one_per_pr")
      .on(t.targetPr)
      .where(sql`${t.targetPr} IS NOT NULL AND ${t.status} NOT IN (${list(TERMINAL_STATUS)})`),
    index("jobs_status").on(t.status),
    index("jobs_reply").on(t.replyId),
  ],
);

export const leases = sqliteTable(
  "leases",
  {
    /** Also the lease token. */
    id: text().$type<LeaseId>().primaryKey(),
    jobId: text()
      .$type<JobId>()
      .notNull()
      .references(() => jobs.id),
    workerId: text()
      .$type<WorkerId>()
      .notNull()
      .references(() => workers.id),
    expiresAt: integer().notNull(),
    releasedAt: integer(),
    releaseReason: text({ enum: RELEASE_REASON }),
    createdAt: integer().notNull(),
  },
  (t) => [
    check("leases_release_ck", sql`(${t.releasedAt} IS NULL) = (${t.releaseReason} IS NULL)`),
    check("leases_reason_ck", sql`${t.releaseReason} IS NULL OR ${t.releaseReason} IN (${list(RELEASE_REASON)})`),
    uniqueIndex("leases_one_unreleased")
      .on(t.jobId)
      .where(sql`${t.releasedAt} IS NULL`),
    index("leases_expiry")
      .on(t.expiresAt)
      .where(sql`${t.releasedAt} IS NULL`),
  ],
);

export const executions = sqliteTable(
  "executions",
  {
    id: text().$type<ExecutionId>().primaryKey(),
    jobId: text()
      .$type<JobId>()
      .notNull()
      .references(() => jobs.id),
    workerId: text()
      .$type<WorkerId>()
      .notNull()
      .references(() => workers.id),
    leaseId: text()
      .$type<LeaseId>()
      .notNull()
      .references(() => leases.id),
    // Null until `job_started` is accepted.
    agent: text(),
    agentSessionId: text().$type<AgentSessionId>(),
    workspace: text({ mode: "json" }).$type<Workspace>(),
    lastActivityAt: integer().notNull(),
    /** The last publication step recorded for this job execution. */
    publication: text({ enum: PUBLICATION }),
    // As reported by `branch_pushed`, and confirmed with the PR by `job_published`.
    branch: text(),
    commit: text().$type<CommitId>(),
    pr: text(),
    result: text({ mode: "json" }).$type<Result>(),
    createdAt: integer().notNull(),
  },
  (t) => [uniqueIndex("executions_lease").on(t.leaseId), index("executions_job").on(t.jobId)],
);

export const comments = sqliteTable(
  "comments",
  {
    id: text().$type<CommentId>().primaryKey(),
    jobId: text()
      .$type<JobId>()
      .notNull()
      .references(() => jobs.id),
    author: text({ enum: ["agent", "admin"] }).notNull(),
    text: text().notNull(),
    createdAt: integer().notNull(),
  },
  (t) => [index("comments_job").on(t.jobId)],
);
