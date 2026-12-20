import { must } from "../src/must.ts";
import { afterAll, afterEach, beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Json } from "@nirvana/protocol";
import { openControlDb } from "@nirvana/db";
import { AdminClient, createControlServer } from "@nirvana/nirvanad";
import { prompt, reapAndRemove, sessionDirs } from "./daemon-utils.ts";
import { isolateHome, makeUpstream, noGit, type Upstream } from "./helpers.ts";
import { waitFor } from "./utils.ts";

// The M3 check: the control plane runs in this process; the daemon is a subprocess that is SIGKILLed three times while
// one fake-adapter session streams 600 events at 2 ms. The session child survives each kill. Every kill is at the
// moment the control plane's cursor first reaches 15 %, 40 % and 70 % of the stream; between them the control plane
// itself is closed and reopened on the same port and database. Real git/jj workspace, real WebSocket, nothing but loopback.

setDefaultTimeout(90_000);
const cleanup: (() => void | Promise<void>)[] = [];
afterEach(async () => {
  for (const f of cleanup.splice(0).reverse()) await f();
});

let home: Awaited<ReturnType<typeof isolateHome>>;
let up: Upstream;
beforeAll(async () => {
  if (noGit) return console.warn("M3 check skipped: git is missing");
  home = await isolateHome();
  up = await makeUpstream(home.dir);
});
afterAll(async () => home?.restore());

const EVENTS = 600;
const ADAPTER = `${join(import.meta.dir, "fake-adapter.ts")}#default`;
const MAIN = join(import.meta.dir, "../src/main.ts");

test.skipIf(noGit !== undefined)(
  "M3: SIGKILLing the daemon at 15/40/70 % of the stream loses nothing: every line + result, once, in order, from one child",
  async () => {
    const t0 = Date.now();
    const dir = mkdtempSync(join(tmpdir(), "nirvana-m3-"));
    const { sqlite, db } = openControlDb(join(dir, "control.db"), { migrate: true });
    const adminToken = crypto.randomUUID() + crypto.randomUUID();
    let server = createControlServer({ db, adminToken, sweepIntervalMs: 0, leaseTtlMs: 30_000 });
    const port = Number(new URL(server.url).port);
    let proc: ReturnType<typeof Bun.spawn> | null = null;
    cleanup.push(async () => {
      proc?.kill("SIGKILL");
      await proc?.exited;
      await server.stop();
      sqlite.close();
      await reapAndRemove(join(dir, "nirvana"));
      await rm(dir, { recursive: true, force: true });
    });

    let admin = await AdminClient.connect(server.url, adminToken);
    const w = await admin.request({ t: "worker.add", tags: [], runners: ["claude"], capacity: { slots: 1 } });
    expect(w.ok).toBe(true);
    const startsLog = join(dir, "starts.log");
    const startDaemon = (n: number) => {
      mkdirSync(dir, { recursive: true });
      return Bun.spawn([process.execPath, MAIN], {
        stdin: "ignore",
        stdout: Bun.file(join(dir, `daemon-${n}.log`)),
        stderr: Bun.file(join(dir, `daemon-${n}.err`)),
        env: {
          PATH: must(process.env.PATH, "process.env.PATH"),
          HOME: must(process.env.HOME, "process.env.HOME"),
          NIRVANA_WORKER_NAME: "w1",
          NIRVANA_WORKER_TOKEN: w.token as string,
          NIRVANA_CP_URL: server.url,
          XDG_DATA_HOME: dir,
          NIRVANA_TEST_ADAPTER: ADAPTER,
        },
      });
    };
    proc = startDaemon(0);

    const created = await admin.request({
      t: "task.create",
      title: "m3",
      repo: up.bare,
      base_ref: "main",
      prompt: prompt({ events: EVENTS, intervalMs: 2, startsLog }),
    });
    expect(created.ok).toBe(true);
    const taskId = created.id as string;
    const cursor = () =>
      (
        sqlite.query("select count(*) s from events where session_id = (select id from sessions where task_id = ?)").get(taskId) as {
          s: number;
        }
      ).s;
    const total = EVENTS + 1 + 1; // events, the adapter's `settled` event, the result
    const at = (f: number) => Math.ceil(total * f);
    const status = () => (sqlite.query("select status from tasks where id = ?").get(taskId) as { status: string }).status;

    let landed = 0;
    let prefixAtFirstKill = 0;
    let kills = 0;
    const kill = async () => {
      const at0 = cursor();
      must(proc, "proc").kill("SIGKILL");
      await must(proc, "proc").exited;
      kills++;
      if (at0 < total && status() !== "done") landed++;
      if (kills === 1) {
        // a non-empty prefix is readable from the control plane while the run is unfinished
        const r = await admin.request({ t: "transcript.read", task_id: taskId, limit: 1000 });
        prefixAtFirstKill = (r.events as Json[]).length;
      }
      proc = startDaemon(kills);
    };

    await waitFor(() => cursor() >= at(0.15), "15 % of the stream", 20_000);
    await kill();
    await waitFor(() => cursor() >= at(0.4), "40 % of the stream", 20_000);
    await kill();
    await waitFor(() => cursor() >= at(0.55), "55 % of the stream", 20_000);
    admin.close();
    await server.stop(); // the control plane closes ...
    server = createControlServer({ db, adminToken, port, sweepIntervalMs: 0, leaseTtlMs: 30_000 }); // ... and reopens, same port and db
    admin = await AdminClient.connect(server.url, adminToken);
    await waitFor(() => cursor() >= at(0.7), "70 % of the stream", 20_000);
    await kill();
    await waitFor(() => status() === "done", "the task to be done", 20_000);

    // ---- the plan's assertions
    const events = sqlite
      .query("select id, type, payload from events where session_id = (select id from sessions where task_id = ?) order by rowid")
      .all(taskId) as { id: string; type: string; payload: string }[];
    const [dirOf] = sessionDirs(join(dir, "nirvana"));
    const lines = readFileSync(join(must(dirOf, "dirOf"), "events.jsonl"), "utf8")
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l) as { id: string; type: string; payload: { i?: number; pid?: number } });
    expect(lines).toHaveLength(EVENTS + 1);
    expect(events.slice(0, -1).map((e) => e.id)).toEqual(lines.map((l) => l.id)); // every line once, in emit order, then the result
    expect(events.slice(0, -1).map((e) => e.type)).toEqual(lines.map((l) => l.type));
    expect(must(events.at(-1), "value").type).toBe("result");
    expect(JSON.parse(must(events.at(-1), "value").payload)).toMatchObject({ status: "completed" });
    const texts = events.filter((e) => e.type === "assistant_text").map((e) => JSON.parse(e.payload) as { i: number; pid: number });
    expect(texts.map((t) => t.i)).toEqual(Array.from({ length: EVENTS }, (_, i) => i + 1)); // none lost, none repeated, in order
    // the same child wrote everything, and it started once
    const starts = readFileSync(startsLog, "utf8").trim().split("\n");
    expect(starts).toHaveLength(1);
    expect(new Set(texts.map((t) => t.pid))).toEqual(new Set([Number(starts[0])]));
    // a non-empty prefix was readable before the run finished
    expect(prefixAtFirstKill).toBeGreaterThan(0);
    expect(prefixAtFirstKill).toBeLessThan(total);
    // the task and the lease are settled
    expect(status()).toBe("done");
    expect(sqlite.query("select release_reason r from leases where task_id = ?").get(taskId)).toEqual({ r: "completed" });
    expect(sqlite.query("select status from sessions where task_id = ?").get(taskId)).toEqual({ status: "completed" });
    expect(kills).toBe(3);
    expect(landed).toBeGreaterThanOrEqual(1); // the first kill was mid-run (always: the cursor was at 15 %)
    expect(Date.now() - t0).toBeLessThan(10_000);
    console.log(`M3: ${kills} kills (${landed} mid-run), ${events.length} events, ${Date.now() - t0} ms`);
  },
);
