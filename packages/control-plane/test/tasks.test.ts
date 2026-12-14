import { expect, test } from "bun:test";
import { openControlDb } from "@nirvana/db";
import { claim, createTask, getTask, listTasks, sweep, cancel } from "../src/index.ts";
import { addTask, addWorker, fileDb, memDb, at } from "./helpers.ts";

test("getTask returns the task, its active lease and the lease history", () => {
  const { db } = memDb();
  const w = addWorker(db);
  const t = addTask(db);
  expect(getTask(db, t)).toMatchObject({ task: { id: t, status: "queued" }, activeLease: null, leases: [] });
  const c1 = claim(db, { taskId: t, workerId: w, ttlMs: 10, now: at(0) }) as { leaseId: string };
  sweep(db, { now: at(10) });
  const c2 = claim(db, { taskId: t, workerId: w, ttlMs: 1000, now: at(20) }) as { leaseId: string };
  const got = getTask(db, t)!;
  expect(got.leases.map((l) => l.id)).toEqual([c1.leaseId, c2.leaseId]);
  expect(got.activeLease?.id).toBe(c2.leaseId);
  expect(got.leases[0]).toMatchObject({ releaseReason: "expired" });
  expect(getTask(db, "nope")).toBeNull();
});

test("listTasks pages by (created_at, id) and filters by status", () => {
  const { db } = memDb();
  const ids = [5, 1, 3, 3, 2].map((createdAt) => addTask(db, { createdAt, updatedAt: createdAt }));
  cancel(db, { taskId: ids[0]!, now: at(9) });
  const seen: string[] = [];
  let after: { createdAt: number; id: string } | undefined;
  for (;;) {
    const page = listTasks(db, { limit: 2, ...(after ? { after } : {}) });
    if (!page.length) break;
    seen.push(...page.map((x) => x.id));
    const last = page.at(-1)!;
    after = { createdAt: last.createdAt, id: last.id };
  }
  expect(seen.length).toBe(5);
  expect(new Set(seen).size).toBe(5);
  expect(
    seen.map((id) => db.$client.query("select created_at c from tasks where id = ?").get(id) as { c: number }).map((r) => r.c),
  ).toEqual([1, 2, 3, 3, 5]);
  expect(listTasks(db, { status: "cancelled", limit: 10 }).map((x) => x.id)).toEqual([ids[0]!]);
});

test("cancel: queued, replay, and a finished task is bad_state", () => {
  const { db } = memDb();
  const t = addTask(db);
  expect(cancel(db, { taskId: t, now: at(1) })).toEqual({ ok: true });
  expect(cancel(db, { taskId: t, now: at(2) })).toEqual({ ok: true, replay: true });
  const done = addTask(db, { status: "done" });
  expect(cancel(db, { taskId: done, now: at(1) })).toMatchObject({ ok: false, reason: "bad_state", detail: "done" });
  expect(cancel(db, { taskId: "x", now: at(1) })).toMatchObject({ ok: false, reason: "no_such_task" });
  expect(createTask(db, { title: "a", prompt: "b", repo: "c", now: at(1) }).ok).toBe(true);
});

// A write that commits between getTask's two reads must not be visible in only one of them. The hook commits a claim
// from a second connection right after the task row is read, through whichever handle getTask reads with.
test("getTask reads the task and its leases from one snapshot", () => {
  const { db, path } = fileDb();
  const writer = openControlDb(path, { migrate: false }).db;
  const w = addWorker(db);
  const t = addTask(db);
  let fired = 0;
  const hook = (target: any) => {
    const select = target.select.bind(target);
    let first = true;
    target.select = (...args: unknown[]) => {
      const root = select(...args);
      if (!first) return root;
      first = false;
      const from = root.from.bind(root);
      root.from = (...fa: unknown[]) => {
        const q = from(...fa);
        const where = q.where.bind(q);
        q.where = (...wa: unknown[]) => {
          const s = where(...wa);
          const get = s.get.bind(s);
          s.get = (...ga: unknown[]) => {
            const row = get(...ga);
            fired++;
            claim(writer, { taskId: t, workerId: w, ttlMs: 100, now: at(0) });
            return row;
          };
          return s;
        };
        return q;
      };
      return root;
    };
  };
  hook(db);
  const transaction = db.transaction.bind(db) as (fn: (tx: unknown) => unknown, cfg?: unknown) => unknown;
  (db as any).transaction = (fn: (tx: unknown) => unknown, cfg?: unknown) =>
    transaction((tx) => {
      hook(tx);
      return fn(tx);
    }, cfg);
  const got = getTask(db, t)!;
  expect(fired).toBe(1); // the concurrent claim really committed mid-read
  expect(got.task.status).toBe("queued");
  expect(got.activeLease).toBeNull(); // committed after the snapshot began: neither read shows it
  expect(got.leases).toEqual([]);
});
