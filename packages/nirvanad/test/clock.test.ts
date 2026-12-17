import { expect, test } from "bun:test";
import { claim, renew } from "../src/index.ts";
import { addTask, addWorker, memDb, must } from "./helpers.ts";

// The clock is read inside the transaction, after BEGIN IMMEDIATE has acquired the write lock. If the lock wait
// crossed the lease deadline, the op must see the later time. A clock that returns a different value on each
// read stands in for "time passed while waiting for the lock".
const ticking = (...values: number[]) => {
  let i = 0;
  return () => must(values[Math.min(i++, values.length - 1)], "the value");
};

test("renew whose clock reads past expiry inside the transaction is lease_expired", () => {
  const { db } = memDb();
  const w = addWorker(db);
  const t = addTask(db);
  const c = claim(db, { taskId: t, workerId: w, ttlMs: 1000, now: () => 0 });
  if (!c.ok) throw new Error("claim failed");
  // would have been 500 (live) before the lock; 1500 once the transaction can proceed
  const r = renew(db, { taskId: t, workerId: w, leaseId: c.leaseId, ttlMs: 1000, now: ticking(1500) });
  expect(r).toMatchObject({ ok: false, reason: "lease_expired" });
});

test("claim replay whose clock reads past expiry inside the transaction is a new attempt, never the expired lease", () => {
  const { db } = memDb();
  const w = addWorker(db);
  const t = addTask(db);
  const c = claim(db, { taskId: t, workerId: w, ttlMs: 1000, now: () => 0 });
  if (!c.ok) throw new Error("claim failed");
  const r = claim(db, { taskId: t, workerId: w, ttlMs: 1000, now: ticking(1500) });
  expect(r).toMatchObject({ ok: true, expiresAt: 2500 });
  expect(r.ok && r.replay).toBeFalsy();
  expect(r.ok && r.leaseId).not.toBe(c.leaseId);
});

test("the clock is read once per op", () => {
  const { db } = memDb();
  const w = addWorker(db);
  const t = addTask(db);
  let reads = 0;
  const c = claim(db, {
    taskId: t,
    workerId: w,
    ttlMs: 1000,
    now: () => {
      reads++;
      return 7;
    },
  });
  expect(reads).toBe(1);
  expect(c).toMatchObject({ ok: true, expiresAt: 1007 });
});

test("the clock defaults to Date.now", () => {
  const { db } = memDb();
  const w = addWorker(db);
  const t = addTask(db);
  const before = Date.now();
  const c = claim(db, { taskId: t, workerId: w, ttlMs: 60_000 });
  const r = renew(db, { taskId: t, workerId: w, leaseId: (c as { leaseId: string }).leaseId, ttlMs: 120_000 });
  expect(c.ok && c.expiresAt).toBeGreaterThanOrEqual(before + 60_000);
  expect(r.ok && r.expiresAt).toBeGreaterThanOrEqual(before + 120_000);
});
