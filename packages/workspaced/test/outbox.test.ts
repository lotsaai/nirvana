import { expect, test } from "bun:test";
import { MAX_EVENT_BYTES, MAX_STRING_BYTES, WorkerFrame, newId, type Json } from "@nirvana/protocol";
import { EnqueueError, boundPayload } from "../src/index.ts";
import { canary, makeDaemon } from "./utils.ts";
import { must } from "../src/must.ts";

const rows = (d: ReturnType<typeof makeDaemon>, id: string) =>
  d.sqlite.query("select id, type, ts, payload from outbox where session_id = ? order by rowid").all(id) as {
    id: string;
    type: string;
    ts: string;
    payload: string;
  }[];

/** A value the type system refuses, for the runtime guard behind it: the payload of a tailed line is parsed JSON, but redaction and callers are not trusted to keep it so. */
const notJson = (v: bigint | symbol | object): Json => v as never;

function setup(env: Record<string, string> = {}, credentialEnv: string[] = []) {
  const d = makeDaemon({ cpUrl: "ws://127.0.0.1:1/ws", env, config: { credentialEnv } });
  return { d, s: d.seed() };
}

test("enqueue keeps the given id (or makes one) and stores the event in emit order", () => {
  const { d, s } = setup();
  const given = newId();
  expect(d.outbox.enqueue(s.id, "a", { n: 1 }, { id: given })).toBe(given);
  const made = d.outbox.enqueue(s.id, "b", { n: 2 }, { ts: "2026-01-01T00:00:00.000Z" });
  expect(made).not.toBe(given);
  expect(rows(d, s.id).map((r) => [r.id, r.type])).toEqual([
    [given, "a"],
    [made, "b"],
  ]);
  expect(must(rows(d, s.id)[1], "rows(d, s.id)[1]").ts).toBe("2026-01-01T00:00:00.000Z");
  expect(d.outbox.unacked(s.id)).toEqual([given, made]);
});

test("an id that is not a UUID v7, or one already in the outbox, is bad_event and nothing is written", () => {
  const { d, s } = setup();
  const id = d.outbox.enqueue(s.id, "a", {});
  for (const bad of ["1", crypto.randomUUID(), id]) {
    expect(() => d.outbox.enqueue(s.id, "a", {}, { id: bad })).toThrow(EnqueueError);
  }
  expect(rows(d, s.id)).toHaveLength(1);
});

test("redaction: the worker token, configured credentials and token patterns never reach the outbox (events and result)", () => {
  const key = canary("key");
  const { d, s } = setup({ MY_KEY: key }, ["MY_KEY"]);
  const patterns = [`sk-ant-${canary("x")}`, `ghp_${"A".repeat(20)}`, `Bearer ${canary("b")}`];
  d.outbox.enqueue(s.id, "tool_result", { out: `token=${d.config.token}`, nested: [{ k: key }], [key]: 1, p: patterns });
  d.outbox.enqueueResult(s.id, { status: "completed", summary: `echo ${key} and ${d.config.token}` });
  const all = JSON.stringify(rows(d, s.id));
  for (const secret of [key, d.config.token, ...patterns]) expect(all).not.toContain(secret);
  expect(all).toContain("[redacted]");
});

test("bound: a string leaf is cut at 128 KiB on a code point; the event stays whole", () => {
  const { d, s } = setup();
  const text = "é".repeat(100_000); // 200,000 bytes
  d.outbox.enqueue(s.id, "msg", { text });
  const p = JSON.parse(must(rows(d, s.id)[0], "rows(d, s.id)[0]").payload) as { text: string };
  expect(Buffer.byteLength(p.text)).toBeLessThanOrEqual(MAX_STRING_BYTES);
  expect(Buffer.byteLength(p.text)).toBeGreaterThan(MAX_STRING_BYTES - 4);
  expect(p.text).not.toContain("�");
});

test("bound: an event of 3 x 128 KiB strings becomes {truncated, bytes} and passes the protocol's event limits", () => {
  const { d, s } = setup();
  const big = "x".repeat(MAX_STRING_BYTES);
  d.outbox.enqueue(s.id, "msg", { a: big, b: big, c: big });
  const r = must(rows(d, s.id)[0], "rows(d, s.id)[0]");
  const payload = JSON.parse(r.payload) as { truncated: boolean; bytes: number };
  expect(payload.truncated).toBe(true);
  expect(payload.bytes).toBeGreaterThan(3 * MAX_STRING_BYTES);
  expect(Object.keys(payload).sort()).toEqual(["bytes", "truncated"]);
  const item = { id: r.id, ts: r.ts, type: r.type, payload };
  const frame = { t: "session_events", session_id: newId(), lease_id: newId(), events: [item] };
  expect(WorkerFrame.safeParse(frame).success).toBe(true);
  expect(Buffer.byteLength(JSON.stringify(item))).toBeLessThanOrEqual(MAX_EVENT_BYTES);
});

test("bound: a truncated result keeps its status (the control plane needs it); a field name over the limit truncates the payload", () => {
  const { d, s } = setup();
  const big = "x".repeat(MAX_STRING_BYTES);
  d.outbox.enqueueResult(s.id, { status: "failed", a: big, b: big, c: big });
  expect(JSON.parse(must(rows(d, s.id)[0], "rows(d, s.id)[0]").payload)).toMatchObject({ status: "failed", truncated: true });
  expect(boundPayload("msg", "t", { ["k".repeat(MAX_STRING_BYTES + 1)]: 1 })).toMatchObject({ truncated: true });
});

test("a payload that cannot be queued is rejected before anything is written", () => {
  const { d, s } = setup();
  type Deep = { [key: string]: Deep };
  const deep: Deep = {};
  let cur = deep;
  for (let i = 0; i < 200_000; i++) {
    const next: Deep = {};
    cur.n = next;
    cur = next;
  }
  for (const [type, payload] of [
    ["", {}],
    ["x".repeat(65), {}],
    ["ok", notJson(10n)],
    ["ok", deep],
  ] as const) {
    expect(() => d.outbox.enqueue(s.id, type, payload)).toThrow(EnqueueError);
  }
  expect(() => d.outbox.enqueueResult(s.id, { status: "weird" })).toThrow(/status/u);
  expect(() => d.outbox.enqueueResult(s.id, "just text")).toThrow(EnqueueError);
  expect(rows(d, s.id)).toEqual([]);
  expect(d.store.get(s.id)).toMatchObject({ resultQueued: false, state: "running" });
  // null / missing payloads are stored as {} (the control plane rejects a null payload)
  d.outbox.enqueue(s.id, "x", null);
  expect(JSON.parse(must(rows(d, s.id)[0], "rows(d, s.id)[0]").payload)).toEqual({});
});

test("the result sets result_queued and the state in the enqueue transaction; nothing can be enqueued after it", () => {
  const { d, s } = setup();
  d.outbox.enqueue(s.id, "a", {});
  let inTx = false;
  const id = d.outbox.enqueueResult(s.id, { status: "completed" }, () => (inTx = true));
  expect(inTx).toBe(true);
  expect(rows(d, s.id).at(-1)).toMatchObject({ id, type: "result" });
  expect(d.store.get(s.id)).toMatchObject({ resultQueued: true, state: "settled" });
  for (const f of [() => d.outbox.enqueue(s.id, "late", {}), () => d.outbox.enqueueResult(s.id, { status: "failed" })]) {
    expect(f).toThrow(/already queued/u);
  }
  // fault injection: a failure after the insert (in the caller's part of the transaction) rolls the whole result back
  const s2 = d.seed();
  expect(() =>
    d.outbox.enqueueResult(s2.id, { status: "completed" }, () => {
      throw new Error("boom");
    }),
  ).toThrow("boom");
  expect(d.store.get(s2.id)).toMatchObject({ resultQueued: false, state: "running" });
});

test("ack deletes exactly the named ids; closing on the result is in the same transaction (fault injection)", () => {
  const { d, s } = setup();
  const ids = Array.from({ length: 4 }, (_, i) => d.outbox.enqueue(s.id, "e", { i }));
  d.outbox.ack(s.id, [must(ids[1], "id"), must(ids[3], "id"), newId()]); // an id not in the outbox changes nothing
  expect(rows(d, s.id).map((r) => r.id)).toEqual(ids.filter((_, k) => k === 0 || k === 2));
  const result = d.outbox.enqueueResult(s.id, { status: "completed" });
  d.sqlite.run("create trigger boom before update of state on sessions begin select raise(abort, 'injected'); end");
  expect(() => d.outbox.ack(s.id, [result])).toThrow(/injected/u);
  expect(rows(d, s.id).map((r) => r.id)).toEqual([...ids.filter((_, k) => k === 0 || k === 2), result]); // the delete was rolled back with the failed update
  d.sqlite.run("drop trigger boom");
  d.outbox.ack(s.id, [result]);
  expect(must(d.store.get(s.id), "the session").state).toBe("closed");
  // a closed session keeps the rows its lost acks left; they can still be acked
  expect(rows(d, s.id).map((r) => r.id)).toEqual(ids.filter((_, k) => k === 0 || k === 2));
  expect(d.outbox.pending()).toEqual([s.id]);
  d.outbox.ack(s.id, [must(ids[0], "id"), must(ids[2], "id")]);
  expect(rows(d, s.id)).toEqual([]);
  expect(must(d.store.get(s.id), "the session").state).toBe("closed");
});

test("acking the queued result closes the session; an interrupted session drops its outbox", () => {
  const { d, s } = setup();
  const a = d.outbox.enqueue(s.id, "a", {});
  const r = d.outbox.enqueueResult(s.id, { status: "completed" });
  d.outbox.ack(s.id, [a]);
  expect(must(d.store.get(s.id), "the session").state).toBe("settled");
  d.outbox.ack(s.id, [r]);
  expect(d.store.get(s.id)).toMatchObject({ state: "closed" });
  expect(rows(d, s.id)).toEqual([]);

  const s2 = d.seed();
  d.outbox.enqueue(s2.id, "a", {});
  expect(d.outbox.interrupt(s2.id)?.state).toBe("running");
  expect(must(d.store.get(s2.id), "the session").state).toBe("interrupted");
  expect(rows(d, s2.id)).toEqual([]);
  expect(d.outbox.interrupt(s2.id)).toBeNull();
  expect(() => d.outbox.enqueue(s2.id, "a", {})).toThrow(/interrupted/u);
});

test("ts is canonicalized at the boundary: text trailing a date never reaches the outbox; an unparsable ts is rejected", () => {
  const { d, s } = setup();
  const secret = canary("secret");
  let accepted = 0;
  // legacy date parsers accept comments and zone names after a date
  for (const ts of [
    `Thu, 01 Jan 2026 00:00:00 GMT (${secret})`,
    `Jan 1 2026 00:00:00 UTC (${secret})`,
    `2026-01-01T00:00:00.000Z ${secret}`,
  ]) {
    try {
      d.outbox.enqueue(s.id, "a", {}, { ts });
      accepted++;
    } catch (e) {
      expect(e).toBeInstanceOf(EnqueueError);
    }
  }
  expect(accepted).toBeGreaterThan(0); // at least the comment form parses, and is stored canonically
  for (const r of rows(d, s.id)) expect(r.ts).toMatch(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/u);
  expect(JSON.stringify(rows(d, s.id))).not.toContain(secret);
  expect(() => d.outbox.enqueue(s.id, "b", {}, { ts: `not a date ${secret}` })).toThrow(EnqueueError);
});

test("type `result` is only accepted through enqueueResult", () => {
  const { d, s } = setup();
  expect(() => d.outbox.enqueue(s.id, "result", { status: "completed" })).toThrow(/reserved/u);
  expect(rows(d, s.id)).toEqual([]);
  expect(must(d.store.get(s.id), "the session").resultQueued).toBe(false);
});

test("a top-level non-finite or non-JSON payload is rejected as bad_event and nothing is written", () => {
  const { d, s } = setup();
  for (const bad of [Infinity, -Infinity, NaN, notJson(() => 1), notJson(Symbol("x")), notJson({ toJSON: () => null })]) {
    expect(() => d.outbox.enqueue(s.id, "metric", bad)).toThrow(EnqueueError);
    try {
      d.outbox.enqueue(s.id, "metric", bad);
    } catch (e) {
      expect((e as EnqueueError).code).toBe("bad_event");
    }
  }
  expect(() => d.outbox.enqueueResult(s.id, Infinity)).toThrow(EnqueueError);
  expect(rows(d, s.id)).toEqual([]);
  expect(d.store.get(s.id)).toMatchObject({ resultQueued: false });
  // a nested non-finite number becomes a null leaf, which the control plane's Event schema accepts
  d.outbox.enqueue(s.id, "metric", { v: Infinity });
  expect(JSON.parse(must(rows(d, s.id)[0], "the row").payload)).toEqual({ v: null });
});
