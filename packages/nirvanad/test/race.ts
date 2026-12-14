import { join } from "node:path";
import { leases } from "@nirvana/db";
import { addTask, addWorker, fileDb } from "./helpers.ts";

export type RaceReport = {
  mode: "immediate" | "deferred";
  procs: number;
  rounds: number;
  wallMs: number;
  roundsNotExactlyOneWinner: number;
  tasksWithLeaseRowsNot1: number;
  winnerDisagreesWithLeaseRow: number;
  errors: Record<string, number>;
  crashes: number;
  workersThatWon: number;
};

/**
 * N child processes, one connection each, claim the same R tasks in lockstep rounds. The start offset is
 * max(1500 ms, N * 150 ms) so slow process boots cannot miss the barrier (a late child only lowers contention).
 */
export async function runClaimRace(o: {
  procs: number;
  rounds: number;
  stepMs: number;
  mode: "immediate" | "deferred";
}): Promise<RaceReport> {
  const { db, path } = fileDb();
  const created = Date.now();
  const workerIds = Array.from({ length: o.procs }, () => addWorker(db, { capacity: { slots: 1_000_000 } }));
  const taskIds = Array.from({ length: o.rounds }, () => addTask(db, { requiredTags: [], createdAt: created, updatedAt: created }));
  const t0 = Date.now() + Math.max(1500, o.procs * 150);
  const started = performance.now();
  const children = workerIds.map((w) =>
    Bun.spawn(["bun", join(import.meta.dir, "fixtures/claim-child.ts"), path, w, taskIds.join(","), String(t0), String(o.stepMs), o.mode], {
      stdout: "pipe",
      stderr: "pipe",
    }),
  );
  const outs = await Promise.all(
    children.map(async (p) => ({
      out: await new Response(p.stdout).text(),
      err: await new Response(p.stderr).text(),
      code: await p.exited,
    })),
  );
  const wallMs = Math.round(performance.now() - started);
  const reports = outs.map((x) => {
    try {
      return JSON.parse(x.out) as { workerId: string; won: string[]; errors: Record<string, number> };
    } catch {
      return { crash: x.err.slice(0, 300) } as { crash: string };
    }
  });
  const wonBy = new Map<string, string[]>();
  for (const r of reports) if ("won" in r) for (const id of r.won) wonBy.set(id, [...(wonBy.get(id) ?? []), r.workerId]);
  const rows = db.select().from(leases).all();
  const perTask = new Map<string, number>();
  for (const l of rows) perTask.set(l.taskId, (perTask.get(l.taskId) ?? 0) + 1);
  const errors: Record<string, number> = {};
  for (const r of reports) if ("errors" in r) for (const [k, v] of Object.entries(r.errors)) errors[k] = (errors[k] ?? 0) + v;
  return {
    mode: o.mode,
    procs: o.procs,
    rounds: o.rounds,
    wallMs,
    roundsNotExactlyOneWinner: taskIds.filter((id) => (wonBy.get(id)?.length ?? 0) !== 1).length,
    tasksWithLeaseRowsNot1: taskIds.filter((id) => perTask.get(id) !== 1).length,
    winnerDisagreesWithLeaseRow: taskIds.filter((id) => rows.find((l) => l.taskId === id)?.workerId !== wonBy.get(id)?.[0]).length,
    errors,
    crashes: reports.filter((r) => "crash" in r).length,
    workersThatWon: new Set([...wonBy.values()].flat()).size,
  };
}
