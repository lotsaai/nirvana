import { sql } from "drizzle-orm";
import type { Json } from "@nirvana/protocol";
import { check, index, integer, sqliteTable, text, uniqueIndex } from "drizzle-orm/sqlite-core";

// worker.db: the daemon's own database, migrated by the daemon (one migrator per database). Every primary key is a
// UUID v7 (`newId()` from @nirvana/protocol). Times are epoch milliseconds. Lease ids are compared for equality only.

/**
 * `claimed` -> `preparing` -> `spawning` -> `running` -> `settled` -> `closed`; `interrupted` from any non-final state.
 * `closed` means the result was acked; the workspace is retained (there is no automatic cleanup).
 */
export const SESSION_STATE = ["claimed", "preparing", "spawning", "running", "settled", "closed", "interrupted"] as const;
export type SessionState = (typeof SESSION_STATE)[number];
export const FINAL_STATES: readonly SessionState[] = ["closed", "interrupted"];

const list = (values: readonly string[]) => sql.raw(values.map((v) => `'${v}'`).join(","));

export const sessions = sqliteTable(
  "sessions",
  {
    /** UUID v7; the same id the control plane uses. Generated when the claim reply is journaled. */
    id: text().primaryKey(),
    taskId: text().notNull(),
    /** UNIQUE: a duplicate claim reply, or an adoption from `hello_ok.leases`, reuses the row. */
    leaseId: text().notNull(),
    runner: text({ enum: ["claude", "pi"] }).notNull(),
    /** The task spec as the control plane sent it. */
    task: text({ mode: "json" }).notNull().$type<object>(),
    state: text({ enum: SESSION_STATE }).notNull().default("claimed"),
    /** {driver, path, branch, repoPath, baseSha, baseRef}; null until prepared, and when preparation failed permanently. */
    workspace: text({ mode: "json" }).$type<{ [key: string]: Json }>(),
    /** True once the control plane accepted `session_open` (or listed the session in `hello_ok.stored`). */
    opened: integer({ mode: "boolean" }).notNull().default(false),
    // The child's identity, null until it publishes it. `pid_start` is /proc/<pid>/stat field 22.
    pid: integer(),
    pgid: integer(),
    pidStart: integer(),
    /** The session directory: `events.jsonl`, `result.json`, `child.pid`. */
    dir: text().notNull(),
    /** Bytes of events.jsonl already enqueued. Advanced in the transaction that enqueues. */
    logOffset: integer().notNull().default(0),
    /** Set, with the state `settled`, in the transaction that queues the result. Nothing is enqueued after it. */
    resultQueued: integer({ mode: "boolean" }).notNull().default(false),
    createdAt: integer().notNull(),
    updatedAt: integer().notNull(),
  },
  (t) => [
    check("sessions_state_ck", sql`${t.state} IN (${list(SESSION_STATE)})`),
    uniqueIndex("sessions_lease").on(t.leaseId),
    index("sessions_task").on(t.taskId),
  ],
);

/**
 * Events not yet acknowledged by the control plane. Unique by the event id (UUID v7, made where the event is made);
 * emit order is insertion order (SQLite rowid), never the id.
 */
export const outbox = sqliteTable(
  "outbox",
  {
    id: text().primaryKey(),
    sessionId: text()
      .notNull()
      .references(() => sessions.id),
    type: text().notNull(),
    ts: text().notNull(),
    payload: text({ mode: "json" }).notNull().$type<Json>(),
  },
  (t) => [index("outbox_session").on(t.sessionId)],
);
