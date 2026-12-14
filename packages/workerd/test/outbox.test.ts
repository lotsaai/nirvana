import { expect, test } from "bun:test";
import { MAX_EVENT_BYTES, MAX_STRING_BYTES, WorkerFrame, newId, type Json } from "@nirvana/protocol";
import { EnqueueError, boundPayload } from "../src/index.ts";
import { canary, makeDaemon } from "./utils.ts";
import { must } from "../src/must.ts";

const rows = (d: ReturnType<typeof makeDaemon>, id: string) =>
  d.sqlite.query("select seq, type, ts, payload from outbox where session_id = ? order by seq").all(id) as {
    seq: number;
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

test("enqueue assigns consecutive seqs and stores the event", () => {
  const { d, s } = setup();
  expect(d.outbox.enqueue(s.id, "a", { n: 1 })).toBe(1);
  expect(d.outbox.enqueue(s.id, "b", { n: 2 }, { ts: "2026-01-01T00:00:00.000Z" })).toBe(2);
  expect(rows(d, s.id).map((r) => [r.seq, r.type])).toEqual([
    [1, "a"],
    [2, "b"],
  ]);
  expect(must(rows(d, s.id)[1], "rows(d, s.id)[1]").ts).toBe("2026-01-01T00:00:00.000Z");
  expect(must(d.store.get(s.id), "the session").lastSeq).toBe(2);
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
  const item = { seq: r.seq, ts: r.ts, type: r.type, payload };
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
  expect(d.store.get(s.id)).toMatchObject({ lastSeq: 0, terminalSeq: null, state: "running" });
  // null / missing payloads are stored as {} (the control plane rejects a null payload)
  d.outbox.enqueue(s.id, "x", null);
  expect(JSON.parse(must(rows(d, s.id)[0], "rows(d, s.id)[0]").payload)).toEqual({});
});

test("the result sets terminal_seq and the state in the enqueue transaction; nothing can be enqueued after it", () => {
  const { d, s } = setup();
  d.outbox.enqueue(s.id, "a", {});
  let inTx = false;
  const seq = d.outbox.enqueueResult(s.id, { status: "completed" }, () => (inTx = true));
  expect(inTx).toBe(true);
  expect(seq).toBe(2);
  expect(d.store.get(s.id)).toMatchObject({ terminalSeq: 2, state: "settled", lastSeq: 2 });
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
  expect(rows(d, s2.id)).toEqual([]);
  expect(d.store.get(s2.id)).toMatchObject({ terminalSeq: null, state: "running", lastSeq: 0 });
});

test("ack deletes the rows and sets acked_seq in one transaction (fault injection: the second write fails)", () => {
  const { d, s } = setup();
  for (let i = 0; i < 5; i++) d.outbox.enqueue(s.id, "e", { i });
  d.sqlite.run("create trigger boom before update of acked_seq on sessions begin select raise(abort, 'injected'); end");
  expect(() => d.outbox.ack(s.id, 3)).toThrow(/injected/u);
  expect(rows(d, s.id)).toHaveLength(5); // the delete was rolled back with the failed update
  expect(must(d.store.get(s.id), "the session").ackedSeq).toBe(0);
  d.sqlite.run("drop trigger boom");
  d.outbox.ack(s.id, 3);
  expect(rows(d, s.id).map((r) => r.seq)).toEqual([4, 5]);
  expect(must(d.store.get(s.id), "the session").ackedSeq).toBe(3);
  d.outbox.ack(s.id, 2); // a lower cursor never moves acked backwards
  expect(must(d.store.get(s.id), "the session").ackedSeq).toBe(3);
});

test("acking the queued result closes the session; an interrupted session drops its outbox", () => {
  const { d, s } = setup();
  d.outbox.enqueue(s.id, "a", {});
  d.outbox.enqueueResult(s.id, { status: "completed" });
  d.outbox.ack(s.id, 1);
  expect(must(d.store.get(s.id), "the session").state).toBe("settled");
  d.outbox.ack(s.id, 2);
  expect(d.store.get(s.id)).toMatchObject({ state: "closed", ackedSeq: 2 });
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
  expect(must(d.store.get(s.id), "the session").lastSeq).toBe(0);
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
  expect(d.store.get(s.id)).toMatchObject({ lastSeq: 0, terminalSeq: null });
  // a nested non-finite number becomes a null leaf, which the control plane's Event schema accepts
  expect(d.outbox.enqueue(s.id, "metric", { v: Infinity })).toBe(1);
});
