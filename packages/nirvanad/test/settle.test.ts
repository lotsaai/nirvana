import { expect, test } from "bun:test";
import { events, leases, sessions, tasks } from "@nirvana/db";
import { newId } from "@nirvana/protocol";
import { eq } from "drizzle-orm";
import { cancel, claim, sweep } from "../src/index.ts";
import { addTask, addWorker, memDb, at, must } from "./helpers.ts";

// PR2 adds openSession and ingest; here the session and its events are inserted directly.
function withSession(committed = 3) {
  const { db, sqlite } = memDb();
  const w = addWorker(db);
  const t = addTask(db);
  const { leaseId } = claim(db, { taskId: t, workerId: w, ttlMs: 1000, now: at(0) }) as { leaseId: string };
  const s = newId();
  db.insert(sessions).values({ id: s, taskId: t, leaseId, workerId: w, runner: "claude", lastActivityAt: 1, createdAt: 1 }).run();
  for (let n = 1; n <= committed; n++) db.insert(events).values({ id: newId(), sessionId: s, type: "msg", ts: "t", payload: { n } }).run();
  return { db, sqlite, w, t, leaseId, s };
}
const state = (db: ReturnType<typeof memDb>["db"], s: string, t: string, l: string) => ({
  session: must(db.select().from(sessions).where(eq(sessions.id, s)).get(), "the database row").status,
  task: must(db.select().from(tasks).where(eq(tasks.id, t)).get(), "the database row").status,
  lease: must(db.select().from(leases).where(eq(leases.id, l)).get(), "the database row").releaseReason,
  events: db
    .select()
    .from(events)
    .where(eq(events.sessionId, s))
    .all()
    .map((e) => (e.payload !== null && typeof e.payload === "object" && !Array.isArray(e.payload) ? e.payload.n : null)),
});

test("sweep releases the lease, requeues the task and interrupts the session; committed events stay", () => {
  const { db, t, leaseId, s } = withSession();
  sweep(db, { now: at(5000) });
  expect(state(db, s, t, leaseId)).toEqual({ session: "interrupted", task: "queued", lease: "expired", events: [1, 2, 3] });
});

test("cancel releases the lease and aborts the session; committed events stay", () => {
  const { db, t, leaseId, s } = withSession();
  expect(cancel(db, { taskId: t, now: at(5) })).toEqual({ ok: true });
  expect(state(db, s, t, leaseId)).toEqual({ session: "aborted", task: "cancelled", lease: "cancelled", events: [1, 2, 3] });
});

test("sweep and cancel leave an already-settled session alone", () => {
  for (const status of ["completed", "failed", "aborted"] as const) {
    const { db, s } = withSession();
    db.update(sessions).set({ status }).where(eq(sessions.id, s)).run();
    sweep(db, { now: at(5000) });
    expect(must(db.select().from(sessions).get(), "the database row").status).toBe(status);
  }
  const { db, s, t } = withSession();
  db.update(sessions).set({ status: "completed" }).where(eq(sessions.id, s)).run();
  cancel(db, { taskId: t, now: at(5) });
  expect(must(db.select().from(sessions).get(), "the database row").status).toBe("completed");
});

test("a task whose attempts are used up fails on sweep, and its session is still interrupted", () => {
  const { db, t, leaseId, s } = withSession();
  db.update(tasks).set({ attempts: 3 }).where(eq(tasks.id, t)).run();
  expect(sweep(db, { now: at(5000), maxAttempts: 3 })).toEqual({ requeued: [], failed: [t] });
  expect(state(db, s, t, leaseId)).toMatchObject({ session: "interrupted", task: "failed", lease: "expired" });
});

// Same transaction: if the task update fails, the lease release and the session change roll back with it.
for (const [name, run] of [
  ["sweep", (db: ReturnType<typeof memDb>["db"], _t: string) => sweep(db, { now: at(5000) })],
  ["cancel", (db: ReturnType<typeof memDb>["db"], t: string) => cancel(db, { taskId: t, now: at(5) })],
] as const) {
  test(`${name}: lease release, session change and task transition are one transaction (fault injected on the task update)`, () => {
    const { db, sqlite, t, leaseId, s } = withSession();
    sqlite.run("CREATE TRIGGER boom BEFORE UPDATE ON tasks BEGIN SELECT RAISE(ABORT, 'injected'); END");
    expect(() => run(db, t)).toThrow(/injected/u);
    sqlite.run("DROP TRIGGER boom");
    expect(state(db, s, t, leaseId)).toEqual({ session: "running", task: "leased", lease: null, events: [1, 2, 3] });
    run(db, t); // and it works once the fault is gone
    expect(state(db, s, t, leaseId).session).not.toBe("running");
  });
}
