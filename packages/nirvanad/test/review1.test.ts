import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { events, sessions, workers } from "@nirvana/db";
import { newId } from "@nirvana/protocol";
import { eq } from "drizzle-orm";
import {
  AdminClient,
  claim,
  createControlServer,
  ingestEvents,
  openSession,
  readTranscript,
  sweep,
  transcriptPages,
} from "../src/index.ts";
import type { Db, InEvent } from "../src/index.ts";
import { addTask, addWorker, at, memDb, must } from "./helpers.ts";
import { startHarness, type Harness } from "./utils/index.ts";

/** Claim and return the lease id; a refused claim fails the test. */
function claimedLease(db: Db, a: Parameters<typeof claim>[1]): string {
  const r = claim(db, a);
  if (!r.ok) throw new Error(`claim failed: ${r.reason}`);
  return r.leaseId;
}

// Fixes from PR2 review round 1 (m2m3-pr2-server-triage-1.md).

let h: Harness;
afterEach(async () => h?.stop());
const ID = Array.from({ length: 10 }, () => newId());
const ev = (a: number, b: number, type = "msg"): InEvent[] =>
  Array.from({ length: b - a + 1 }, (_, i) => ({ id: must(ID[a + i], "an id"), ts: "t", type, payload: { i: a + i } }));
/** The session's stored event ids, in storage order. */
const storedOf = (sid: string) =>
  must(readTranscript(h.db, { sessionId: sid, afterId: null, limit: 1000 }), "the transcript").map((e) => e.id);

async function running(o: Parameters<typeof startHarness>[0] = {}) {
  h = await startHarness(o);
  const w = await h.addWorker({ timeoutMs: 1500 });
  const taskId = await h.createTask();
  const c = await w.worker.claim(taskId);
  const lease = c.lease_id as string;
  const sid = newId();
  await w.worker.open({ task_id: taskId, lease_id: lease, session_id: sid });
  return { ...w, taskId, lease, sid };
}

describe("#1 a null payload cannot wedge a session", () => {
  test("null or missing payload is nacked bad_frame, nothing stored, and the next valid batch is accepted", async () => {
    const { worker, lease, sid } = await running();
    expect(await worker.events(sid, lease, [{ n: 1, payload: null }])).toMatchObject({ t: "nack", reason: "bad_frame" });
    worker.send({ t: "session_events", session_id: sid, lease_id: lease, events: [{ id: worker.idOf(sid, 1), ts: "t", type: "msg" }] });
    expect(await worker.next((f) => f.t === "nack" || f.t === "error", "nack")).toMatchObject({ t: "nack", reason: "bad_frame" });
    expect(storedOf(sid)).toEqual([]);
    expect(await worker.events(sid, lease, [{ n: 1 }, { n: 2, payload: 0 }, { n: 3, payload: false }])).toMatchObject({
      t: "ack",
      ids: worker.ids(sid, 1, 3),
    });
  });
});

describe("#2 a dropped reply closes the socket", () => {
  test("when the socket drops a res, the admin's pending request rejects instead of hanging", async () => {
    let dropping = false;
    h = await startHarness({ dropFrame: (f) => dropping && f.t === "res" });
    dropping = true;
    await expect(h.admin.request({ t: "task.list" })).rejects.toThrow(/4413/u);
    expect(must(h.admin.closed, "h.admin.closed").code).toBe(4413);
    dropping = false;
    const again = h.track(await AdminClient.connect(h.url, h.adminToken));
    expect((await again.request({ t: "task.list" })).ok).toBe(true);
  });
  test("a dropped ack closes a worker's socket too", async () => {
    let dropping = false;
    h = await startHarness({ dropFrame: (f) => dropping && f.t === "ack" });
    const { worker } = await h.addWorker({ timeoutMs: 1500 });
    const t = await h.createTask();
    const c = await worker.claim(t);
    const sid = newId();
    await worker.open({ task_id: t, lease_id: c.lease_id as string, session_id: sid });
    dropping = true;
    worker.fire(sid, c.lease_id as string, [{ n: 1 }]);
    await worker.whenClosed();
    expect(must(worker.closed, "worker.closed").code).toBe(4413);
  });
});

describe("#3 transcript pages stay on one session", () => {
  test("a new attempt between pages does not mix sessions", async () => {
    const now = { t: 1_000_000 };
    h = await startHarness({ now: () => now.t, leaseTtlMs: 1000 });
    const a = await h.addWorker();
    const taskId = await h.createTask();
    const c1 = await a.worker.claim(taskId);
    const s1 = newId();
    await a.worker.open({ task_id: taskId, lease_id: c1.lease_id as string, session_id: s1 });
    await a.worker.events(
      s1,
      c1.lease_id as string,
      [1, 2, 3, 4, 5].map((n) => ({ n })),
    );
    const seen: string[] = [];
    const sessionsSeen = new Set<string>();
    let first = true;
    for await (const page of transcriptPages(h.admin, { task_id: taskId }, undefined, 2)) {
      for (const e of page.events as { id: string }[]) seen.push(e.id);
      sessionsSeen.add(page.session_id as string);
      if (first) {
        first = false;
        // a new attempt starts after page one: the task's latest session is now another one
        now.t += 1000;
        h.server.tick();
        const b = await h.addWorker();
        const c2 = await b.worker.claim(taskId);
        const s2 = newId();
        await b.worker.open({ task_id: taskId, lease_id: c2.lease_id as string, session_id: s2 });
        await b.worker.events(s2, c2.lease_id as string, [{ n: 1 }, { n: 2 }, { n: 3 }]);
      }
    }
    expect(seen).toEqual(a.worker.ids(s1, 1, 5));
    expect([...sessionsSeen]).toEqual([s1]);
  });
});

describe("#4 a failed second launch leaves presence alone", () => {
  test("a server that cannot bind does not mark the running server's workers offline", async () => {
    h = await startHarness();
    const { worker_id } = await h.addWorker();
    const row = () => must(h.db.select().from(workers).where(eq(workers.id, worker_id)).get(), "the database row").status;
    expect(row()).toBe("online");
    expect(() => createControlServer({ db: h.db, adminToken: "z".repeat(12), port: h.server.port, sweepIntervalMs: 0 })).toThrow();
    expect(row()).toBe("online");
  });
});

describe("#5 session_open runner", () => {
  test("must match the task's runner, and for `any` one the worker runs", () => {
    const { db } = memDb();
    const w = addWorker(db, { runners: ["claude"] });
    const pinned = addTask(db, { runner: "pi", requiredTags: [] });
    const anyT = addTask(db, { runner: "any", requiredTags: [] });
    const lease = (t: string) => claimedLease(db, { taskId: t, workerId: w, ttlMs: 1000, now: at(0) });
    const open = (t: string, l: string, runner: "claude" | "pi") =>
      openSession(db, { sessionId: newId(), taskId: t, workerId: w, leaseId: l, runner, now: at(1) });
    // a claude-only worker cannot claim a pi task, so give it pi to claim, then lie about the runner
    db.update(workers)
      .set({ runners: ["claude", "pi"] })
      .where(eq(workers.id, w))
      .run();
    const lp = lease(pinned);
    expect(open(pinned, lp, "claude")).toMatchObject({ ok: false, reason: "bad_request" });
    expect(db.select().from(sessions).all()).toEqual([]);
    expect(open(pinned, lp, "pi")).toMatchObject({ ok: true });
    db.update(workers)
      .set({ runners: ["claude"] })
      .where(eq(workers.id, w))
      .run();
    const la = lease(anyT);
    expect(open(anyT, la, "pi")).toMatchObject({ ok: false, reason: "bad_request" });
    expect(open(anyT, la, "claude")).toMatchObject({ ok: true });
  });
});

describe("#6/#7 AdminClient", () => {
  test("a request on a closed client rejects at once", async () => {
    h = await startHarness();
    const c = await AdminClient.connect(h.url, h.adminToken);
    c.close();
    await c.whenClosed();
    await expect(c.request({ t: "task.list" })).rejects.toThrow(/closed/u);
  });
  test("a request in flight when the socket closes rejects; replies leave nothing behind", async () => {
    h = await startHarness();
    const c = await AdminClient.connect(h.url, h.adminToken);
    for (let i = 0; i < 20; i++) await c.request({ t: "task.list" });
    expect(c["closeWaiters"]).toHaveLength(0);
    expect(c["pending"].size).toBe(0);
    const inflight = c.request({ t: "task.list" });
    c.close();
    // either the reply won the race or the close rejected it; it must settle
    await inflight.then(
      () => {},
      (e) => expect(String(e)).toMatch(/closed/u),
    );
    expect(c["pending"].size).toBe(0);
  });
});

describe("#8 duplicate id inside a batch is stored once", () => {
  function setup() {
    const { db } = memDb();
    const w = addWorker(db);
    const t = addTask(db);
    const L = claimedLease(db, { taskId: t, workerId: w, ttlMs: 1000, now: at(0) });
    const S = newId();
    openSession(db, { sessionId: S, taskId: t, workerId: w, leaseId: L, runner: "claude", now: at(1) });
    return { db, w, L, S, ingest: (e: InEvent[]) => ingestEvents(db, { sessionId: S, workerId: w, leaseId: L, events: e, now: at(2) }) };
  }
  test("1,1,2 stores 1 and 2", () => {
    const { db, ingest, S } = setup();
    const [a, b] = ev(1, 2);
    expect(ingest([must(a, "a"), must(a, "a"), must(b, "b")])).toMatchObject({ ok: true, ack: [ID[1], ID[2]], inserted: 2 });
    expect(db.select().from(events).where(eq(events.sessionId, S)).all()).toHaveLength(2);
  });
  test("1,1,result(2) settles the session", () => {
    const { ingest, db, S } = setup();
    const r: InEvent = { id: must(ID[2], "an id"), ts: "t", type: "result", payload: { status: "completed" } };
    expect(ingest([must(ev(1, 1)[0], "ev(1, 1)[0]"), must(ev(1, 1)[0], "ev(1, 1)[0]"), r])).toMatchObject({
      ok: true,
      ack: [ID[1], ID[2]],
      settled: "completed",
    });
    expect(must(db.select().from(sessions).where(eq(sessions.id, S)).get(), "the database row").status).toBe("completed");
  });
  test("ids are never ordered: 3 before 1 is stored as sent", () => {
    const { db, ingest, S } = setup();
    expect(ingest([...ev(3, 3), ...ev(1, 1), ...ev(3, 3)])).toMatchObject({ ack: [ID[3], ID[1]], inserted: 2 });
    expect(must(readTranscript(db, { sessionId: S, afterId: null, limit: 10 }), "the transcript").map((e) => e.id)).toEqual(
      [ID[3], ID[1]].map((x) => must(x, "an id")),
    );
  });
});

describe("#10 admin token length", () => {
  test("a token no hello can carry fails at start", () => {
    const { db } = memDb();
    expect(() => createControlServer({ db, adminToken: "a".repeat(257), sweepIntervalMs: 0 })).toThrow(/256/u);
    const s = createControlServer({ db, adminToken: "a".repeat(256), sweepIntervalMs: 0 });
    return s.stop();
  });
  test("main exits 1 with a clear message", async () => {
    const p = Bun.spawn(["bun", join(import.meta.dir, "../src/main.ts")], {
      env: {
        PATH: must(process.env.PATH, "process.env.PATH"),
        NIRVANA_ADMIN_TOKEN: "a".repeat(257),
        NIRVANA_PORT: "0",
        NIRVANA_DATA_DIR: mkdtempSync(join(tmpdir(), "nirvana-tok-")),
      },
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(await p.exited).toBe(1);
    expect(await new Response(p.stderr).text()).toContain("at most 256");
  });
});
describe("a dropped follow_end closes the follower's socket", () => {
  test("the follower's connection closes with 4413 instead of waiting forever", async () => {
    let dropping = false;
    const { worker, lease, sid } = await running({ dropFrame: (f) => dropping && f.t === "follow_end" });
    await worker.events(sid, lease, [{ n: 1 }]);
    expect(await h.admin.request({ t: "transcript.follow", session_id: sid })).toMatchObject({ ok: true });
    dropping = true;
    await worker.events(sid, lease, [{ n: 2, type: "result", payload: { status: "failed" } }]);
    await Promise.race([h.admin.whenClosed(), new Promise((_, rej) => setTimeout(() => rej(new Error("follower left hanging")), 3000))]);
    expect(must(h.admin.closed, "h.admin.closed").code).toBe(4413);
  });
});

void sweep;
