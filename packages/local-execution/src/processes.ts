import { existsSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { eq } from "drizzle-orm";
import type { BunSQLiteDatabase } from "drizzle-orm/bun-sqlite";
import type { ProcessIdentity } from "@nirvana/juggler";
import { type ExecutionId, executionId } from "@nirvana/wire";
import type { RunRef } from "@nirvana/worker";
import { executionFolder } from "./lib/files.ts";
import { isProcessIdentity } from "./process-identity.ts";
import { processes } from "./schema.ts";

export interface LocalRunRef {
  readonly ref: RunRef;
  readonly execution: ExecutionId;
  readonly role: "job" | "publishing";
  readonly id: string;
}

export function localRunRef(ref: RunRef): LocalRunRef {
  const [execution = "", role, id, extra] = ref.split("/");
  if ((role !== "job" && role !== "publishing") || id === undefined || !/^[A-Za-z0-9][A-Za-z0-9_-]*$/u.test(id) || extra !== undefined) {
    throw new Error(`invalid local run reference: ${ref}`);
  }
  return { ref, execution: executionId(execution), role, id };
}

function previousIdentity(dataDir: string, { execution, id }: LocalRunRef): string {
  return join(executionFolder(dataDir, execution), "runs", `${id}.json`);
}

export function rememberProcess(db: BunSQLiteDatabase, { ref }: LocalRunRef, identity: ProcessIdentity): void {
  db.insert(processes).values({ ref, identity }).run();
}

export function recordedProcess(db: BunSQLiteDatabase, dataDir: string, run: LocalRunRef): ProcessIdentity | null {
  const saved = db.select().from(processes).where(eq(processes.ref, run.ref)).get();
  if (saved) return saved.identity;
  const path = previousIdentity(dataDir, run);
  if (!existsSync(path)) return null;
  const identity: object | string | number | boolean | null = JSON.parse(readFileSync(path, "utf8"));
  if (identity === null || typeof identity !== "object" || !isProcessIdentity(identity))
    throw new Error(`invalid process identity: ${path}`);
  return identity;
}

export function forgetProcess(db: BunSQLiteDatabase, dataDir: string, run: LocalRunRef): void {
  db.delete(processes).where(eq(processes.ref, run.ref)).run();
  rmSync(previousIdentity(dataDir, run), { force: true });
}
