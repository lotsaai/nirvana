import { describe, expect, test } from "bun:test";
import type { Json } from "../src/index.ts";
import {
  ADMIN_FRAME_TYPES,
  AdminFrame,
  HelloFrame,
  MAX_BATCH_EVENTS,
  MAX_STRING_BYTES,
  ServerFrame,
  WORKER_FRAME_TYPES,
  WorkerFrame,
  newId,
} from "../src/index.ts";

const ev = (i: number, payload: Json = { i }) => ({ id: newId(), ts: "t", type: "msg", payload });
const ok = (schema: { safeParse(v: Json): { success: boolean } }, v: Json) => expect(schema.safeParse(v).success).toBe(true);
const bad = (schema: { safeParse(v: Json): { success: boolean } }, v: Json) => expect(schema.safeParse(v).success).toBe(false);

describe("hello", () => {
  test("admin and worker forms", () => {
    ok(HelloFrame, { t: "hello", role: "admin", token: "x" });
    ok(HelloFrame, { t: "hello", role: "worker", token: "x", tags: ["linux"], runners: ["claude"], capacity: { slots: 2 } });
    bad(HelloFrame, { t: "hello", role: "worker", token: "x" }); // worker fields are required
    bad(HelloFrame, { t: "hello", role: "root", token: "x" });
    bad(HelloFrame, { t: "hello", role: "admin" }); // no token
    bad(HelloFrame, { t: "hello", role: "admin", token: "x", extra: 1 }); // strict
    bad(HelloFrame, { t: "hello", role: "worker", token: "x", tags: [], runners: ["codex"], capacity: { slots: 1 } });
    bad(HelloFrame, { t: "hello", role: "worker", token: "x", tags: [], runners: [], capacity: { slots: 0 } });
    bad(HelloFrame, { t: "hello", role: "worker", token: "x", tags: [], runners: [], capacity: { slots: 1 }, sessions: ["not-an-id"] });
    const S = newId();
    ok(HelloFrame, {
      t: "hello",
      role: "worker",
      token: "x",
      tags: [],
      runners: [],
      capacity: { slots: 1 },
      sessions: [{ session_id: S, unacked: [newId()] }],
    });
    bad(HelloFrame, {
      t: "hello",
      role: "worker",
      token: "x",
      tags: [],
      runners: [],
      capacity: { slots: 1 },
      sessions: [{ session_id: S, unacked: ["1"] }],
    });
    bad(HelloFrame, {
      t: "hello",
      role: "worker",
      token: "x",
      tags: [],
      runners: [],
      capacity: { slots: 1 },
      sessions: [{ session_id: S }],
    });
  });
});

describe("worker frames", () => {
  const [L, T, S] = [newId(), newId(), newId()];
  test("valid", () => {
    ok(WorkerFrame, { t: "heartbeat" });
    ok(WorkerFrame, { t: "claim", rid: newId(), task_id: T });
    ok(WorkerFrame, { t: "lease_renew", rid: newId(), task_id: T, lease_id: L });
    ok(WorkerFrame, { t: "decline", task_id: T, reason: "workspace retained" });
    ok(WorkerFrame, { t: "session_events", session_id: S, lease_id: L, events: [ev(1), ev(2)] });
    ok(WorkerFrame, {
      t: "session_open",
      rid: newId(),
      session_id: S,
      task_id: T,
      lease_id: L,
      runner: "pi",
      workspace: { driver: "jj", path: "/p", branch: "agent/x", repoPath: "/r", baseSha: "a".repeat(40), baseRef: "main", hubPath: "/h" },
    });
    ok(WorkerFrame, { t: "session_open", rid: newId(), session_id: S, task_id: T, lease_id: L, runner: "pi", workspace: null });
  });
  test("malformed", () => {
    bad(WorkerFrame, { t: "nope" });
    bad(WorkerFrame, { t: "claim", task_id: T }); // no rid
    bad(WorkerFrame, { t: "claim", rid: newId() }); // no task
    bad(WorkerFrame, { t: "claim", rid: newId(), task_id: T, extra: 1 });
    bad(WorkerFrame, { t: "session_events", session_id: S, lease_id: L, events: [] });
    bad(WorkerFrame, { t: "session_events", session_id: S, lease_id: L, events: [{ ...ev(1), id: crypto.randomUUID() }] }); // v4 id
    bad(WorkerFrame, { t: "session_events", session_id: S, lease_id: L, events: [{ ts: "t", type: "msg", payload: 1 }] }); // no id
    bad(WorkerFrame, { t: "session_events", session_id: S, lease_id: L, events: [{ ...ev(1), extra: 1 }] }); // strict
    bad(WorkerFrame, { t: "session_events", session_id: S, lease_id: L, events: [{ id: newId(), ts: "t", type: "", payload: 1 }] });
    bad(WorkerFrame, { t: "session_open", rid: newId(), session_id: S, task_id: T, lease_id: L, runner: "any", workspace: null });
    bad(WorkerFrame, {
      t: "session_open",
      rid: newId(),
      session_id: S,
      task_id: T,
      lease_id: L,
      runner: "pi",
      workspace: { driver: "jj" },
    });
  });
  test("ids must be lowercase UUID v7", () => {
    const v4 = crypto.randomUUID();
    bad(WorkerFrame, { t: "claim", rid: v4, task_id: T });
    bad(WorkerFrame, { t: "claim", rid: newId(), task_id: v4 });
    bad(WorkerFrame, { t: "claim", rid: newId(), task_id: T.toUpperCase() });
    bad(WorkerFrame, { t: "lease_renew", rid: newId(), task_id: T, lease_id: "1" });
    bad(WorkerFrame, { t: "session_events", session_id: S, lease_id: 7, events: [ev(1)] });
  });
  test("oversized: batch count, one string over 128 KiB, event over 256 KiB", () => {
    const many = Array.from({ length: MAX_BATCH_EVENTS + 1 }, (_, i) => ev(i + 1));
    bad(WorkerFrame, { t: "session_events", session_id: S, lease_id: L, events: many });
    ok(WorkerFrame, { t: "session_events", session_id: S, lease_id: L, events: many.slice(0, MAX_BATCH_EVENTS) });
    const atCap = "x".repeat(MAX_STRING_BYTES);
    ok(WorkerFrame, { t: "session_events", session_id: S, lease_id: L, events: [ev(1, { s: atCap })] });
    bad(WorkerFrame, { t: "session_events", session_id: S, lease_id: L, events: [ev(1, { s: `${atCap}x` })] });
    bad(WorkerFrame, { t: "session_events", session_id: S, lease_id: L, events: [ev(1, { deep: [{ s: `${atCap}x` }] })] });
    bad(WorkerFrame, { t: "session_events", session_id: S, lease_id: L, events: [ev(1, { a: atCap, b: atCap, c: "y" })] }); // 256 KiB+
    bad(WorkerFrame, { t: "session_events", session_id: S, lease_id: L, events: [ev(1, { [`${atCap}k`]: 1 })] }); // key too
    // multi-byte: 128 KiB limit is in bytes, not code units
    bad(WorkerFrame, { t: "session_events", session_id: S, lease_id: L, events: [ev(1, { s: "é".repeat(MAX_STRING_BYTES / 2 + 1) })] });
  });
});

describe("admin frames", () => {
  const T = newId();
  test("valid", () => {
    ok(AdminFrame, { t: "task.create", rid: newId(), title: "t", prompt: "p", repo: "/r" });
    ok(AdminFrame, {
      t: "task.create",
      rid: newId(),
      id: newId(),
      title: "t",
      prompt: "p",
      repo: "/r",
      base_ref: "refs/heads/dev",
      required_tags: ["a"],
      runner: "any",
    });
    ok(AdminFrame, { t: "task.get", rid: newId(), task_id: T });
    ok(AdminFrame, { t: "task.list", rid: newId(), status: "queued", limit: 10 });
    ok(AdminFrame, { t: "task.cancel", rid: newId(), task_id: T });
    ok(AdminFrame, { t: "worker.add", rid: newId(), tags: ["linux"], runners: ["claude"], capacity: { slots: 1 } });
    ok(AdminFrame, { t: "transcript.read", rid: newId(), task_id: T, after_id: newId() });
    ok(AdminFrame, { t: "transcript.follow", rid: newId(), session_id: newId() });
  });
  test("malformed: base ref, exactly one transcript target, unknown status", () => {
    bad(AdminFrame, { t: "task.create", rid: newId(), title: "t", prompt: "p", repo: "/r", base_ref: "main~1" });
    bad(AdminFrame, { t: "task.create", rid: newId(), title: "t", prompt: "p", repo: "/r", base_ref: "refs/heads/agent/x" });
    bad(AdminFrame, { t: "task.create", rid: newId(), title: "", prompt: "p", repo: "/r" });
    bad(AdminFrame, { t: "task.list", rid: newId(), status: "bogus" });
    bad(AdminFrame, { t: "task.list", rid: newId(), limit: 1000 });
    bad(AdminFrame, { t: "transcript.read", rid: newId() });
    bad(AdminFrame, { t: "transcript.read", rid: newId(), task_id: T, session_id: newId() });
    bad(AdminFrame, { t: "transcript.follow", rid: newId(), task_id: T, after_id: "3" });
    bad(AdminFrame, { t: "task.get", rid: newId(), task_id: crypto.randomUUID() });
  });
  test("each role's frame types are disjoint", () => {
    for (const t of WORKER_FRAME_TYPES) expect(ADMIN_FRAME_TYPES.has(t)).toBe(false);
    expect(WORKER_FRAME_TYPES.has("session_events")).toBe(true);
    expect(ADMIN_FRAME_TYPES.has("task.create")).toBe(true);
  });
});

describe("server frames", () => {
  test("parse leniently", () => {
    ok(ServerFrame, { t: "res", rid: newId(), ok: true, anything: [1] });
    ok(ServerFrame, { t: "ack", session_id: newId(), ids: [newId()] });
    bad(ServerFrame, { t: "ack", session_id: newId(), ids: ["3"] });
    ok(ServerFrame, { t: "nack", session_id: newId(), reason: "stale_lease" });
    ok(ServerFrame, { t: "follow_end", session_id: newId(), reason: "completed" });
    bad(ServerFrame, { t: "res", ok: true });
    bad(ServerFrame, { t: "unknown" });
  });
});
