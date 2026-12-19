import { must, pluck, stringField } from "./helpers.ts";
import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { newId, type Json } from "@nirvana/protocol";
import { FakeWorker, randomToken } from "./utils/index.ts";

const MAIN = join(import.meta.dir, "../src/main.ts");
const CLI = join(import.meta.dir, "../src/cli.ts");

type Main = { url: string; token: string; dir: string; proc: Bun.Subprocess; out(): string; err(): string; stop(): Promise<number> };
const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
});

/** Spawn the real `main` on a free port. Resolves with the URL it printed. */
async function startMain(env: Record<string, string> = {}, dir = mkdtempSync(join(tmpdir(), "nirvana-main-"))): Promise<Main> {
  const token = env.NIRVANA_ADMIN_TOKEN ?? randomToken();
  const proc = Bun.spawn(["bun", MAIN], {
    env: {
      PATH: must(process.env.PATH, "process.env.PATH"),
      HOME: must(process.env.HOME, "process.env.HOME"),
      NIRVANA_ADMIN_TOKEN: token,
      NIRVANA_DATA_DIR: dir,
      NIRVANA_PORT: "0",
      ...env,
    },
    stdout: "pipe",
    stderr: "pipe",
  });
  // Everything the process prints is kept, so tests can assert on it (the token must never be in it).
  let out = "";
  let err = "";
  const drain = async (s: ReadableStream<Uint8Array>, add: (t: string) => void) => {
    for await (const chunk of s) add(new TextDecoder().decode(chunk));
  };
  let seen!: () => void;
  const listening = new Promise<void>((r) => (seen = r));
  const outDone = drain(proc.stdout, (t) => {
    out += t;
    return /listening ws:\/\/\S+\n/u.test(out) && seen();
  });
  const errDone = drain(proc.stderr, (t) => (err += t));
  void proc.exited.then(() => seen());
  await listening;
  const url = /listening (ws:\/\/\S+)\n/u.exec(out)?.[1];
  if (!url) throw new Error(`main exited before listening: ${err}`);
  const m: Main = {
    url,
    token,
    dir,
    proc,
    out: () => out,
    err: () => err,
    async stop() {
      proc.kill("SIGTERM");
      const code = await proc.exited;
      await Promise.all([outDone, errDone]);
      return code;
    },
  };
  cleanups.push(async () => {
    if (proc.exitCode === null) {
      proc.kill("SIGKILL");
      await proc.exited;
    }
    rmSync(dir, { recursive: true, force: true });
  });
  return m;
}

/** One line of CLI output: a parsed JSON object. */
type Line = { [k: string]: Json | undefined };

async function cli(m: Pick<Main, "url" | "token">, args: string[], env: Record<string, string | undefined> = {}) {
  const proc = Bun.spawn(["bun", CLI, ...args], {
    env: {
      PATH: must(process.env.PATH, "process.env.PATH"),
      HOME: must(process.env.HOME, "process.env.HOME"),
      NIRVANA_URL: m.url,
      NIRVANA_ADMIN_TOKEN: m.token,
      ...env,
    } as Record<string, string>,
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
  const lines = stdout.trim()
    ? stdout
        .trim()
        .split("\n")
        .map((l): Line => JSON.parse(l))
    : [];
  return {
    code,
    lines,
    /** The first output line; reading it when there is none fails the test. */
    get first(): Line {
      return must(lines[0], "an output line");
    },
    stderr,
    stdout,
  };
}

describe("main", () => {
  test("refuses to start without NIRVANA_ADMIN_TOKEN", async () => {
    const proc = Bun.spawn(["bun", MAIN], {
      env: { PATH: must(process.env.PATH, "process.env.PATH"), NIRVANA_PORT: "0" },
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(await proc.exited).toBe(1);
    expect(await new Response(proc.stderr).text()).toContain("NIRVANA_ADMIN_TOKEN is required");
    const proc2 = Bun.spawn(["bun", MAIN], {
      env: { PATH: must(process.env.PATH, "process.env.PATH"), NIRVANA_ADMIN_TOKEN: "" },
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(await proc2.exited).toBe(1);
  });

  test("never prints the admin token, listens on loopback, exits 0 on SIGTERM and keeps its data across a restart", async () => {
    const m = await startMain();
    expect(m.url).toMatch(/^ws:\/\/127\.0\.0\.1:\d+\/ws$/u);
    const created = await cli(m, ["task", "create", "--title", "keep", "--prompt", "p", "--repo", "/r"]);
    expect(created.code).toBe(0);
    const id = created.first.id as string;
    expect(await m.stop()).toBe(0);
    expect(m.out()).not.toContain(m.token);
    expect(m.err()).not.toContain(m.token);
    const again = await startMain({ NIRVANA_ADMIN_TOKEN: m.token }, m.dir);
    const got = await cli(again, ["task", "get", id]);
    expect(got.first).toMatchObject({ ok: true, task: { id, title: "keep", status: "queued" } });
  });
});

describe("nirvana CLI", () => {
  test("usage errors exit 2; a bad token or unreachable server exits 1; a refused request exits 1 with the reason", async () => {
    const m = await startMain();
    expect((await cli(m, [])).code).toBe(2);
    expect((await cli(m, ["task", "create", "--title", "x"])).code).toBe(2);
    expect((await cli(m, ["task", "list", "--limit", "abc"])).code).toBe(2);
    expect((await cli(m, ["task", "get"])).code).toBe(2);
    expect((await cli(m, ["task", "list"], { NIRVANA_ADMIN_TOKEN: undefined })).code).toBe(2);
    const bad = await cli({ url: m.url, token: "wrong" }, ["task", "list"]);
    expect(bad.code).toBe(1);
    expect(bad.stderr).toContain("4401");
    expect((await cli({ url: "ws://127.0.0.1:1/ws", token: m.token }, ["task", "list"])).code).toBe(1);
    const refused = await cli(m, ["task", "create", "--title", "t", "--prompt", "p", "--repo", "/r", "--base-ref", "main~1"]);
    expect(refused.code).toBe(1);
    expect(refused.first).toMatchObject({ ok: false, reason: "bad_frame" });
    expect((await cli(m, ["task", "get", newId()])).first).toMatchObject({ ok: false, reason: "no_such_task" });
  });

  test("task create/get/list/cancel and worker add", async () => {
    const m = await startMain();
    const a = (
      await cli(m, [
        "task",
        "create",
        "--title",
        "one",
        "--prompt",
        "p",
        "--repo",
        "/r",
        "--tag",
        "linux",
        "--tag",
        "x",
        "--runner",
        "pi",
        "--base-ref",
        "refs/heads/dev",
      ])
    ).first;
    expect(a).toMatchObject({ ok: true });
    const got = (await cli(m, ["task", "get", stringField(a, "id")])).first;
    expect(got.task).toMatchObject({
      title: "one",
      required_tags: ["linux", "x"],
      runner: "pi",
      base_ref: "refs/heads/dev",
      status: "queued",
    });
    await cli(m, ["task", "create", "--title", "two", "--prompt", "p", "--repo", "/r"]);
    const list = (await cli(m, ["task", "list", "--status", "queued"])).first;
    expect(pluck(list.tasks, "title")).toEqual(["one", "two"]);
    expect((await cli(m, ["task", "cancel", stringField(a, "id")])).first).toMatchObject({ ok: true });
    expect((await cli(m, ["task", "list", "--status", "cancelled"])).first.tasks).toHaveLength(1);
    const w = (await cli(m, ["worker", "add", "--tag", "linux", "--runner", "claude", "--slots", "2"])).first;
    expect(w).toMatchObject({ ok: true });
    expect(w.token).toMatch(/^[0-9a-f]{64}$/u);
  });
});

describe("nirvana task list", () => {
  test("follows next: every task is reachable whatever the page size", async () => {
    const m = await startMain();
    for (const n of [1, 2, 3, 4, 5]) await cli(m, ["task", "create", "--title", `t${n}`, "--prompt", "p", "--repo", "/r"]);
    const all = await cli(m, ["task", "list", "--limit", "2"]);
    expect(all.lines).toHaveLength(1);
    expect(pluck(all.first.tasks, "title")).toEqual(["t1", "t2", "t3", "t4", "t5"]);
    expect(all.first.next).toBeNull();
  });
});

describe("acceptance: CLI -> offer -> claim -> open -> events -> result -> transcript", () => {
  test("transcript is readable mid-run and after, by CLI; --follow streams it live and ends at the result", async () => {
    const m = await startMain();
    const added = (await cli(m, ["worker", "add", "--tag", "linux"])).first;
    const worker = await FakeWorker.connect(m.url, { token: stringField(added, "token"), tags: ["linux"] });
    cleanups.push(() => worker.close());

    const created = (await cli(m, ["task", "create", "--title", "e2e", "--prompt", "go", "--repo", "/r", "--tag", "linux"])).first;
    const taskId = created.id as string;
    expect((await worker.offer()).task_id).toBe(taskId);
    const c = await worker.claim(taskId);
    expect(c).toMatchObject({ ok: true, task: { prompt: "go" } });
    const sid = newId();
    expect(await worker.open({ task_id: taskId, lease_id: c.lease_id as string, session_id: sid })).toMatchObject({ ok: true });
    const ids = (a: number, b: number) => worker.ids(sid, a, b);
    expect(await worker.events(sid, c.lease_id as string, [{ n: 1 }, { n: 2 }, { n: 3 }])).toMatchObject({ t: "ack", ids: ids(1, 3) });

    // mid-run: by task id, and by session id
    const mid = await cli(m, ["transcript", taskId]);
    expect(mid.code).toBe(0);
    expect(mid.first).toMatchObject({ ok: true, session_id: sid, status: "running" });
    expect(pluck(mid.first.events, "id")).toEqual(ids(1, 3));
    expect(pluck((await cli(m, ["transcript", "--session", sid, "--after", worker.idOf(sid, 2)])).first.events, "id")).toEqual(ids(3, 3));

    // follow from the start in a separate process; it prints the three events, then the rest as they commit
    const follower = Bun.spawn(["bun", CLI, "transcript", taskId, "--follow"], {
      env: {
        PATH: must(process.env.PATH, "process.env.PATH"),
        HOME: must(process.env.HOME, "process.env.HOME"),
        NIRVANA_URL: m.url,
        NIRVANA_ADMIN_TOKEN: m.token,
      },
      stdout: "pipe",
      stderr: "pipe",
    });
    const seen: Line[] = [];
    const waiters: { n: number; resolve: () => void }[] = [];
    const pumping = (async () => {
      let buf = "";
      for await (const chunk of follower.stdout) {
        buf += new TextDecoder().decode(chunk);
        let i;
        while ((i = buf.indexOf("\n")) >= 0) {
          seen.push(JSON.parse(buf.slice(0, i)));
          buf = buf.slice(i + 1);
          for (const w of waiters.filter((x) => seen.length >= x.n)) w.resolve();
        }
      }
    })();
    const until = (n: number) => (seen.length >= n ? Promise.resolve() : new Promise<void>((resolve) => waiters.push({ n, resolve })));
    // the first line is the `res` of the follow request? No: follow prints only events; wait for the 3 stored ones first
    await until(3);
    expect(seen.map((s) => s.id)).toEqual(ids(1, 3));
    expect(
      await worker.events(sid, c.lease_id as string, [{ n: 4 }, { n: 5, type: "result", payload: { status: "completed", summary: "ok" } }]),
    ).toMatchObject({ t: "ack", ids: ids(4, 5) });
    expect(await follower.exited).toBe(0);
    await pumping;
    expect(seen.map((s) => s.id ?? s.end)).toEqual([...ids(1, 5), "completed"]);

    const after = await cli(m, ["transcript", taskId]);
    expect(after.first).toMatchObject({ status: "completed" });
    expect(pluck(after.first.events, "type")).toEqual(["msg", "msg", "msg", "msg", "result"]);
    const g = (await cli(m, ["task", "get", taskId])).first;
    expect(g).toMatchObject({ task: { status: "done" }, session: { status: "completed", result: { status: "completed", summary: "ok" } } });
    // following a finished session ends at once
    const done = await cli(m, ["transcript", "--session", sid, "--follow", "--after", worker.idOf(sid, 4)]);
    expect(done.code).toBe(0);
    expect(done.lines.map((l) => l.id ?? l.end)).toEqual([...ids(5, 5), "completed"]);
  });

  test("stale and expired writes are nacked and never stored (real timers, small TTL; waits are on observed state)", async () => {
    const m = await startMain({ NIRVANA_LEASE_TTL_MS: "300", NIRVANA_SWEEP_INTERVAL_MS: "20" });
    const added = (await cli(m, ["worker", "add"])).first;
    const worker = await FakeWorker.connect(m.url, { token: stringField(added, "token") });
    cleanups.push(() => worker.close());
    const taskId = (await cli(m, ["task", "create", "--title", "t", "--prompt", "p", "--repo", "/r"])).first.id as string;
    const c = await worker.claim(taskId);
    const lease = c.lease_id as string;
    const sid = newId();
    await worker.open({ task_id: taskId, lease_id: lease, session_id: sid });
    expect(await worker.events(sid, lease, [{ n: 1 }])).toMatchObject({ t: "ack" });
    // never renew: wait until the server has requeued the task
    const end = Date.now() + 15_000;
    for (;;) {
      const g = (await cli(m, ["task", "get", taskId])).first;
      if (stringField(g.session, "status") === "interrupted") break;
      if (Date.now() > end) throw new Error("task never swept");
    }
    const late = await worker.events(sid, lease, [{ n: 2 }, { n: 3, type: "result", payload: { status: "completed" } }]);
    expect(late).toMatchObject({ t: "nack", reason: "stale_lease" });
    const t = (await cli(m, ["transcript", "--session", sid])).first;
    expect(pluck(t.events, "id")).toEqual(worker.ids(sid, 1, 1));
    expect(t.status).toBe("interrupted");
    expect(stringField((await cli(m, ["task", "get", taskId])).first.task, "status")).not.toBe("done");
  });
});
