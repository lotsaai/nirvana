import { must } from "../src/must.ts";
import { afterEach, describe, setDefaultTimeout, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MAX_EVENT_BYTES, newId, type Json } from "@nirvana/protocol";
import type { Workspace } from "@nirvana/workspace";
import {
  RESULT_FILE,
  createWorkspaceManager,
  leaderStatus,
  quiesceGroup,
  quiesceSession,
  readChildIdentity,
  readProcStat,
  type FaultPoint,
} from "../src/index.ts";
import { boot, fakeWorkspaces, prompt, reapAndRemove, type Booted, type BootOptions } from "./daemon-utils.ts";
import type { FakeConfig } from "./fake-adapter.ts";
import { FakeCp } from "./fake-cp.ts";
import { waitForExec } from "./escapees.ts";
import { alive, canary, gone, killIfRunning, waitFor } from "./utils.ts";

// These tests start many processes; the default 5 s bound is arbitrary under load (they wait on observed state).
setDefaultTimeout(60_000);

// The supervisor, session child and settle path against a scripted control plane (offline, loopback only).

const cleanup: (() => void | Promise<void>)[] = [];
afterEach(async () => {
  for (const f of cleanup.splice(0).reverse()) await f();
});

/** A FakeCp whose claims carry the fake adapter's behaviour as the task prompt, and a data directory. */
function setup() {
  const cp = new FakeCp();
  const dir = mkdtempSync(join(tmpdir(), "nirvana-sup-"));
  const configs = new Map<string, FakeConfig>();
  cp.claimReply = (taskId) => ({
    ok: true,
    lease_id: newId(),
    expires_at: Date.now() + 30_000,
    replay: false,
    task: cp.taskSpec(taskId, { prompt: prompt(configs.get(taskId) ?? {}) }),
  });
  const booted: Booted[] = [];
  cleanup.push(async () => {
    for (const d of booted) await d.crash().catch(() => {});
    await cp.stop();
    await reapAndRemove(dir);
  });
  return {
    cp,
    dir,
    workspaces: fakeWorkspaces(dir),
    boot(o: Partial<BootOptions> = {}) {
      const d = boot({ cpUrl: cp.url, dir, ...o });
      booted.push(d);
      return d;
    },
    /** Offer a task to the connected daemon; resolves with its id once the daemon has claimed it. */
    async offer(d: Booted, cfg: FakeConfig = {}) {
      const taskId = newId();
      configs.set(taskId, cfg);
      await waitFor(() => cp.sockets.size > 0 && cp.of("hello").length > 0, "the daemon to connect");
      cp.offer(taskId);
      const row = await waitFor(() => d.store.forTask(taskId)[0], "the claim");
      return { taskId, id: row.id };
    },
    types: (id: string) => (cp.events.get(id) ?? []).map((e) => e.type),
  };
}

describe("a session from claim to closed", () => {
  test("claimed -> preparing -> spawning -> running -> settled -> closed; events, then the result, exactly once", async () => {
    const s = setup();
    const d = s.boot({ workspaces: s.workspaces });
    await d.start();
    const { taskId, id } = await s.offer(d, { events: 5, startsLog: join(s.dir, "starts.log") });
    await waitFor(() => must(d.store.get(id), "d.store.get(id)").state === "closed", "the session to close");
    const ev = must(s.cp.events.get(id), "s.cp.events.get(id)");
    expect(new Set(ev.map((e) => e.id)).size).toBe(ev.length);
    expect(s.types(id)).toEqual([
      "assistant_text",
      "assistant_text",
      "assistant_text",
      "assistant_text",
      "assistant_text",
      "settled",
      "result",
    ]);
    expect(must(ev.at(-1), "value").payload).toMatchObject({ status: "completed", summary: "done" });
    expect(readFileSync(join(s.dir, "starts.log"), "utf8").trim().split("\n")).toHaveLength(1);
    expect(s.workspaces.calls).toEqual([`create:${taskId}`, `checkpoint:${taskId}`]);
    const row = must(d.store.get(id), "d.store.get(id)");
    expect(row.workspace).toMatchObject({ path: join(s.dir, "ws", taskId), baseRef: "main" }); // what session_open reports
    expect(row).toMatchObject({ pgid: null, resultQueued: true });
    expect(existsSync(join(row.dir, RESULT_FILE))).toBe(true); // the session directory is kept
  });

  test("the child's identity is published whole, and its environment holds the credentials but never the worker token", async () => {
    const s = setup();
    const credential = canary("cred");
    const saved = process.env.NIRVANA_WORKER_TOKEN;
    process.env.NIRVANA_WORKER_TOKEN = "present-in-the-daemon-environment"; // the child must not inherit it
    cleanup.push(() => {
      if (saved === undefined) delete process.env.NIRVANA_WORKER_TOKEN;
      else process.env.NIRVANA_WORKER_TOKEN = saved;
    });
    const d = s.boot({
      workspaces: s.workspaces,
      config: { credentialEnv: ["WORKER_CREDENTIAL"] },
      env: { WORKER_CREDENTIAL: credential },
    });
    await d.start();
    const { id } = await s.offer(d, { events: 1, echoEnv: ["WORKER_CREDENTIAL", "NIRVANA_WORKER_TOKEN"] });
    await waitFor(() => must(d.store.get(id), "d.store.get(id)").state === "closed", "closed");
    const row = must(d.store.get(id), "d.store.get(id)");
    const ident = must(readChildIdentity(row.dir), "readChildIdentity(row.dir)");
    expect(ident.pid).toBe(ident.pgid); // its own group
    expect(row).toMatchObject({ pid: ident.pid, pidStart: ident.pid_start });
    // the echoed credential was redacted at the enqueue boundary; the token variable is not in the child at all
    expect(JSON.stringify([...s.cp.events.values()])).not.toContain(credential);
    expect(readFileSync(join(row.dir, "events.jsonl"), "utf8")).toContain(credential); // the child did have it
    expect(readFileSync(join(row.dir, "events.jsonl"), "utf8")).not.toContain("present-in-the-daemon-environment");
  });

  test("an adapter run that settles waiting becomes a failed result, and the workspace is kept", async () => {
    const s = setup();
    const d = s.boot({ workspaces: s.workspaces });
    await d.start();
    const { id } = await s.offer(d, { events: 1, mode: "ask" });
    await waitFor(() => must(d.store.get(id), "d.store.get(id)").state === "closed", "closed");
    expect(must(must(s.cp.events.get(id), "s.cp.events.get(id)").at(-1), "value").payload).toMatchObject({
      status: "failed",
      summary: "agent asked a question; answers are M4",
    });
    expect(s.types(id)).toContain("question");
    expect(s.workspaces.calls.filter((c) => c.startsWith("checkpoint"))).toEqual([]); // only a completed result is checkpointed
  });

  test("an adapter that throws: a failed result with its message", async () => {
    const s = setup();
    const d = s.boot({ workspaces: s.workspaces });
    await d.start();
    const { id } = await s.offer(d, { events: 1, mode: "throw" });
    await waitFor(() => must(d.store.get(id), "d.store.get(id)").state === "closed", "closed");
    expect(must(must(s.cp.events.get(id), "s.cp.events.get(id)").at(-1), "value").payload).toMatchObject({
      status: "failed",
      summary: expect.stringContaining("fake adapter failure"),
    });
  });
});

/** Freeze the session driver at `point` (as if the daemon died there): the promise returned never settles. */
function freezeAt(point: FaultPoint) {
  let hit!: () => void;
  const reached = new Promise<void>((r) => (hit = r));
  let once = false;
  return {
    reached,
    faults: {
      at: (p: FaultPoint) => {
        if (p !== point || once) return;
        once = true;
        hit();
        return new Promise<void>(() => {});
      },
    },
  };
}

describe("kill at each state: the next daemon finishes the session, and the child ran once", () => {
  const points: FaultPoint[] = [
    "claimed",
    "preparing",
    "prepared",
    "spawning",
    "spawned",
    "running",
    "settle:drained",
    "settle:quiesced",
    "settle:checkpointed",
  ];
  for (const point of points) {
    test(`killed at ${point}`, async () => {
      const s = setup();
      const f = freezeAt(point);
      const d1 = s.boot({ workspaces: s.workspaces, faults: f.faults });
      await d1.start();
      const { taskId, id } = await s.offer(d1, { events: 20, intervalMs: 2, startsLog: join(s.dir, "starts.log") });
      await f.reached;
      await d1.crash(); // the daemon is gone; a child that was already started keeps running
      const d2 = s.boot({ workspaces: s.workspaces });
      await d2.start();
      await waitFor(() => must(d2.store.get(id), "d2.store.get(id)").state === "closed", `the session to close after a kill at ${point}`);
      const ev = must(s.cp.events.get(id), "s.cp.events.get(id)");
      expect(new Set(ev.map((e) => e.id)).size).toBe(ev.length);
      expect(s.types(id).filter((t) => t === "assistant_text")).toHaveLength(20);
      expect(s.types(id).filter((t) => t === "result")).toEqual(["result"]);
      expect(must(ev.at(-1), "value").payload).toMatchObject({ status: "completed" });
      expect(readFileSync(join(s.dir, "starts.log"), "utf8").trim().split("\n")).toHaveLength(1); // started once
      expect(d2.store.forTask(taskId)).toHaveLength(1);
      if (point === "prepared") expect(s.workspaces.calls).toContain(`create+recover:${taskId}`); // the handle was never saved
    });
  }

  test("killed at settled (result queued, never acked): the next daemon delivers it and the session closes, not interrupted", async () => {
    const s = setup();
    s.cp.dropBatches = 1_000_000; // no ack ever reaches the daemon
    const d1 = s.boot({ workspaces: s.workspaces });
    await d1.start();
    const { id } = await s.offer(d1, { events: 3 });
    await waitFor(() => must(d1.store.get(id), "d1.store.get(id)").state === "settled", "settled");
    expect(d1.outbox.count(id)).toBe(5); // three events, `settled` and the result: none acked
    await d1.crash();
    s.cp.dropBatches = 0;
    const d2 = s.boot({ workspaces: s.workspaces });
    await d2.start();
    await waitFor(() => must(d2.store.get(id), "d2.store.get(id)").state === "closed", "closed");
    expect(s.types(id).filter((t) => t === "result")).toEqual(["result"]);
    expect(s.types(id)).toHaveLength(5); // 3 events, settled, result
  });
});

describe("#2 the spawn journal", () => {
  test("SIGKILL between the journal (spawning) and the spawn does not report a failure: the next daemon spawns, once", async () => {
    const s = setup();
    const f = freezeAt("spawning");
    const d1 = s.boot({ workspaces: s.workspaces, faults: f.faults });
    await d1.start();
    const { id } = await s.offer(d1, { events: 2, startsLog: join(s.dir, "starts.log") });
    await f.reached;
    await d1.crash();
    const d2 = s.boot({ workspaces: s.workspaces });
    expect(d2.store.get(id)).toMatchObject({ state: "spawning", pid: null });
    expect(existsSync(join(must(d2.store.get(id), "d2.store.get(id)").dir, "child.pid"))).toBe(false);
    expect(s.types(id)).not.toContain("result"); // nothing reported
    await d2.start();
    await waitFor(() => must(d2.store.get(id), "d2.store.get(id)").state === "closed", "closed");
    expect(must(must(s.cp.events.get(id), "s.cp.events.get(id)").at(-1), "value").payload).toMatchObject({ status: "completed" });
    expect(readFileSync(join(s.dir, "starts.log"), "utf8").trim().split("\n")).toHaveLength(1);
  });

  test("two children racing for one session: one wins the link(), the other exits without writing anything", async () => {
    const s = setup();
    const d = s.boot({ workspaces: s.workspaces });
    // a session directory with a spec, as the daemon writes it
    const dir = join(s.dir, "race");
    const { mkdirSync, writeFileSync } = await import("node:fs");
    mkdirSync(dir, { recursive: true });
    const starts = join(s.dir, "race-starts.log");
    const spec = {
      adapter: { module: join(import.meta.dir, "fake-adapter.ts"), export: "default" },
      spec: { taskId: "t", prompt: prompt({ events: 2, intervalMs: 50, startsLog: starts }) },
      workspace: { driver: "worktree", taskId: "t", path: dir, branch: "agent/t", repoPath: dir, baseSha: "a".repeat(40) },
    };
    writeFileSync(join(dir, "spec.json"), JSON.stringify(spec));
    const child = join(import.meta.dir, "../src/session-child.ts");
    const procs = Array.from({ length: 8 }, () =>
      Bun.spawn([process.execPath, child, dir], { stdin: "ignore", stdout: "ignore", stderr: "ignore", detached: true }),
    );
    const codes = await Promise.all(procs.map((p) => p.exited));
    expect(codes.every((c) => c === 0)).toBe(true);
    const winner = must(readChildIdentity(dir), "readChildIdentity(dir)"); // whole and parseable
    expect(procs.map((p) => p.pid)).toContain(winner.pid);
    expect(readFileSync(starts, "utf8").trim().split("\n")).toEqual([String(winner.pid)]); // the adapter ran once, in the winner
    const lines = readFileSync(join(dir, "events.jsonl"), "utf8").trim().split("\n");
    expect(lines).toHaveLength(3); // 2 events and settled: written once
    expect(readdirSync(dir).filter((n) => n.includes(".tmp."))).toEqual([]);
    void d;
  });
});

describe("#3 the group is quiescent before any result is queued", () => {
  test("leader exits with a live grandchild: no result until the group is quiescent; then it is killed and the pgid cleared", async () => {
    const s = setup();
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    let gated = false;
    const d = s.boot({
      workspaces: s.workspaces,
      quiesce: async (target, o) => {
        gated = true;
        await gate; // the settle path is waiting for the group
        return quiesceSession(target, o);
      },
    });
    await d.start();
    const gcFile = join(s.dir, "grandchild.pid");
    const { id } = await s.offer(d, { events: 2, grandchild: gcFile });
    await waitFor(() => gated, "the settle path to reach the group");
    const row = must(d.store.get(id), "d.store.get(id)");
    expect(leaderStatus({ pid: must(row.pid, "row.pid"), pidStart: must(row.pidStart, "row.pidStart") })).toBe("gone"); // the leader exited ...
    const gc = Number(readFileSync(gcFile, "utf8"));
    expect(alive(gc)).toBe(true); // ... and the grandchild still runs in its group
    expect(must(readProcStat(gc), "readProcStat(gc)").pgrp).toBe(must(row.pgid, "row.pgid"));
    await Bun.sleep(50); // (not for correctness: gives a premature result time to show up)
    expect(must(d.store.get(id), "d.store.get(id)").resultQueued).toBe(false);
    expect(s.types(id)).not.toContain("result");
    expect(s.workspaces.calls.filter((c) => c.startsWith("checkpoint"))).toEqual([]);
    release();
    await waitFor(() => must(d.store.get(id), "d.store.get(id)").state === "closed", "closed");
    await gone(gc);
    expect(must(must(s.cp.events.get(id), "s.cp.events.get(id)").at(-1), "value").payload).toMatchObject({ status: "completed" });
    expect(must(d.store.get(id), "d.store.get(id)").pgid).toBeNull(); // cleared once quiescent
  });

  test("a group that cannot be killed settles failed and the workspace is left alone (no checkpoint); the pgid stays recorded", async () => {
    const s = setup();
    const d = s.boot({ workspaces: s.workspaces, quiesce: async () => ({ quiescent: false, remaining: [4242] }) });
    await d.start();
    const { id } = await s.offer(d, { events: 1 });
    await waitFor(() => must(d.store.get(id), "d.store.get(id)").state === "closed", "closed");
    expect(must(must(s.cp.events.get(id), "s.cp.events.get(id)").at(-1), "value").payload).toMatchObject({
      status: "failed",
      summary: expect.stringContaining("could not be stopped"),
    });
    expect(s.workspaces.calls.filter((c) => c.startsWith("checkpoint"))).toEqual([]);
    expect(must(d.store.get(id), "d.store.get(id)").pgid).not.toBeNull(); // cleanup keeps refusing while the group is unaccounted for
  });

  test("a group the quiesce routine refuses (init's, ours) is never signalled and counts as not quiescent", async () => {
    const s = setup();
    const d = s.boot({ workspaces: s.workspaces });
    const ourGroup = must(readProcStat(process.pid), "readProcStat(process.pid)").pgrp; // not process.pid: the test runner need not lead its group
    for (const bad of [0, 1, -5, ourGroup]) {
      // the identity file itself is refused for these values; the routine refuses them too
      await expect(quiesceGroup(bad)).rejects.toThrow(/refusing/u);
    }
    const dir = join(s.dir, "refuse");
    const { mkdirSync, writeFileSync } = await import("node:fs");
    mkdirSync(dir, { recursive: true });
    for (const bad of [
      { pid: 1, pgid: 1, pid_start: 5 },
      { pid: 0, pgid: 0, pid_start: 5 },
      { pid: 77, pgid: 78, pid_start: 5 },
    ]) {
      writeFileSync(join(dir, "child.pid"), JSON.stringify(bad));
      expect(readChildIdentity(dir)).toBeNull();
    }
    void d;
  });
});

describe("#5 the settle path", () => {
  test("child dead with unread log lines: every line is drained before the synthesized failure", async () => {
    const s = setup();
    const f = freezeAt("running");
    const d1 = s.boot({ workspaces: s.workspaces, faults: f.faults });
    await d1.start();
    const { id } = await s.offer(d1, { events: 1_000_000, intervalMs: 1 }); // would run for ever
    await f.reached;
    const row = must(d1.store.get(id), "d1.store.get(id)");
    await d1.crash();
    await waitFor(
      () => existsSync(join(row.dir, "events.jsonl")) && readFileSync(join(row.dir, "events.jsonl"), "utf8").split("\n").length > 30,
      "log lines",
    );
    process.kill(-must(row.pgid, "row.pgid"), "SIGKILL"); // the child dies without a result, with lines nobody has read
    await gone(must(row.pid, "row.pid"));
    const lines = readFileSync(join(row.dir, "events.jsonl"), "utf8").split("\n").filter(Boolean).length;
    const d2 = s.boot({ workspaces: s.workspaces });
    await d2.start();
    await waitFor(() => must(d2.store.get(id), "d2.store.get(id)").state === "closed", "closed");
    const ev = must(s.cp.events.get(id), "s.cp.events.get(id)");
    expect(ev).toHaveLength(lines + 1); // every complete line, then the failure
    expect(ev.slice(0, -1).every((e) => e.type === "assistant_text")).toBe(true);
    expect(must(ev.at(-1), "value").payload).toMatchObject({ status: "failed", summary: "session child exited without a result" });
  });

  test("terminal item, result_queued and state are one transaction: a fault inside it leaves none of them, and the retry queues all", async () => {
    const s = setup();
    let faulted = 0;
    const d = s.boot({
      workspaces: s.workspaces,
      faults: {
        inSettleTx: () =>
          void (
            faulted++ === 0 &&
            (() => {
              throw new Error("injected");
            })()
          ),
      },
    });
    await d.start();
    const { id } = await s.offer(d, { events: 2 });
    await waitFor(() => faulted >= 1, "the injected fault");
    // between the failed attempt and the retry: nothing of the settle was written
    const row = must(d.store.get(id), "d.store.get(id)");
    if (!row.resultQueued) {
      expect(row.state).toBe("running");
      expect(d.sqlite.query("select count(*) n from outbox where type = 'result'").get()).toEqual({ n: 0 });
    }
    await waitFor(() => must(d.store.get(id), "d.store.get(id)").state === "closed", "the retry to settle");
    expect(s.types(id).filter((t) => t === "result")).toEqual(["result"]);
    expect(must(d.store.get(id), "d.store.get(id)").resultQueued).toBe(true);
  });

  test("a failed checkpoint turns a completed result into failed with its message", async () => {
    const s = setup();
    s.workspaces.checkpointError = "no space left";
    const d = s.boot({ workspaces: s.workspaces });
    await d.start();
    const { id } = await s.offer(d, { events: 1 });
    await waitFor(() => must(d.store.get(id), "d.store.get(id)").state === "closed", "closed");
    expect(must(must(s.cp.events.get(id), "s.cp.events.get(id)").at(-1), "value").payload).toMatchObject({
      status: "failed",
      summary: expect.stringContaining("no space left"),
    });
  });
});

describe("finding 6: the settle path drains a large backlog in bounded passes", () => {
  test("a backlog several times the pass budget drains completely, the result comes last, and the event loop runs during the drain", async () => {
    const s = setup();
    const f = freezeAt("running");
    const d1 = s.boot({ workspaces: s.workspaces, faults: f.faults });
    await d1.start();
    const { id } = await s.offer(d1, { events: 20_000 }); // no pause: the child writes everything and exits
    await f.reached;
    const row = must(d1.store.get(id), "d1.store.get(id)");
    await d1.crash();
    await waitFor(() => existsSync(join(row.dir, RESULT_FILE)), "the child to finish");
    await gone(must(row.pid, "row.pid"));
    const lines = readFileSync(join(row.dir, "events.jsonl"), "utf8").split("\n").filter(Boolean).length;
    const budget = 64 * 1024;
    expect(readFileSync(join(row.dir, "events.jsonl")).length).toBeGreaterThan(8 * budget); // several passes' worth

    let ticks = 0;
    const timer = setInterval(() => ticks++, 0);
    cleanup.push(() => clearInterval(timer));
    let atStart = -1;
    let atDrained = -1;
    const d2 = s.boot({
      workspaces: s.workspaces,
      tail: { pollBytes: budget },
      faults: {
        at: (p) => {
          if (p === "settle:start") atStart = ticks;
          if (p === "settle:drained") atDrained = ticks;
        },
      },
    });
    await d2.start();
    // draining 20,000 events is CPU work, so the default 10 s bound is arbitrary on a starved machine (like the test timeout above)
    await waitFor(() => must(d2.store.get(id), "d2.store.get(id)").state === "closed", "closed", 45_000);
    clearInterval(timer);
    expect(atDrained - atStart).toBeGreaterThan(0); // a timer fired while the backlog was being read
    const ev = must(s.cp.events.get(id), "s.cp.events.get(id)");
    expect(ev).toHaveLength(lines + 1); // every complete line, then the result
    expect(new Set(ev.map((e) => e.id)).size).toBe(ev.length);
    expect(ev.at(-1)).toMatchObject({ type: "result", payload: { status: "completed" } });
    expect(ev.slice(0, -1).every((e) => e.type !== "result")).toBe(true);
  });
});

describe("recovery table", () => {
  test("claimed: the stored spec carries it through preparing", async () => {
    // (also the `claimed` kill above) a row journaled by an earlier daemon, never started
    const s = setup();
    const d0 = s.boot({ workspaces: s.workspaces });
    const taskId = newId();
    const { row } = d0.store.journalClaim({
      leaseId: newId(),
      taskId,
      task: s.cp.taskSpec(taskId, { prompt: prompt({ events: 1 }) }),
      runner: "claude",
      dirFor: (sid) => join(s.dir, "worker-w1", "sessions", sid),
    });
    s.cp.leases.push({
      lease_id: row.leaseId,
      task_id: taskId,
      session_id: null,
      expires_at: Date.now() + 30_000,
      task: s.cp.taskSpec(taskId, { prompt: prompt({ events: 1 }) }),
    });
    await d0.crash();
    const d = s.boot({ workspaces: s.workspaces });
    await d.start();
    await waitFor(() => must(d.store.get(row.id), "d.store.get(row.id)").state === "closed", "closed");
    expect(s.workspaces.calls[0]).toBe(`create:${taskId}`); // no recovery needed from `claimed`
  });

  test("preparing: recovers the workspace first; after 3 failed attempts the session settles failed with no workspace", async () => {
    const s = setup();
    const d0 = s.boot({ workspaces: s.workspaces });
    const taskId = newId();
    const { row } = d0.store.journalClaim({
      leaseId: newId(),
      taskId,
      task: s.cp.taskSpec(taskId),
      runner: "claude",
      dirFor: (sid) => join(s.dir, "worker-w1", "sessions", sid),
    });
    d0.store.update(row.id, { state: "preparing" });
    s.cp.leases.push({
      lease_id: row.leaseId,
      task_id: taskId,
      session_id: null,
      expires_at: Date.now() + 30_000,
      task: s.cp.taskSpec(taskId),
    });
    await d0.crash();
    s.workspaces.failCreate = 99;
    const d = s.boot({ workspaces: s.workspaces });
    await d.start();
    await waitFor(() => must(d.store.get(row.id), "d.store.get(row.id)").state === "closed", "closed");
    expect(s.workspaces.calls).toEqual([`create+recover:${taskId}`, `create+recover:${taskId}`, `create+recover:${taskId}`]);
    expect(must(d.store.get(row.id), "d.store.get(row.id)").workspace).toBeNull();
    expect(must(must(s.cp.events.get(row.id), "s.cp.events.get(row.id)").at(-1), "value").payload).toMatchObject({
      status: "failed",
      summary: expect.stringContaining("workspace preparation failed"),
    });
    expect(
      must(
        s.cp.frames.find((f) => f.t === "session_open"),
        "value",
      ).workspace,
    ).toBeNull();
  });

  test("spawning: child.pid present => recorded, no second spawn; absent => spawned", async () => {
    const s = setup();
    const f = freezeAt("spawned"); // the child was spawned, the daemon died before it recorded anything
    const d1 = s.boot({ workspaces: s.workspaces, faults: f.faults });
    await d1.start();
    const { id } = await s.offer(d1, { events: 10, intervalMs: 5, startsLog: join(s.dir, "starts.log") });
    await f.reached;
    await d1.crash();
    const d2 = s.boot({ workspaces: s.workspaces });
    await waitFor(() => readChildIdentity(must(d2.store.get(id), "d2.store.get(id)").dir), "the child to publish its identity");
    expect(d2.store.get(id)).toMatchObject({ state: "spawning", pid: null }); // the daemon never recorded it
    await d2.start();
    await waitFor(() => must(d2.store.get(id), "d2.store.get(id)").state === "closed", "closed");
    expect(must(d2.store.get(id), "d2.store.get(id)").pid).toBe(
      must(readChildIdentity(must(d2.store.get(id), "d2.store.get(id)").dir), "value").pid,
    );
    expect(readFileSync(join(s.dir, "starts.log"), "utf8").trim().split("\n")).toHaveLength(1);
  });

  test("running, child alive: reattach and tail from log_offset (every event once, in order)", async () => {
    const s = setup();
    const d1 = s.boot({ workspaces: s.workspaces });
    await d1.start();
    const { id } = await s.offer(d1, { events: 100, intervalMs: 5, startsLog: join(s.dir, "starts.log") });
    await waitFor(() => (s.cp.events.get(id)?.length ?? 0) >= 10, "some events");
    const pid = must(must(d1.store.get(id), "d1.store.get(id)").pid, "value");
    await d1.crash();
    expect(alive(pid)).toBe(true);
    const d2 = s.boot({ workspaces: s.workspaces });
    expect(must(d2.store.get(id), "d2.store.get(id)").logOffset).toBeGreaterThan(0);
    await d2.start();
    await waitFor(() => must(d2.store.get(id), "d2.store.get(id)").state === "closed", "closed");
    const ids = must(s.cp.events.get(id), "s.cp.events.get(id)").map((e) => e.id);
    expect(new Set(ids).size).toBe(ids.length);
    expect(s.types(id).filter((t) => t === "assistant_text")).toHaveLength(100);
    expect(must(d2.store.get(id), "d2.store.get(id)").pid).toBe(pid); // the same child wrote everything
  });

  test("running, leader gone, result.json present: the settle path takes it as written", async () => {
    const s = setup();
    const f = freezeAt("running");
    const d1 = s.boot({ workspaces: s.workspaces, faults: f.faults });
    await d1.start();
    const { id } = await s.offer(d1, { events: 3 });
    await f.reached;
    const row = must(d1.store.get(id), "d1.store.get(id)");
    await d1.crash();
    await waitFor(() => existsSync(join(row.dir, RESULT_FILE)), "the child to finish");
    await gone(must(row.pid, "row.pid"));
    const d2 = s.boot({ workspaces: s.workspaces });
    await d2.start();
    await waitFor(() => must(d2.store.get(id), "d2.store.get(id)").state === "closed", "closed");
    expect(must(must(s.cp.events.get(id), "s.cp.events.get(id)").at(-1), "value").payload).toMatchObject({
      status: "completed",
      summary: "done",
    });
  });

  test("a result over the event size limit settles the session as failed", async () => {
    const s = setup();
    const f = freezeAt("running");
    const d1 = s.boot({ workspaces: s.workspaces, faults: f.faults });
    await d1.start();
    const { id } = await s.offer(d1, { events: 3 });
    await f.reached;
    const row = must(d1.store.get(id), "d1.store.get(id)");
    await d1.crash();
    await waitFor(() => existsSync(join(row.dir, RESULT_FILE)), "the child to finish");
    await gone(must(row.pid, "row.pid"));
    writeFileSync(join(row.dir, RESULT_FILE), JSON.stringify({ status: "completed", summary: "x".repeat(MAX_EVENT_BYTES) }));
    const d2 = s.boot({ workspaces: s.workspaces });
    await d2.start();
    await waitFor(() => must(d2.store.get(id), "d2.store.get(id)").state === "closed", "closed");
    const last = must(must(s.cp.events.get(id), "s.cp.events.get(id)").at(-1), "value").payload;
    expect(last).toMatchObject({ status: "failed" });
    expect(JSON.stringify(last)).toContain("exceeds the limit");
  });

  test("interrupted with a recorded group: the next daemon kills it and forgets the pgid; the outbox stays empty", async () => {
    const s = setup();
    const d1 = s.boot({ workspaces: s.workspaces });
    await d1.start();
    const { id } = await s.offer(d1, { events: 1_000_000, intervalMs: 1 });
    await waitFor(() => (s.cp.events.get(id)?.length ?? 0) >= 3, "events");
    const row = must(d1.store.get(id), "d1.store.get(id)");
    await d1.crash();
    // the daemon had marked it interrupted (transport) and died before it killed the group
    const d2 = s.boot({ workspaces: s.workspaces });
    d2.outbox.interrupt(id);
    expect(alive(must(row.pid, "row.pid"))).toBe(true);
    await d2.supervisor.recover();
    await gone(must(row.pid, "row.pid"));
    await waitFor(() => must(d2.store.get(id), "d2.store.get(id)").pgid === null, "the pgid to be cleared");
    expect(must(d2.store.get(id), "d2.store.get(id)").state).toBe("interrupted");
    expect(d2.outbox.count(id)).toBe(0);
  });

  test("not opened: session_open is sent after each reconnect until the control plane accepts it", async () => {
    const s = setup();
    s.cp.holdOpen = true;
    const d1 = s.boot({ workspaces: s.workspaces });
    await d1.start();
    const { id } = await s.offer(d1, { events: 2 });
    await waitFor(() => s.cp.of("session_open").length >= 1, "the first session_open");
    expect(must(d1.store.get(id), "d1.store.get(id)").opened).toBe(false);
    await d1.crash();
    s.cp.holdOpen = false; // the held open is never answered (its connection is gone)
    const d2 = s.boot({ workspaces: s.workspaces });
    await d2.start();
    await waitFor(() => must(d2.store.get(id), "d2.store.get(id)").state === "closed", "closed");
    expect(s.cp.of("session_open").length).toBeGreaterThanOrEqual(2);
  });
});

describe("pid reuse: identity is checked before any signal", () => {
  /** A live process in its own group that is NOT the session's child, recorded as if it were (with a wrong start time). */
  const impostor = () => {
    const p = Bun.spawn(["sleep", "300"], { stdin: "ignore", stdout: "ignore", stderr: "ignore", detached: true });
    cleanup.push(() => killIfRunning(p.pid)); // the daemon under test may have killed it already
    waitForExec(p.pid, "sleep");
    return { pid: p.pid, start: must(readProcStat(p.pid), "readProcStat(p.pid)").start };
  };
  const seedRow = (d: Booted, s: ReturnType<typeof setup>, state: "running" | "interrupted", pid: number, pidStart: number) => {
    const taskId = newId();
    const { row } = d.store.journalClaim({
      leaseId: newId(),
      taskId,
      task: s.cp.taskSpec(taskId),
      runner: "claude",
      dirFor: (sid) => join(s.dir, "worker-w1", "sessions", sid),
    });
    d.store.update(row.id, { state: "running", pid, pgid: pid, pidStart, workspace: null });
    if (state === "interrupted") d.outbox.interrupt(row.id);
    return row.id;
  };

  test("a recorded pid whose pid_start differs is never signalled (running and interrupted rows), and its pgid is forgotten", async () => {
    const s = setup();
    const killed: number[] = [];
    const who = impostor();
    const d0 = s.boot({ workspaces: s.workspaces });
    const running = seedRow(d0, s, "running", who.pid, who.start + 1);
    const interrupted = seedRow(d0, s, "interrupted", who.pid, who.start + 1);
    await d0.crash();
    const d = s.boot({
      workspaces: s.workspaces,
      quiesce: async (t) => {
        if (t.pgid !== null) killed.push(t.pgid);
        return { quiescent: true, remaining: [] };
      },
    });
    await d.start();
    await waitFor(
      () =>
        must(d.store.get(running), "d.store.get(running)").resultQueued &&
        must(d.store.get(interrupted), "d.store.get(interrupted)").pgid === null,
      "both rows to be handled",
    );
    expect(killed).toEqual([]);
    expect(alive(who.pid)).toBe(true);
    expect(must(d.store.get(running), "d.store.get(running)").pgid).toBeNull();
  });

  test("control: the same rows with the right pid_start do kill the group", async () => {
    const s = setup();
    const who = impostor();
    const d0 = s.boot({ workspaces: s.workspaces });
    const interrupted = seedRow(d0, s, "interrupted", who.pid, who.start);
    await d0.crash();
    const d = s.boot({ workspaces: s.workspaces });
    await d.start();
    await gone(who.pid);
    await waitFor(() => must(d.store.get(interrupted), "d.store.get(interrupted)").pgid === null, "the pgid to be cleared");
  });
});

describe("processes that left the session's group are swept (Claude Code runs Bash commands under setsid)", () => {
  const pidsOf = (file: string) => readFileSync(file, "utf8").trim().split("\n").map(Number);
  const reapLater = (pids: number[]) =>
    cleanup.push(() => {
      for (const p of pids) {
        try {
          process.kill(p, "SIGKILL"); // sleepers this test started, by the pids they reported
        } catch {}
      }
    });

  test("the marker reaches the session child's environment and the spec's tool environment", async () => {
    const s = setup();
    const d = s.boot({ workspaces: s.workspaces });
    await d.start();
    const { id } = await s.offer(d, { events: 1, echoEnv: ["NIRVANA_SESSION_ID"] });
    await waitFor(() => must(d.store.get(id), "d.store.get(id)").state === "closed", "closed");
    const row = must(d.store.get(id), "d.store.get(id)");
    expect(readFileSync(join(row.dir, "events.jsonl"), "utf8")).toContain(`env: ${id}`); // the child's own environment
    expect(JSON.parse(readFileSync(join(row.dir, "spec.json"), "utf8")).spec.env).toEqual({ NIRVANA_SESSION_ID: id }); // what the adapter hands its tools
  });

  test("settle: a setsid'd tool process and a double-forked orphan are killed before the result is queued", async () => {
    const s = setup();
    const d = s.boot({ workspaces: s.workspaces });
    await d.start();
    const escape = join(s.dir, "escape.pids");
    const { id } = await s.offer(d, { events: 1, escape });
    await waitFor(() => existsSync(escape), "the escapees to start");
    const pids = pidsOf(escape);
    reapLater(pids);
    await waitFor(() => must(d.store.get(id), "d.store.get(id)").state === "closed", "closed");
    for (const p of pids) expect(alive(p)).toBe(false);
    expect(must(must(s.cp.events.get(id), "s.cp.events.get(id)").at(-1), "value").payload).toMatchObject({ status: "completed" });
  });

  for (const variant of ["group still recorded", "group already ended (pid set, pgid cleared)"] as const) {
    test(`recovery: an interrupted row whose child is dead but whose escapees live is swept (${variant})`, async () => {
      const s = setup();
      const d1 = s.boot({ workspaces: s.workspaces });
      await d1.start();
      const escape = join(s.dir, "escape.pids");
      const { id } = await s.offer(d1, { events: 1, escape, mode: "hang" });
      await waitFor(
        () => existsSync(escape) && must(d1.store.get(id), "d1.store.get(id)").state === "running",
        "the escapees and the child",
      );
      const pids = pidsOf(escape);
      reapLater(pids);
      const row = must(d1.store.get(id), "d1.store.get(id)");
      await d1.crash();
      process.kill(-must(row.pgid, "row.pgid"), "SIGKILL"); // the child's group dies; the escapees are in other sessions
      await gone(must(row.pid, "row.pid"));
      for (const p of pids) expect(alive(p)).toBe(true);
      const d2 = s.boot({ workspaces: s.workspaces });
      d2.outbox.interrupt(id);
      if (variant !== "group still recorded")
        d2.store.clearGroup(id, undefined, { pid: must(row.pid, "row.pid"), pidStart: must(row.pidStart, "row.pidStart") });
      await d2.supervisor.recover();
      for (const p of pids) await gone(p);
    });
  }
});

describe("finding 3: a child published during an interrupted spawn is reaped after a crash", () => {
  const sleeper = () => {
    const p = Bun.spawn(["sleep", "300"], { stdin: "ignore", stdout: "ignore", stderr: "ignore", detached: true });
    cleanup.push(() => killIfRunning(p.pid)); // our own sleeper
    waitForExec(p.pid, "sleep");
    return { pid: p.pid, start: must(readProcStat(p.pid), "readProcStat(p.pid)").start };
  };
  /** A final row as the transport leaves it when the lease is lost during `spawning`: interrupted, nothing recorded. */
  const finalRow = async (s: ReturnType<typeof setup>, publish: { pid: number; start: number }) => {
    const d0 = s.boot({ workspaces: s.workspaces });
    const taskId = newId();
    const { row } = d0.store.journalClaim({
      leaseId: newId(),
      taskId,
      task: s.cp.taskSpec(taskId),
      runner: "claude",
      dirFor: (sid) => join(s.dir, "worker-w1", "sessions", sid),
    });
    d0.store.update(row.id, { state: "spawning" });
    d0.outbox.interrupt(row.id);
    const { mkdirSync, writeFileSync } = await import("node:fs");
    mkdirSync(row.dir, { recursive: true });
    writeFileSync(join(row.dir, "child.pid"), JSON.stringify({ pid: publish.pid, pgid: publish.pid, pid_start: publish.start }));
    await d0.crash();
    return row.id;
  };

  test("a final row with no recorded group and a live published child: recovery kills it through the identity, and records that the group ended", async () => {
    const s = setup();
    const who = sleeper();
    const id = await finalRow(s, who);
    const d = s.boot({ workspaces: s.workspaces });
    expect(d.store.get(id)).toMatchObject({ state: "interrupted", pid: null, pgid: null });
    await d.supervisor.recover();
    await gone(who.pid);
    expect(d.store.get(id)).toMatchObject({ pid: who.pid, pidStart: who.start, pgid: null }); // "ended"
  });

  test("positive control: the published identity with a wrong pid_start is never signalled", async () => {
    const s = setup();
    const who = sleeper();
    const killed: number[] = [];
    const id = await finalRow(s, { pid: who.pid, start: who.start + 1 });
    const d = s.boot({
      workspaces: s.workspaces,
      quiesce: async (t) => {
        if (t.pgid !== null) killed.push(t.pgid);
        return { quiescent: true, remaining: [] };
      },
    });
    await d.supervisor.recover();
    expect(killed).toEqual([]);
    expect(alive(who.pid)).toBe(true);
    expect(must(d.store.get(id), "d.store.get(id)").pid).toBe(who.pid);
  });

  test("a row whose group already ended (pid set, pgid cleared) is left alone even if child.pid names a live group", async () => {
    const s = setup();
    const who = sleeper();
    const killed: number[] = [];
    const id = await finalRow(s, who);
    const d0 = s.boot({ workspaces: s.workspaces });
    d0.store.clearGroup(id, undefined, { pid: who.pid, pidStart: who.start }); // the group ended once; the number may be reused since
    await d0.crash();
    const d = s.boot({
      workspaces: s.workspaces,
      quiesce: async (t) => {
        if (t.pgid !== null) killed.push(t.pgid);
        return { quiescent: true, remaining: [] };
      },
    });
    await d.supervisor.recover();
    expect(killed).toEqual([]);
    expect(alive(who.pid)).toBe(true);
  });
});

describe("lease lost", () => {
  test("a stale-lease nack interrupts the session, kills its group and sends nothing more", async () => {
    const s = setup();
    const d = s.boot({ workspaces: s.workspaces });
    await d.start();
    const { id } = await s.offer(d, { events: 1_000_000, intervalMs: 1 });
    await waitFor(() => must(d.store.get(id), "d.store.get(id)").opened && s.cp.batches(id).length > 0, "events flowing");
    const pid = must(must(d.store.get(id), "d.store.get(id)").pid, "value");
    s.cp.nackWith = "stale_lease";
    await waitFor(() => must(d.store.get(id), "d.store.get(id)").state === "interrupted", "interrupted");
    await gone(pid);
    await waitFor(() => must(d.store.get(id), "d.store.get(id)").pgid === null, "the pgid to be cleared");
    const sent = s.cp.batches(id).length;
    await Bun.sleep(100);
    expect(s.cp.batches(id).length).toBe(sent); // nothing more is sent
    expect(d.outbox.count(id)).toBe(0);
  });
});

describe("a workspace made while the session was interrupted", () => {
  test("keeps its handle on the row: the state stays interrupted, nothing spawns, and cleanup accepts the row", async () => {
    const s = setup();
    let release = () => {};
    s.workspaces.gate = new Promise<void>((r) => (release = r));
    const d = s.boot({ workspaces: s.workspaces });
    await d.start();
    const { taskId, id } = await s.offer(d, { events: 1 });
    await waitFor(() => s.workspaces.calls.includes(`create:${taskId}`), "create to be pending");
    d.outbox.interrupt(id); // what the transport does when the lease is lost
    release();
    const row = await waitFor(() => {
      const r = d.store.get(id);
      return r?.workspace ? r : undefined;
    }, "the workspace handle on the row");
    expect(row.state).toBe("interrupted");
    expect(row.workspace).toMatchObject({ taskId, path: join(s.dir, "ws", taskId), baseRef: "main" });
    expect(row.pid).toBeNull();
    expect(existsSync(join(row.dir, "child.pid"))).toBe(false);
    expect(s.types(id)).not.toContain("result");

    expect(existsSync(join(s.dir, "ws", taskId))).toBe(true); // the daemon never deleted it
    rmSync(join(s.dir, "ws", taskId), { recursive: true }); // the fake directory is no git checkout: let cleanup skip the checkpoint
    const destroyed: string[] = [];
    const dirs = { checkoutsDir: join(s.dir, "checkouts"), worktreesDir: join(s.dir, "ws") };
    const real = createWorkspaceManager({ ...dirs, prefer: "worktree" });
    const manager = createWorkspaceManager({
      ...dirs,
      prefer: "worktree",
      driver: {
        ...real.driver,
        checkpoint: async () => {},
        destroy: async (ws) => {
          destroyed.push(ws.taskId);
        },
      },
    });
    const handle = must(workspaceHandle(row.workspace), "the stored workspace");
    await manager.cleanup({ state: row.state, workspace: handle, pgid: row.pgid });
    expect(destroyed).toEqual([taskId]);
  });

  test("positive control: an uninterrupted prepare records the workspace and moves on to spawning", async () => {
    const s = setup();
    const f = freezeAt("spawning");
    const d = s.boot({ workspaces: s.workspaces, faults: f.faults });
    await d.start();
    const { taskId, id } = await s.offer(d, { events: 1 });
    await f.reached;
    const row = must(d.store.get(id), "the row");
    expect(row.state).toBe("spawning");
    expect(row.workspace).toMatchObject({ taskId, path: join(s.dir, "ws", taskId), baseRef: "main" });
  });
});

function workspaceHandle(w: { [key: string]: Json } | null): Workspace | null {
  if (w === null) return null;
  const str = (k: string): string => String(w[k]);
  return {
    driver: "worktree",
    taskId: str("taskId"),
    path: str("path"),
    branch: str("branch"),
    repoPath: str("repoPath"),
    baseSha: str("baseSha"),
  };
}
