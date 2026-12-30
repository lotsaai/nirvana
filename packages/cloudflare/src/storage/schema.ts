import type { Attempt } from "@nirvana/control-plane";
import type { CommentId, ExecutionId, IdempotencyKey, JobId, JobStatus, LeaseId, WorkerId } from "@nirvana/wire";
import { sql } from "drizzle-orm";
import { check, index, integer, primaryKey, sqliteTable, text, uniqueIndex } from "drizzle-orm/sqlite-core";

export const workers = sqliteTable("workers", {
  id: text().$type<WorkerId>().primaryKey(),
  tokenHash: text("token_hash").notNull().unique(),
  payload: text(),
});

export const jobs = sqliteTable(
  "jobs",
  {
    id: text().$type<JobId>().primaryKey(),
    key: text().$type<IdempotencyKey>().unique(),
    status: text().$type<JobStatus>().notNull(),
    replyId: text("reply_id").$type<CommentId>(),
    payload: text(),
  },
  (table) => [
    index("jobs_status").on(table.status, table.id),
    index("jobs_reply").on(table.replyId, table.id),
    check(
      "jobs_status_valid",
      sql`${table.status} in ('queued', 'leased', 'running', 'publishing', 'cancelling', 'completed', 'failed', 'cancelled', 'input_required')`,
    ),
  ],
);

export const isUnreleased = sql`lease in ('active', 'expired')`;

// A lease and execution always exist together, so neither can commit without the other.
export const attempts = sqliteTable(
  "attempts",
  {
    id: text().$type<ExecutionId>().primaryKey(),
    leaseId: text("lease_id").$type<LeaseId>().notNull().unique(),
    job: text("job_id")
      .$type<JobId>()
      .notNull()
      .references(() => jobs.id),
    worker: text("worker_id")
      .$type<WorkerId>()
      .notNull()
      .references(() => workers.id),
    lease: text().$type<Attempt["lease"]>().notNull(),
    payload: text(),
  },
  (table) => [
    index("attempts_job").on(table.job, table.id),
    uniqueIndex("attempts_unreleased_job").on(table.job).where(isUnreleased),
    check("attempts_lease_valid", sql`${table.lease} in ('active', 'expired', 'finished', 'reassigned', 'cancelled')`),
  ],
);

export const comments = sqliteTable(
  "comments",
  {
    id: text().$type<CommentId>().primaryKey(),
    job: text("job_id")
      .$type<JobId>()
      .notNull()
      .references(() => jobs.id),
    payload: text(),
  },
  (table) => [index("comments_job").on(table.job, table.id)],
);

export const questions = sqliteTable(
  "questions",
  {
    id: text("job_id")
      .$type<JobId>()
      .primaryKey()
      .references(() => jobs.id),
    comment: text("comment_id")
      .$type<CommentId>()
      .notNull()
      .unique()
      .references(() => comments.id),
    answered: integer({ mode: "boolean" }).notNull().default(false),
    payload: text(),
  },
  (table) => [index("questions_answered_comment").on(table.answered, table.comment)],
);

export const announcements = sqliteTable(
  "announcements",
  {
    slot: integer().primaryKey(),
    payload: text(),
  },
  (table) => [check("announcements_singleton", sql`${table.slot} = 1`)],
);

export const identityClock = sqliteTable(
  "identity_clock",
  {
    slot: integer().primaryKey(),
    last: text().notNull(),
  },
  (table) => [check("identity_clock_singleton", sql`${table.slot} = 1`)],
);

export const payloadChunks = sqliteTable(
  "payload_chunks",
  {
    kind: text({ enum: ["workers", "jobs", "attempts", "comments", "questions", "announcements"] }).notNull(),
    id: text().notNull(),
    offset: integer().notNull(),
    part: text().notNull(),
  },
  (table) => [primaryKey({ columns: [table.kind, table.id, table.offset] })],
);
