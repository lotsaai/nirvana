import type { ExecutionId } from "@nirvana/nirvanad/model";
import { and, eq, isNotNull } from "drizzle-orm";
import type { WorkerDb } from "./db.ts";
import { REPORT, executions, reports, runs } from "./schema.ts";
import type { Execution, Grant, PendingReport, Report, ReportKind, Role, Run } from "./types.ts";

/** Null when the job execution is already in the record. */
export function insertGrant(db: WorkerDb, grant: Grant, leaseTtl: number): Execution | null {
  const row = db
    .insert(executions)
    .values({ id: grant.execution_id, leaseId: grant.lease_id, leaseTtl, grant })
    .onConflictDoNothing()
    .returning()
    .get();
  return row ?? null;
}

export const listExecutions = (db: WorkerDb): Execution[] => db.select().from(executions).all();

export const listHeld = (db: WorkerDb): Execution[] => db.select().from(executions).where(eq(executions.lease, "held")).all();

export function findExecution(db: WorkerDb, id: ExecutionId): Execution | null {
  return db.select().from(executions).where(eq(executions.id, id)).all()[0] ?? null;
}

/** The control plane has answered job_finished. */
export function settleLease(db: WorkerDb, id: ExecutionId): void {
  db.update(executions).set({ lease: "settled" }).where(eq(executions.id, id)).run();
}

export function loseLease(db: WorkerDb, id: ExecutionId): void {
  db.update(executions)
    .set({ lease: "lost" })
    .where(and(eq(executions.id, id), eq(executions.lease, "held")))
    .run();
}

export function saveReport(db: WorkerDb, e: Pick<Execution, "id" | "leaseId">, r: Report): void {
  db.insert(reports)
    .values({ executionId: e.id, leaseId: e.leaseId, kind: r.kind, body: r.body })
    .onConflictDoUpdate({ target: [reports.executionId, reports.kind], set: { body: r.body } })
    .run();
}

/** The reports of one job execution that have not been answered, in report order. */
export function pendingReports(db: WorkerDb, executionId: ExecutionId): PendingReport[] {
  const rows = db.select().from(reports).where(eq(reports.executionId, executionId)).all() as PendingReport[]; // written by saveReport
  return rows.sort((a, b) => REPORT.indexOf(a.kind) - REPORT.indexOf(b.kind));
}

export function deleteReport(db: WorkerDb, executionId: ExecutionId, kind: ReportKind): void {
  db.delete(reports)
    .where(and(eq(reports.executionId, executionId), eq(reports.kind, kind)))
    .run();
}

export const executionsWithReports = (db: WorkerDb): ExecutionId[] =>
  db
    .selectDistinct({ id: reports.executionId })
    .from(reports)
    .all()
    .map((r) => r.id);

/** The run's row, created when the job execution has none for this agent. */
export function openRun(db: WorkerDb, executionId: ExecutionId, role: Role): Run {
  db.insert(runs)
    .values({ executionId, role, usage: { input_tokens: 0, output_tokens: 0 } })
    .onConflictDoNothing()
    .run();
  const row = findRun(db, executionId, role);
  if (!row) throw new Error("unreachable: the run was just inserted");
  return row;
}

export function findRun(db: WorkerDb, executionId: ExecutionId, role: Role): Run | null {
  const mine = and(eq(runs.executionId, executionId), eq(runs.role, role));
  return db.select().from(runs).where(mine).all()[0] ?? null;
}

export function updateRun(db: WorkerDb, run: Pick<Run, "executionId" | "role">, set: Partial<Omit<Run, "executionId" | "role">>): void {
  db.update(runs)
    .set(set)
    .where(and(eq(runs.executionId, run.executionId), eq(runs.role, run.role)))
    .run();
}

/** Job executions that have an agent process. */
export const executionsWithProcess = (db: WorkerDb): Set<ExecutionId> =>
  new Set(
    db
      .select({ id: runs.executionId })
      .from(runs)
      .where(isNotNull(runs.pid))
      .all()
      .map((r) => r.id),
  );

export function updateExecution(db: WorkerDb, id: ExecutionId, set: Partial<Omit<Execution, "id" | "leaseId" | "grant">>): Execution {
  const row = db.update(executions).set(set).where(eq(executions.id, id)).returning().get();
  if (!row) throw new Error(`no job execution ${id} in the record`);
  return row;
}

/** Forget the agent's session and its end, so that it runs again. What it used is kept. */
export function resetRun(db: WorkerDb, run: Pick<Run, "executionId" | "role">): void {
  updateRun(db, run, { agentSessionId: null, pid: null, pidStart: null, resumes: 0, stopReason: null, end: null });
}

/** Once its workspace is gone. Reports that have not been answered stay. */
export function deleteExecution(db: WorkerDb, id: ExecutionId): void {
  db.transaction((tx) => {
    tx.delete(runs).where(eq(runs.executionId, id)).run();
    tx.delete(executions).where(eq(executions.id, id)).run();
  });
}
