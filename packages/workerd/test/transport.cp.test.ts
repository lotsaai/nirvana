import { afterEach, expect, test } from "bun:test";
import { startHarness, type Harness } from "@nirvana/control-plane/test-utils";
import { MAX_STRING_BYTES, type Json } from "@nirvana/protocol";
import { canary, logLine, makeDaemon, waitFor, type Daemon } from "./utils.ts";
import { must } from "../src/must.ts";

// The daemon's transport against the real control-plane server from PR2 (real WebSocket on loopback, real control.db).

const cleanup: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const f of cleanup.splice(0).reverse()) await f();
});

async function setup(o: { cp?: Parameters<typeof startHarness>[0]; daemon?: Partial<Parameters<typeof makeDaemon>[0]> } = {}) {
  const h = await startHarness({ leaseTtlMs: 30_000, ...o.cp });
  cleanup.push(() => h.stop());
  const r = await h.admin.request({ t: "worker.add", tags: [], runners: ["claude"], capacity: { slots: 1 } });
  expect(r.ok).toBe(true);
  const credential = canary("cred");
  const d = makeDaemon({
    cpUrl: h.url,
    config: { token: r.token as string, credentialEnv: ["WORKER_CREDENTIAL"] },
    env: { WORKER_CREDENTIAL: credential },
    ...o.daemon,
  });
  cleanup.push(() => d.stop());
  return { h, d, credential, workerId: r.worker_id as string };
}
/** Create a task and wait until the daemon has claimed it. */
async function claimed(h: Harness, d: Daemon) {
  d.transport.start();
  const taskId = await h.createTask();
  const row = await waitFor(() => d.store.forTask(taskId)[0], "the task to be claimed");
  return { taskId, row };
}
const transcript = async (h: Harness, sessionId: string) =>
  (await h.admin.request({ t: "transcript.read", session_id: sessionId, limit: 1000 })).events as {
    seq: number;
    type: string;
    payload: { [key: string]: Json };
  }[];
const cpTask = (h: Harness, taskId: string) =>
  (h.sqlite.query("select status from tasks where id = ?").get(taskId) as { status: string }).status;
const cpSession = (h: Harness, sessionId: string) =>
  h.sqlite.query("select status, result from sessions where id = ?").get(sessionId) as { status: string; result: string | null } | null;

test("offer -> claim -> open -> tailed events -> result: the transcript is readable mid-run and after; the task is done; the session is closed", async () => {
  const { h, d } = await setup();
  const { taskId, row } = await claimed(h, d);
  expect(cpTask(h, taskId)).toBe("leased");
  // the supervisor's part (PR4b): workspace ready, child running
  d.setRunning(row.id);
  await waitFor(() => must(d.store.get(row.id), "the session").opened, "session_open");
  expect(must(cpSession(h, row.id), "the control-plane session").status).toBe("running");
  expect(cpTask(h, taskId)).toBe("running");

  for (let i = 1; i <= 120; i++) logLine(row.dir, "assistant_text", { i });
  d.tail.drain(row.id);
  await waitFor(() => must(d.store.get(row.id), "the session").ackedSeq === 120, "120 events acked");
  expect((await transcript(h, row.id)).map((e) => e.seq)).toEqual(Array.from({ length: 120 }, (_, i) => i + 1)); // mid-run

  d.outbox.enqueueResult(row.id, { status: "completed", summary: "done" });
  await waitFor(() => must(d.store.get(row.id), "the session").state === "closed", "the session to close");
  expect(cpTask(h, taskId)).toBe("done");
  expect(must(cpSession(h, row.id), "the control-plane session").status).toBe("completed");
  const events = await transcript(h, row.id);
  expect(events).toHaveLength(121);
  expect(events.at(-1)).toMatchObject({ seq: 121, type: "result", payload: { status: "completed" } });
  expect(d.outbox.count(row.id)).toBe(0);
  expect(d.store.get(row.id)).toMatchObject({ ackedSeq: 121, terminalSeq: 121 });
});

test("#9 a canary credential in a tailed event and in the terminal payload reaches neither the outbox nor the control plane", async () => {
  const { h, d, credential } = await setup();
  const { row } = await claimed(h, d);
  d.setRunning(row.id);
  const token = d.config.token;
  // with the transport stopped nothing is sent yet, so the outbox can be inspected before any delivery
  await d.transport.stop();
  logLine(row.dir, "tool_result", { output: `key=${credential}`, nested: { arr: [`tok ${token}`] } });
  d.tail.drain(row.id);
  d.outbox.enqueueResult(row.id, { status: "completed", summary: `echoed ${credential} and ${token}` });
  const outboxDump = JSON.stringify(d.sqlite.query("select type, payload from outbox").all());
  for (const secret of [credential, token]) expect(outboxDump).not.toContain(secret);
  expect(outboxDump).toContain("[redacted]");
  d.transport.start();
  await waitFor(() => must(d.store.get(row.id), "the session").state === "closed", "the result to be acked");
  const cpDump = JSON.stringify([
    h.sqlite.query("select type, payload from events").all(),
    h.sqlite.query("select result from sessions").all(),
  ]);
  for (const secret of [credential, token]) expect(cpDump).not.toContain(secret);
  expect(cpDump).toContain("[redacted]");
});

test("#6 an event of 3 x 128 KiB strings is bounded to {truncated, bytes} and accepted by the control plane; a 200 KiB string is cut", async () => {
  const { h, d } = await setup();
  const { row } = await claimed(h, d);
  d.setRunning(row.id);
  const big = "x".repeat(MAX_STRING_BYTES);
  logLine(row.dir, "tool_result", { a: big, b: big, c: big });
  logLine(row.dir, "tool_result", { one: "y".repeat(200_000) });
  d.tail.drain(row.id);
  await waitFor(() => must(d.store.get(row.id), "the session").ackedSeq === 2, "both events acked");
  const [first, second] = await transcript(h, row.id);
  expect(must(first, "first").payload).toMatchObject({ truncated: true });
  expect(must(first, "first").payload.bytes).toBeGreaterThan(3 * MAX_STRING_BYTES);
  expect(must(second, "second").payload.one).toHaveLength(MAX_STRING_BYTES);
  // a result that is too big still settles the task: it keeps its status
  d.outbox.enqueueResult(row.id, { status: "failed", a: big, b: big, c: big });
  await waitFor(() => must(d.store.get(row.id), "the session").state === "closed", "the oversized result to be accepted");
  expect(cpTask(h, row.taskId)).toBe("failed");
});

test("#1 a claim reply the control plane never delivered is adopted from hello_ok.leases: one session row", async () => {
  let dropClaimReply = true;
  const { h, d } = await setup({
    cp: { dropFrame: (f) => (f.t === "res" && "lease_id" in f && dropClaimReply ? ((dropClaimReply = false), true) : false) },
  });
  d.transport.start();
  const taskId = await h.createTask();
  const row = await waitFor(() => d.store.forTask(taskId)[0], "the adopted session");
  expect(dropClaimReply).toBe(false); // the reply really was dropped
  expect(h.sqlite.query("select count(*) n from leases where task_id = ?").get(taskId)).toEqual({ n: 1 });
  expect(row.leaseId).toBe((h.sqlite.query("select id from leases where task_id = ?").get(taskId) as { id: string }).id);
  expect(row.state).toBe("claimed");
  // it works as a session: open, run, finish
  d.setRunning(row.id);
  logLine(row.dir, "e", {});
  d.tail.drain(row.id);
  d.outbox.enqueueResult(row.id, { status: "completed" });
  await waitFor(() => must(d.store.get(row.id), "the session").state === "closed", "closed");
  expect(d.store.all()).toHaveLength(1);
  expect(cpTask(h, taskId)).toBe("done");
});

test("#7 the result is committed, the ack is lost, the daemon reconnects => closed, not interrupted", async () => {
  let dropAck = false;
  let dropped = 0;
  const hooked: string[] = [];
  const { h, d } = await setup({
    cp: { dropFrame: (f) => (f.t === "ack" && dropAck ? (dropped++, (dropAck = false), true) : false) },
    daemon: { hooks: { onInterrupt: (r) => void hooked.push(r.id) } },
  });
  const { taskId, row } = await claimed(h, d);
  d.setRunning(row.id);
  logLine(row.dir, "e", {});
  d.tail.drain(row.id);
  await waitFor(() => must(d.store.get(row.id), "the session").ackedSeq === 1, "the first event acked");
  dropAck = true; // the ack of the result batch is lost; the real server then closes the socket, as it cannot answer
  d.outbox.enqueueResult(row.id, { status: "completed" });
  await waitFor(() => must(d.store.get(row.id), "the session").state === "closed", "closed after the reconnect");
  expect(dropped).toBe(1);
  expect(cpTask(h, taskId)).toBe("done");
  expect(hooked).toEqual([]);
  expect(d.store.get(row.id)).toMatchObject({ ackedSeq: 2, terminalSeq: 2 });
  expect(d.outbox.count(row.id)).toBe(0);
});

test("#7 an admin cancel interrupts the running session: outbox dropped and the supervisor hook called with the session", async () => {
  const hooked: [string, string][] = [];
  const { h, d } = await setup({ daemon: { hooks: { onInterrupt: (r, why) => void hooked.push([r.id, why]) } } });
  const { taskId, row } = await claimed(h, d);
  d.setRunning(row.id);
  logLine(row.dir, "e", {});
  d.tail.drain(row.id);
  await waitFor(() => must(d.store.get(row.id), "the session").ackedSeq === 1, "an event acked");
  const r = await h.admin.request({ t: "task.cancel", task_id: taskId });
  expect(r.ok).toBe(true);
  await waitFor(() => must(d.store.get(row.id), "the session").state === "interrupted", "interrupted");
  expect(hooked).toEqual([[row.id, "cancelled"]]);
  expect(d.outbox.count(row.id)).toBe(0);
  expect(must(cpSession(h, row.id), "the control-plane session").status).toBe("aborted");
});

test("#7 a swept lease: the next write is rejected and the session is interrupted (the stale-writer cut-off)", async () => {
  let t = Date.now();
  const hooked: string[] = [];
  const { h, d } = await setup({
    cp: { now: () => t, leaseTtlMs: 1000 },
    daemon: { hooks: { onInterrupt: (r) => void hooked.push(r.id) }, timing: { renewEveryMs: 100_000 } },
  });
  const { taskId, row } = await claimed(h, d);
  d.setRunning(row.id);
  await waitFor(() => must(d.store.get(row.id), "the session").opened, "opened");
  t += 10_000; // the lease expires on the server's clock; the sweeper releases it and the session
  h.server.tick();
  expect(cpTask(h, taskId)).toBe("queued");
  expect(must(cpSession(h, row.id), "the control-plane session").status).toBe("interrupted");
  // the daemon only finds out through a rejected write
  logLine(row.dir, "late", {});
  d.tail.drain(row.id);
  await waitFor(() => must(d.store.get(row.id), "the session").state === "interrupted", "interrupted by the nack");
  expect(hooked).toEqual([row.id]);
  expect(h.sqlite.query("select count(*) n from events").get()).toEqual({ n: 0 }); // nothing from the stale writer was stored
});

test("#11 against the real control plane: a re-queued task whose workspace is retained here is declined, and shows the reason", async () => {
  const { h, d, workerId } = await setup();
  const taskId = await h.createTask();
  d.seed({ taskId, state: "interrupted" });
  d.transport.start();
  await waitFor(() => h.server.declinesFor(taskId).has(workerId), "the decline");
  expect(h.server.declinesFor(taskId).get(workerId)).toMatch(/workspace retained/u);
  expect(cpTask(h, taskId)).toBe("queued");
  expect(d.store.forTask(taskId)).toHaveLength(1);
  // a different task is still taken
  const other = await h.createTask();
  await waitFor(() => d.store.forTask(other)[0], "the other task claimed");
});

test("a network drop in the middle of traffic loses and duplicates nothing", async () => {
  const { h, d } = await setup();
  const { row } = await claimed(h, d);
  d.setRunning(row.id);
  for (let i = 1; i <= 50; i++) logLine(row.dir, "e", { i });
  d.tail.drain(row.id);
  await waitFor(() => must(d.store.get(row.id), "the session").ackedSeq === 50, "50 acked");
  for (let i = 51; i <= 100; i++) logLine(row.dir, "e", { i });
  d.tail.drain(row.id);
  d.transport.reconnect();
  for (let i = 101; i <= 150; i++) logLine(row.dir, "e", { i });
  d.tail.drain(row.id);
  await waitFor(() => must(d.store.get(row.id), "the session").ackedSeq === 150, "150 acked");
  expect((await transcript(h, row.id)).map((e) => e.seq)).toEqual(Array.from({ length: 150 }, (_, i) => i + 1));
});

/** A worker registered for both runners; its first claim reply is lost, so the lease is only known from the next hello_ok. */
async function lostPiClaim(daemonRunners: ("claude" | "pi")[]) {
  let t = Date.now();
  let dropClaimReply = true;
  const h = await startHarness({
    leaseTtlMs: 1000,
    now: () => t,
    dropFrame: (f) => (f.t === "res" && "lease_id" in f && dropClaimReply ? ((dropClaimReply = false), true) : false),
  });
  cleanup.push(() => h.stop());
  const r = await h.admin.request({ t: "worker.add", tags: [], runners: ["claude", "pi"], capacity: { slots: 1 } });
  expect(r.ok).toBe(true);
  const mk = (runners: ("claude" | "pi")[]) => {
    const d = makeDaemon({ cpUrl: h.url, config: { token: r.token as string, runners }, timing: { renewEveryMs: 50 } });
    cleanup.push(() => d.stop());
    return d;
  };
  // the first incarnation runs pi and claims the task, but never sees the reply
  const first = mk(["pi"]);
  first.transport.start();
  const taskId = await h.createTask({ runner: "pi" });
  await waitFor(() => !dropClaimReply, "the claim reply to be dropped");
  await first.transport.stop();
  const lease = () =>
    h.sqlite.query("select id, expires_at from leases where task_id = ?").get(taskId) as { id: string; expires_at: number };
  const before = lease();
  const second = mk(daemonRunners);
  second.transport.start();
  return { h, taskId, second, before, lease, advance: (ms: number) => void (t += ms) };
}

test("a lease for a runner this worker does not run is not adopted or renewed, and goes back to the queue when it expires", async () => {
  const { h, taskId, second, before, lease, advance } = await lostPiClaim(["claude"]);
  await waitFor(() => second.logs.some((m) => m.includes("left to expire")), "the lease to be seen and refused");
  advance(500); // a renewal now would push the expiry past the original
  await new Promise((r) => setTimeout(r, 300)); // several renewal intervals
  expect(second.store.all()).toHaveLength(0);
  expect(second.store.forTask(taskId)).toHaveLength(0);
  expect(lease()).toEqual(before); // never renewed
  advance(10_000);
  h.server.tick();
  expect(cpTask(h, taskId)).toBe("queued");
  expect(h.sqlite.query("select count(*) n from leases where task_id = ? and released_at is null").get(taskId)).toEqual({ n: 0 });
});

test("positive control: a worker that does run pi adopts the same lease", async () => {
  const { taskId, second, before } = await lostPiClaim(["claude", "pi"]);
  const row = await waitFor(() => second.store.forTask(taskId)[0], "the adopted session");
  expect(row.leaseId).toBe(before.id);
  expect(row.runner).toBe("pi");
});
