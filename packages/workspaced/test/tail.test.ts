import { readFileSync } from "node:fs";
import { newId } from "@nirvana/protocol";
import { join } from "node:path";
import { expect, test } from "bun:test";
import { createTail } from "../src/index.ts";
import { canary, logLine, logRaw, makeDaemon, waitFor } from "./utils.ts";
import { must } from "../src/must.ts";

const types = (d: ReturnType<typeof makeDaemon>, id: string) =>
  (d.sqlite.query("select type from outbox where session_id = ? order by rowid").all(id) as { type: string }[]).map((r) => r.type);
const setup = () => {
  const d = makeDaemon({ cpUrl: "ws://127.0.0.1:1/ws" });
  return { d, s: d.seed() };
};

test("lines are enqueued in order with their own ids and log_offset advances; a partial trailing line waits for its newline", () => {
  const { d, s } = setup();
  const a = logLine(s.dir, "a", { n: 1 });
  const b = logLine(s.dir, "b", { n: 2 }, "2026-02-03T04:05:06.000Z");
  const c = newId();
  logRaw(s.dir, `{"id":"${c}","type":"c","payload":{"n":`);
  expect(d.tail.drain(s.id)).toBe(2);
  expect(d.outbox.unacked(s.id)).toEqual([a, b]);
  const first = Buffer.byteLength(`${JSON.stringify({ id: a, type: "a", payload: { n: 1 } })}\n`);
  expect(must(d.store.get(s.id), "the session").logOffset).toBeGreaterThan(first);
  expect(d.tail.drain(s.id)).toBe(0); // still partial
  logRaw(s.dir, "3}}\n");
  expect(d.tail.drain(s.id)).toBe(1);
  expect(d.outbox.unacked(s.id)).toEqual([a, b, c]);
  expect((d.sqlite.query("select ts from outbox where id = ?").get(b) as { ts: string }).ts).toBe("2026-02-03T04:05:06.000Z");
  expect(must(d.store.get(s.id), "the session").logOffset).toBe(Buffer.byteLength(readFileSync(join(s.dir, "events.jsonl"), "utf8")));
});

test("a restarted tail resumes from log_offset: every line exactly once", () => {
  const { d, s } = setup();
  for (let i = 0; i < 7; i++) logLine(s.dir, "e", { i });
  d.tail.drain(s.id);
  for (let i = 7; i < 12; i++) logLine(s.dir, "e", { i });
  const again = createTail({ db: d.db, outbox: d.outbox, store: d.store }); // a new process: no memory of the first
  expect(again.drain(s.id)).toBe(5);
  const payloads = (d.sqlite.query("select payload from outbox order by rowid").all() as { payload: string }[]).map(
    (r) => JSON.parse(r.payload).i,
  );
  expect(payloads).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11]);
});

test("log_offset and the enqueue are one transaction (fault injection: the offset update fails)", () => {
  const { d, s } = setup();
  logLine(s.dir, "a");
  logLine(s.dir, "b");
  d.sqlite.run("create trigger boom before update of log_offset on sessions begin select raise(abort, 'injected'); end");
  expect(() => d.tail.drain(s.id)).toThrow(/injected/u);
  expect(types(d, s.id)).toEqual([]);
  expect(d.store.get(s.id)).toMatchObject({ logOffset: 0 });
  d.sqlite.run("drop trigger boom");
  expect(d.tail.drain(s.id)).toBe(2);
  expect(types(d, s.id)).toEqual(["a", "b"]);
});

test("a bad line becomes an invalid_line event with an id the worker makes, without its content; CRLF and blank lines are tolerated", () => {
  const { d, s } = setup();
  const secret = canary("secret");
  const ok = newId();
  logRaw(s.dir, `not json ${secret}\n`);
  logRaw(s.dir, `[1,2]\n\n`);
  logRaw(s.dir, `{"id":"${newId()}","payload":{}}\n`);
  logRaw(s.dir, `{"type":"no-id","payload":{}}\n`);
  logRaw(s.dir, `{"id":"${crypto.randomUUID()}","type":"v4-id","payload":{}}\n`);
  logRaw(s.dir, `{"id":"${ok}","type":"ok","payload":{"a":1}}\r\n`);
  d.tail.drain(s.id);
  expect(types(d, s.id)).toEqual(["invalid_line", "invalid_line", "invalid_line", "invalid_line", "invalid_line", "ok"]);
  const ids = d.outbox.unacked(s.id);
  expect(ids.at(-1)).toBe(ok);
  expect(new Set(ids).size).toBe(ids.length);
  const all = JSON.stringify(d.sqlite.query("select payload from outbox").all());
  expect(all).not.toContain(secret);
  expect(all).toContain("id must be a UUID v7");
});

test("a line reusing an id still in the outbox becomes an invalid_line and the tail goes on", () => {
  const { d, s } = setup();
  const id = logLine(s.dir, "a");
  logLine(s.dir, "dup", {}, undefined, id);
  logLine(s.dir, "after");
  d.tail.drain(s.id);
  expect(types(d, s.id)).toEqual(["a", "invalid_line", "after"]);
});

test("an event that cannot be queued is reported as invalid_line and the tail goes on", () => {
  const { d, s } = setup();
  logRaw(s.dir, `{"id":"${newId()}","type":"${"t".repeat(65)}","payload":{}}\n`); // type too long for the protocol
  logLine(s.dir, "after");
  d.tail.drain(s.id);
  expect(types(d, s.id)).toEqual(["invalid_line", "after"]);
});

test("a line longer than the limit is skipped with one invalid_line once its newline arrives, and reading resumes after it", () => {
  const { d, s } = setup();
  const tail = createTail({ db: d.db, outbox: d.outbox, store: d.store, chunkBytes: 256, maxLineBytes: 1024 });
  logLine(s.dir, "before");
  logRaw(s.dir, `{"type":"huge","payload":"${"x".repeat(5000)}`); // no newline yet: the line is still being written
  tail.drain(s.id);
  expect(types(d, s.id)).toEqual(["before"]);
  logRaw(s.dir, `${"y".repeat(3000)}"}\n`);
  logLine(s.dir, "after");
  tail.drain(s.id);
  expect(types(d, s.id)).toEqual(["before", "invalid_line", "after"]);
});

test("a restart in the middle of an over-long line yields exactly one event for it", () => {
  const { d, s } = setup();
  const opts = { db: d.db, outbox: d.outbox, store: d.store, chunkBytes: 256, maxLineBytes: 1024 };
  logLine(s.dir, "before");
  logRaw(s.dir, `{"type":"huge","payload":"${"x".repeat(5000)}`);
  createTail(opts).drain(s.id);
  const start = must(d.store.get(s.id), "the session").logOffset;
  expect(start).toBe(readFileSync(join(s.dir, "events.jsonl")).indexOf('{"type":"huge"')); // still at the start of the long line
  logRaw(s.dir, `${"y".repeat(3000)}`);
  createTail(opts).drain(s.id); // a new process
  logRaw(s.dir, `"}\n`);
  logLine(s.dir, "after");
  createTail(opts).drain(s.id); // and another
  expect(types(d, s.id)).toEqual(["before", "invalid_line", "after"]);
});

test("a line spanning several read windows is read whole", () => {
  const { d, s } = setup();
  const tail = createTail({ db: d.db, outbox: d.outbox, store: d.store, chunkBytes: 64 });
  logLine(s.dir, "long", { text: "z".repeat(1000) });
  logLine(s.dir, "next");
  expect(tail.drain(s.id)).toBe(2);
  expect(
    JSON.parse((d.sqlite.query("select payload from outbox order by rowid limit 1").get() as { payload: string }).payload).text,
  ).toHaveLength(1000);
});

test("a canary credential in a tailed event never reaches the outbox", () => {
  const key = canary("key");
  const d = makeDaemon({ cpUrl: "ws://127.0.0.1:1/ws", env: { SECRET_ENV: key }, config: { credentialEnv: ["SECRET_ENV"] } });
  const s = d.seed();
  logLine(s.dir, "tool_result", { output: `leaked ${key}`, nested: { deep: [key] } });
  logLine(s.dir, `t-${key}`.slice(0, 64));
  d.tail.drain(s.id);
  const all = JSON.stringify(d.sqlite.query("select type, payload from outbox").all());
  expect(all).not.toContain(key);
  expect(all).toContain("[redacted]");
});

test("nothing is tailed for a session that has its result queued, is final, or has no log yet", () => {
  const { d, s } = setup();
  expect(d.tail.drain(s.id)).toBe(0); // no events.jsonl
  logLine(s.dir, "a");
  d.tail.drain(s.id);
  d.outbox.enqueueResult(s.id, { status: "completed" });
  logLine(s.dir, "late");
  expect(d.tail.drain(s.id)).toBe(0);
  expect(types(d, s.id)).toEqual(["a", "result"]);
  expect(d.tail.drain("00000000-0000-7000-8000-000000000000")).toBe(0);
});

test("watch polls until stopped", async () => {
  const { d, s } = setup();
  const stop = d.tail.watch(s.id, 5);
  logLine(s.dir, "live");
  await waitFor(() => types(d, s.id).length === 1, "the watcher to enqueue");
  stop();
});

test("a tailed ts with a credential in a date comment is stored canonically, never verbatim", () => {
  const { d, s } = setup();
  const secret = canary("secret");
  logRaw(s.dir, `${JSON.stringify({ id: newId(), ts: `Thu, 01 Jan 2026 00:00:00 GMT (${secret})`, type: "a", payload: {} })}\n`);
  d.tail.drain(s.id);
  expect(JSON.stringify(d.sqlite.query("select ts, payload from outbox").all())).not.toContain(secret);
  expect(types(d, s.id)).toEqual(["a"]);
});

test("a tailed line of type `result` becomes an invalid_line (no content), never a wire result; the session stays open", () => {
  const { d, s } = setup();
  const secret = canary("secret");
  logRaw(s.dir, `${JSON.stringify({ id: newId(), type: "result", payload: { status: "completed", note: secret } })}\n`);
  logLine(s.dir, "after");
  d.tail.drain(s.id);
  expect(types(d, s.id)).toEqual(["invalid_line", "after"]);
  expect(JSON.stringify(d.sqlite.query("select payload from outbox").all())).not.toContain(secret);
  expect(d.store.get(s.id)).toMatchObject({ resultQueued: false, state: "running" });
});

test("watch drains a big backlog across several turns of the event loop instead of starving it", async () => {
  const { d, s } = setup();
  const N = 4000;
  for (let i = 0; i < N; i++) logLine(s.dir, "e", { i, pad: "p".repeat(100) });
  const tail = createTail({ db: d.db, outbox: d.outbox, store: d.store, pollBytes: 50_000 });
  const seen = new Set<number>();
  let spinning = true;
  const spin = () => {
    seen.add(d.outbox.count(s.id)); // what the rest of the process (heartbeats, acks) would observe between passes
    if (spinning) setImmediate(spin);
  };
  setImmediate(spin);
  const stop = tail.watch(s.id, 1);
  await waitFor(() => d.outbox.count(s.id) === N, "the whole backlog");
  spinning = false;
  stop();
  const partial = [...seen].filter((n) => n > 0 && n < N);
  expect(partial.length).toBeGreaterThan(2); // the loop ran while the backlog was still being drained
  expect(d.outbox.count(s.id)).toBe(N);
});

test("a tailed line whose payload overflows to Infinity becomes an invalid_line and does not block the session", () => {
  const { d, s } = setup();
  logRaw(s.dir, `{"id":"${newId()}","type":"metric","payload":1e400}\n`);
  logLine(s.dir, "after");
  d.tail.drain(s.id);
  expect(types(d, s.id)).toEqual(["invalid_line", "after"]);
  expect(d.outbox.count(s.id)).toBe(2);
});

test("skipping over-long lines counts against the poll budget: many short turns, offset stays until the newline", () => {
  const { d, s } = setup();
  const tail = createTail({ db: d.db, outbox: d.outbox, store: d.store, chunkBytes: 1024, maxLineBytes: 2048, pollBytes: 4096 });
  const long = (c: string) => `{"type":"huge","payload":"${c.repeat(40_000)}"}\n`;
  logLine(s.dir, "before");
  logRaw(s.dir, long("x"));
  logRaw(s.dir, long("y"));
  logLine(s.dir, "after");
  const total = Buffer.byteLength(readFileSync(join(s.dir, "events.jsonl"), "utf8"));
  const first = tail.pass(s.id, 4096);
  expect(first.more).toBe(true); // one budget, not the whole 80 KB backlog
  expect(types(d, s.id)).toEqual(["before"]);
  const lineStart = must(d.store.get(s.id), "the session").logOffset;
  let turns = 1;
  for (let r = first; r.more; turns++) {
    r = tail.pass(s.id, 4096);
    if (types(d, s.id).length === 1) expect(must(d.store.get(s.id), "the session").logOffset).toBe(lineStart); // not past the line before its newline
    if (turns > 1000) throw new Error("no progress");
  }
  expect(turns).toBeGreaterThan(10);
  expect(types(d, s.id)).toEqual(["before", "invalid_line", "invalid_line", "after"]);
  expect(must(d.store.get(s.id), "the session").logOffset).toBe(total);
});

test("detecting over-long lines counts the window it read against the poll budget", () => {
  const { d, s } = setup();
  const tail = createTail({ db: d.db, outbox: d.outbox, store: d.store, chunkBytes: 1024, maxLineBytes: 2048, pollBytes: 4096 });
  const N = 10;
  for (let i = 0; i < N; i++) logRaw(s.dir, `${"x".repeat(2048 + 9)}\n`); // each line is maxLine + 10 bytes with its newline
  logLine(s.dir, "after");
  const first = tail.pass(s.id, 4096);
  expect(first.more).toBe(true);
  expect(first.count).toBeLessThanOrEqual(3); // about one budget of lines, not all ten
  let turns = 1;
  for (let r = first; r.more; turns++) {
    r = tail.pass(s.id, 4096);
    if (turns > 100) throw new Error("no progress");
  }
  expect(turns).toBeGreaterThan(3);
  expect(types(d, s.id)).toEqual([...Array.from({ length: N }, () => "invalid_line"), "after"]);
});
