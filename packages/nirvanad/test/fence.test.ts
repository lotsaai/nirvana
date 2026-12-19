import { expect, test } from "bun:test";
import { leases, tasks } from "@nirvana/db";
import { eq } from "drizzle-orm";
import { isUuidV7, newId } from "@nirvana/protocol";
import { cancel, claim, createTask, renew, sweep } from "../src/index.ts";
import { addTask, addWorker, memDb, at, must } from "./helpers.ts";

function setup() {
  const { db, sqlite } = memDb();
  const wa = addWorker(db);
  const wb = addWorker(db);
  const T1 = addTask(db);
  return { db, sqlite, wa, wb, T1 };
}
const leaseOf = (r: ReturnType<typeof claim>) => {
  expect(r.ok).toBe(true);
  const id = r.ok ? r.leaseId : "";
  expect(isUuidV7(id)).toBe(true);
  return id;
};

test("expiry requeue fences the old holder; the new claim gets a different lease id", () => {
  const { db, wa, wb, T1 } = setup();
  const l1 = leaseOf(claim(db, { taskId: T1, workerId: wa, ttlMs: 1000, now: at(0) }));
  expect(claim(db, { taskId: T1, workerId: wa, ttlMs: 1000, now: at(10) })).toMatchObject({ ok: true, replay: true, leaseId: l1 });
  expect(claim(db, { taskId: T1, workerId: wb, ttlMs: 1000, now: at(10) })).toMatchObject({ ok: false, reason: "not_queued" });
  expect(renew(db, { taskId: T1, workerId: wa, leaseId: l1, ttlMs: 1000, now: at(500) })).toMatchObject({ ok: true, expiresAt: 1500 });
  expect(renew(db, { taskId: T1, workerId: wa, leaseId: l1, ttlMs: 1000, now: at(1500) })).toMatchObject({
    ok: false,
    reason: "lease_expired",
  });
  // the lease_expired answer recorded the expiry in its own transaction: the expiry check finds nothing left
  expect(sweep(db, { now: at(1500) })).toEqual({ requeued: [], failed: [] });
  expect(renew(db, { taskId: T1, workerId: wa, leaseId: l1, ttlMs: 1000, now: at(1600) })).toMatchObject({
    ok: false,
    reason: "stale_lease",
  });
  const l2 = leaseOf(claim(db, { taskId: T1, workerId: wb, ttlMs: 1000, now: at(1600) }));
  expect(l2).not.toBe(l1);
  // the old holder a: its own released lease and b's live lease (wrong worker) are both rejected
  for (const leaseId of [l1, l2]) {
    expect(renew(db, { taskId: T1, workerId: wa, leaseId, ttlMs: 1, now: at(1700) })).toMatchObject({ ok: false, reason: "stale_lease" });
  }
  // b with the OLD lease id also fails (released), though b is now the legitimate holder
  expect(renew(db, { taskId: T1, workerId: wb, leaseId: l1, ttlMs: 1000, now: at(1700) })).toMatchObject({
    ok: false,
    reason: "stale_lease",
  });
  expect(renew(db, { taskId: T1, workerId: wb, leaseId: l2, ttlMs: 1000, now: at(1700) })).toMatchObject({ ok: true });
});

test("same worker re-claims after expiry and sweep: new lease id, the old id is stale for the same worker", () => {
  const { db, wa, T1 } = setup();
  const l1 = leaseOf(claim(db, { taskId: T1, workerId: wa, ttlMs: 10, now: at(0) }));
  sweep(db, { now: at(20) });
  const l2 = leaseOf(claim(db, { taskId: T1, workerId: wa, ttlMs: 1000, now: at(30) }));
  expect(l2).not.toBe(l1);
  expect(renew(db, { taskId: T1, workerId: wa, leaseId: l1, ttlMs: 1000, now: at(40) })).toMatchObject({
    ok: false,
    reason: "stale_lease",
  });
  expect(renew(db, { taskId: T1, workerId: wa, leaseId: l2, ttlMs: 1000, now: at(40) })).toMatchObject({ ok: true });
});

test("a lease id for another task is not accepted, even from the same worker", () => {
  const { db, wa, T1 } = setup();
  const T2 = addTask(db);
  const l1 = leaseOf(claim(db, { taskId: T1, workerId: wa, ttlMs: 1000, now: at(0) }));
  expect(renew(db, { taskId: T2, workerId: wa, leaseId: l1, ttlMs: 1000, now: at(1) })).toMatchObject({ ok: false, reason: "stale_lease" });
  expect(renew(db, { taskId: newId(), workerId: wa, leaseId: l1, ttlMs: 1000, now: at(1) })).toMatchObject({
    ok: false,
    reason: "no_such_task",
  });
});

test("an unknown lease id is stale_lease", () => {
  const { db, wa, T1 } = setup();
  leaseOf(claim(db, { taskId: T1, workerId: wa, ttlMs: 1000, now: at(0) }));
  expect(renew(db, { taskId: T1, workerId: wa, leaseId: newId(), ttlMs: 1000, now: at(1) })).toMatchObject({
    ok: false,
    reason: "stale_lease",
  });
});

test("expired replay: a claim replay never returns an already-expired lease; the expired holder gets a new attempt", () => {
  const { db, wa, T1 } = setup();
  const l1 = leaseOf(claim(db, { taskId: T1, workerId: wa, ttlMs: 1000, now: at(0) }));
  expect(claim(db, { taskId: T1, workerId: wa, ttlMs: 1000, now: at(999) })).toMatchObject({ ok: true, replay: true });
  // exactly at expires_at, before any sweep: the dead lease is recorded expired and a new one is issued
  const l2 = leaseOf(claim(db, { taskId: T1, workerId: wa, ttlMs: 1000, now: at(1000) }));
  expect(l2).not.toBe(l1);
  // well past that one's expires_at (2000): again a new lease, the last of the default 3 attempts
  const l3 = leaseOf(claim(db, { taskId: T1, workerId: wa, ttlMs: 1000, now: at(5000) }));
  expect(new Set([l1, l2, l3]).size).toBe(3);
  expect(sweep(db, { now: at(5000) })).toEqual({ requeued: [], failed: [] }); // nothing left for the expiry check
  expect(claim(db, { taskId: T1, workerId: wa, ttlMs: 1000, now: at(5001) })).toMatchObject({ ok: true, replay: true, leaseId: l3 });
});

test("cancel of a task whose last attempt's lease is past expires_at is refused failed, before any sweep", () => {
  const { db, wa, T1 } = setup();
  for (const t of [0, 1000, 2000]) leaseOf(claim(db, { taskId: T1, workerId: wa, ttlMs: 1000, now: at(t) }));
  expect(cancel(db, { taskId: T1, now: at(3000) })).toEqual({ ok: false, reason: "bad_state", detail: "failed" });
  // the refusal recorded the expiry: the task is stored failed, nothing is left for the expiry check
  expect(sweep(db, { now: at(3000) })).toEqual({ requeued: [], failed: [] });
  expect(cancel(db, { taskId: T1, now: at(3001) })).toEqual({ ok: false, reason: "bad_state", detail: "failed" });
});

test("a lease_expired answer stays true after the clock steps back: the next renew is stale, never accepted", () => {
  const { db, wa, T1 } = setup();
  const l1 = leaseOf(claim(db, { taskId: T1, workerId: wa, ttlMs: 1000, now: at(0) }));
  expect(renew(db, { taskId: T1, workerId: wa, leaseId: l1, ttlMs: 1000, now: at(1000) })).toMatchObject({
    ok: false,
    reason: "lease_expired",
  });
  expect(renew(db, { taskId: T1, workerId: wa, leaseId: l1, ttlMs: 1000, now: at(500) })).toMatchObject({
    ok: false,
    reason: "stale_lease",
    detail: "expired",
  });
});

test("cancel fences the holder", () => {
  const { db, wa, T1 } = setup();
  const l1 = leaseOf(claim(db, { taskId: T1, workerId: wa, ttlMs: 1000, now: at(0) }));
  expect(cancel(db, { taskId: T1, now: at(5) })).toEqual({ ok: true });
  expect(renew(db, { taskId: T1, workerId: wa, leaseId: l1, ttlMs: 1000, now: at(6) })).toMatchObject({
    ok: false,
    reason: "stale_lease",
    detail: "cancelled",
  });
});

test("a clock that steps back cannot make an old lease id win: only equality counts", () => {
  const { db, wa, T1 } = setup();
  // the second claim happens "earlier" than the first, so its UUID v7 may sort lower than the old one
  const l1 = leaseOf(claim(db, { taskId: T1, workerId: wa, ttlMs: 10, now: at(1_000_000) }));
  sweep(db, { now: at(1_000_100) });
  const l2 = leaseOf(claim(db, { taskId: T1, workerId: wa, ttlMs: 1000, now: at(5) }));
  expect(renew(db, { taskId: T1, workerId: wa, leaseId: l2, ttlMs: 1000, now: at(6) })).toMatchObject({ ok: true });
  expect(renew(db, { taskId: T1, workerId: wa, leaseId: l1, ttlMs: 1000, now: at(6) })).toMatchObject({ ok: false, reason: "stale_lease" });
});

test("renew is monotonic: a reordered renew never shortens a lease", () => {
  const { db, wa, T1 } = setup();
  const l1 = leaseOf(claim(db, { taskId: T1, workerId: wa, ttlMs: 1000, now: at(0) }));
  expect(renew(db, { taskId: T1, workerId: wa, leaseId: l1, ttlMs: 5000, now: at(100) })).toMatchObject({ ok: true, expiresAt: 5100 });
  expect(renew(db, { taskId: T1, workerId: wa, leaseId: l1, ttlMs: 10, now: at(50) })).toMatchObject({ ok: true, expiresAt: 5100 });
});

test("tag mismatch, runner mismatch, capacity, and the attempts cap", () => {
  const { db, wa, T1 } = setup();
  const noTags = addWorker(db, { tags: [] });
  expect(claim(db, { taskId: T1, workerId: noTags, ttlMs: 1, now: at(0) })).toMatchObject({ ok: false, reason: "worker_mismatch" });
  const piOnly = addTask(db, { runner: "pi", requiredTags: [] });
  expect(claim(db, { taskId: piOnly, workerId: wa, ttlMs: 1, now: at(0) })).toMatchObject({
    ok: false,
    reason: "worker_mismatch",
    detail: "runner pi",
  });
  expect(claim(db, { taskId: T1, workerId: newId(), ttlMs: 1, now: at(0) })).toMatchObject({ ok: false, reason: "worker_mismatch" });
  const full = addWorker(db, { capacity: { slots: 1 } });
  const T2 = addTask(db);
  expect(claim(db, { taskId: T1, workerId: full, ttlMs: 1000, now: at(0) })).toMatchObject({ ok: true });
  expect(claim(db, { taskId: T2, workerId: full, ttlMs: 1000, now: at(0) })).toMatchObject({ ok: false, reason: "no_capacity" });
  expect(claim(db, { taskId: newId(), workerId: wa, ttlMs: 1, now: at(0) })).toMatchObject({ ok: false, reason: "no_such_task" });

  const { db: db2, wa: w2, T1: Tcap } = setup();
  for (let i = 0; i < 3; i++) {
    claim(db2, { taskId: Tcap, workerId: w2, ttlMs: 1, now: at(i * 10) });
    sweep(db2, { now: at(i * 10 + 5) });
  }
  expect(must(db2.select().from(tasks).get(), "the database row").status).toBe("failed");
});

test("the database allows at most one active lease per task; released rows are history", () => {
  const { db, wa, wb, T1 } = setup();
  leaseOf(claim(db, { taskId: T1, workerId: wa, ttlMs: 1000, now: at(0) }));
  expect(() => db.insert(leases).values({ id: newId(), taskId: T1, workerId: wb, expiresAt: 9, createdAt: 0 }).run()).toThrow(/UNIQUE/u);
  cancel(db, { taskId: T1, now: at(1) });
  db.insert(leases).values({ id: newId(), taskId: T1, workerId: wb, expiresAt: 9, createdAt: 2 }).run();
});

test("release columns must agree (CHECK)", () => {
  const { db, wa, T1 } = setup();
  expect(() =>
    db.insert(leases).values({ id: newId(), taskId: T1, workerId: wa, expiresAt: 9, createdAt: 0, releasedAt: 1 }).run(),
  ).toThrow(/CHECK/u);
});

test("createTask: only lowercase UUID v7 ids, replay and conflict by id", () => {
  const { db } = memDb();
  const id = newId();
  const base = { title: "x", prompt: "p", repo: "r", now: at(0) };
  expect(createTask(db, { ...base, id })).toEqual({ ok: true, id });
  expect(createTask(db, { ...base, id })).toEqual({ ok: true, replay: true, id });
  expect(createTask(db, { ...base, id, prompt: "other" })).toMatchObject({ ok: false, reason: "conflict" });
  for (const bad of [crypto.randomUUID(), id.toUpperCase(), id.replace(/-/gu, ""), "x", ""]) {
    expect(() => createTask(db, { ...base, id: bad })).toThrow(/UUID v7/u);
  }
  const generated = createTask(db, base);
  expect(generated.ok && isUuidV7((generated as { id: string }).id)).toBe(true);
});

test("an `any` task needs a worker that supports at least one runner", () => {
  const { db, wa } = setup();
  const none = addWorker(db, { runners: [] });
  const unknown = addWorker(db, { runners: ["other"] });
  const t = addTask(db, { runner: "any", requiredTags: [] });
  for (const w of [none, unknown]) {
    expect(claim(db, { taskId: t, workerId: w, ttlMs: 1000, now: at(0) })).toMatchObject({ ok: false, reason: "worker_mismatch" });
  }
  expect(db.select().from(tasks).where(eq(tasks.id, t)).get()).toMatchObject({ status: "queued", attempts: 0 });
  const pi = addWorker(db, { runners: ["pi"] });
  expect(claim(db, { taskId: t, workerId: pi, ttlMs: 1000, now: at(0) })).toMatchObject({ ok: true });
  void wa;
});

test("ttlMs must be a finite positive number (claim and renew)", () => {
  const { db, wa, T1 } = setup();
  for (const ttlMs of [Infinity, -Infinity, NaN, 0, -5]) {
    expect(() => claim(db, { taskId: T1, workerId: wa, ttlMs, now: at(0) })).toThrow(RangeError);
  }
  expect(db.select().from(leases).all()).toEqual([]);
  const id = leaseOf(claim(db, { taskId: T1, workerId: wa, ttlMs: 1000, now: at(0) }));
  for (const ttlMs of [Infinity, NaN, 0, -1]) {
    expect(() => renew(db, { taskId: T1, workerId: wa, leaseId: id, ttlMs, now: at(1) })).toThrow(RangeError);
  }
  expect(must(db.select().from(leases).get(), "the database row").expiresAt).toBe(1000);
});
