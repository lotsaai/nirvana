import { sqliteTable, text } from "drizzle-orm/sqlite-core";
import type { ExecutionId } from "@nirvana/wire";
import type { RunRef } from "@nirvana/worker";
import type { ProcessIdentity } from "@nirvana/juggler";

export const executions = sqliteTable("executions", {
  id: text().$type<ExecutionId>().primaryKey(),
  record: text().notNull(),
});

export const processes = sqliteTable("processes", {
  ref: text().$type<RunRef>().primaryKey(),
  identity: text({ mode: "json" }).$type<ProcessIdentity>().notNull(),
});
