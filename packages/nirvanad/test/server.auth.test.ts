import { must } from "./helpers.ts";
import { afterEach, describe, expect, test } from "bun:test";
import { tasks, workers } from "@nirvana/db";
import { MAX_EVENT_BYTES, newId, type Json } from "@nirvana/protocol";
import { AdminClient } from "../src/index.ts";
import { FakeWorker, startHarness, type Harness } from "./utils/index.ts";

let h: Harness;
afterEach(async () => h?.stop());

const rawSocket = (url: string) =>
  new Promise<{ ws: WebSocket; closed: Promise<{ code: number }>; frames: Json[] }>((resolve) => {
    const ws = new WebSocket(url);
    const frames: Json[] = [];
    const closed = new Promise<{ code: number }>((r) => ws.addEventListener("close", (e) => r({ code: e.code })));
    ws.addEventListener("message", (m) => frames.push(JSON.parse(String(m.data))));
    ws.addEventListener("open", () => resolve({ ws, closed, frames }));
  });

describe("auth", () => {
  test("binds loopback only, and /ws is the only endpoint (no HTTP API)", async () => {
    h = await startHarness();
    expect(h.server.hostname).toBe("127.0.0.1");
    for (const path of ["/", "/tasks", "/api/tasks", "/health"]) {
      const r = await fetch(`http://127.0.0.1:${h.server.port}${path}`);
      expect(r.status).toBe(404);
    }
    expect((await fetch(`http://127.0.0.1:${h.server.port}/ws`)).status).toBe(426);
  });

  test("no hello within the timeout closes with 4401", async () => {
    h = await startHarness({ authTimeoutMs: 30 });
    const { closed } = await rawSocket(h.url);
    expect((await closed).code).toBe(4401);
  });

  test("a first frame that is not a valid hello closes with 4401 and nothing is answered", async () => {
    h = await startHarness();
    for (const first of [
      "not json",
      JSON.stringify({ t: "heartbeat" }),
      JSON.stringify({ t: "task.list", rid: newId() }),
      JSON.stringify({ t: "hello", role: "admin" }),
      JSON.stringify({ t: "hello", role: "root", token: "x" }),
    ]) {
      const s = await rawSocket(h.url);
      s.ws.send(first);
      expect((await s.closed).code).toBe(4401);
      expect(s.frames).toEqual([]);
    }
  });

  test("a wrong token is refused for both roles; the admin token is not a worker token and vice versa", async () => {
    h = await startHarness();
    await expect(AdminClient.connect(h.url, "wrong")).rejects.toThrow(/4401/u);
    const w = await FakeWorker.open(h.url, { token: "wrong" });
    expect((await w.whenClosed(), must(w.closed, "w.closed").code)).toBe(4401);
    // admin token presented as a worker
    const w2 = await FakeWorker.open(h.url, { token: h.adminToken });
    await w2.whenClosed();
    expect(must(w2.closed, "w2.closed").code).toBe(4401);
    // worker token presented as admin
    const { token } = await h.addWorker();
    await expect(AdminClient.connect(h.url, token)).rejects.toThrow(/4401/u);
  });

  test("a worker token cannot send admin frames (4403) and an admin token cannot send worker frames (4403)", async () => {
    h = await startHarness();
    const { worker } = await h.addWorker();
    worker.send({ t: "task.create", rid: newId(), title: "t", prompt: "p", repo: "r" });
    await worker.whenClosed();
    expect(must(worker.closed, "worker.closed").code).toBe(4403);
    expect(h.db.select().from(tasks).all()).toEqual([]);

    const a = await h.track(await AdminClient.connect(h.url, h.adminToken));
    const res = await a.request({ t: "task.list" });
    expect(res.ok).toBe(true);
    // admin sends a worker frame
    const rid = newId();
    a["ws"].send(JSON.stringify({ t: "claim", rid, task_id: newId() }));
    await a.whenClosed();
    expect(must(a.closed, "a.closed").code).toBe(4403);
  });

  test("a revoked-looking state: a worker row without a token hash can never log in", async () => {
    h = await startHarness();
    h.db
      .insert(workers)
      .values({ id: newId(), host: "h", capacity: { slots: 1 } })
      .run();
    const w = await FakeWorker.open(h.url, { token: "" });
    await w.whenClosed();
    expect(must(w.closed, "w.closed").code).toBe(4401);
  });

  test("a frame over maxPayloadLength drops the connection", async () => {
    h = await startHarness();
    const a = await h.track(await AdminClient.connect(h.url, h.adminToken));
    a["ws"].send(JSON.stringify({ t: "task.list", rid: newId(), pad: "x".repeat(33 * 1024 * 1024) }));
    await a.whenClosed();
    expect(must(a.closed, "a.closed").code).toBe(1009);
  });
});

describe("bad frames", () => {
  test("malformed frames get a bad_frame reply (res with the rid, nack for a batch, error otherwise) and the socket stays open", async () => {
    h = await startHarness();
    const { worker } = await h.addWorker();
    const rid = newId();
    worker.send({ t: "claim", rid, task_id: "nope" });
    expect(await worker.next((f) => f.t === "res" && f.rid === rid)).toMatchObject({ ok: false, reason: "bad_frame" });
    const session_id = newId();
    worker.send({ t: "session_events", session_id, lease_id: newId(), events: [{ id: "not-a-uuid" }] });
    expect(await worker.next((f) => f.t === "nack")).toMatchObject({ session_id, reason: "bad_frame" });
    worker.sendRaw("{not json");
    expect(await worker.next((f) => f.t === "error")).toMatchObject({ reason: "bad_json" });
    worker.send({ t: "mystery" });
    expect(await worker.next((f) => f.t === "error")).toMatchObject({ reason: "bad_frame" });
    worker.send({ t: "heartbeat" });
    expect(await worker.next((f) => f.t === "hb_ack")).toBeTruthy(); // still alive
  });

  test("an oversized event is refused before anything is stored", async () => {
    h = await startHarness();
    const { worker } = await h.addWorker();
    const taskId = await h.createTask();
    const c = await worker.claim(taskId);
    const sid = newId();
    await worker.open({ task_id: taskId, lease_id: c.lease_id as string, session_id: sid });
    const nack = await worker.events(sid, c.lease_id as string, [{ n: 1, payload: { s: "x".repeat(MAX_EVENT_BYTES) } }]);
    expect(nack).toMatchObject({ t: "nack", reason: "bad_frame" });
    const r = await h.admin.request({ t: "transcript.read", session_id: sid });
    expect(r.events).toEqual([]);
  });
});
