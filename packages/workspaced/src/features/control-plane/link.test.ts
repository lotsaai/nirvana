import { afterAll, afterEach, beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { treaty } from "@elysiajs/eden";
import type { App } from "@nirvana/nirvanad";
import { ADMIN, startServer } from "@nirvana/nirvanad/test-server";
import type { AgentSessionId, CommitId, JobId, QuestionId } from "@nirvana/nirvanad/model";
import { brand } from "../../../test/helpers.ts";
import type { WorkspacedConfig } from "../../lib/config.ts";
import { listHeld, openWorkerDb, pendingReports } from "../record";
import { packCheckpoint, unpackCheckpoint } from "../checkpoints";
import { createLink } from "./index.ts";

// The worker's side of the API against the real control plane, whose leases live for 2 seconds here.

setDefaultTimeout(60_000);
let url = "";
let stopServer = async () => {};
beforeAll(async () => {
  ({ url, stop: stopServer } = await startServer());
});
afterAll(() => stopServer());
const cleanup: (() => void)[] = [];
afterEach(() => {
  for (const f of cleanup.splice(0).reverse()) f();
});

const admin = () => treaty<App>(url, { headers: { authorization: `Bearer ${ADMIN}` }, parseDate: false });

async function until(what: string, fn: () => boolean | Promise<boolean>): Promise<void> {
  for (const end = Date.now() + 15_000; !(await fn()); await Bun.sleep(20)) if (Date.now() > end) throw new Error(`timed out: ${what}`);
}

async function worker(at = url) {
  const added = await admin().workers.post({ host: "test" });
  if (added.error) throw new Error("no worker");
  const dir = mkdtempSync(join(tmpdir(), "workspaced-"));
  const { sqlite, db } = openWorkerDb(join(dir, "worker.db"));
  const config: WorkspacedConfig = {
    name: "w",
    token: added.data.token,
    url: at,
    dataDir: dir,
    checkoutsDir: dir,
    worktreesDir: dir,
    capacity: 1,
    tags: { os: "linux", arch: "x86_64", agents: ["pi"], type: "host" },
    retry: { retries: 0, retryDelay: 1 },
    requestBodyLimit: 1_000_000,
    credentialEnv: [],
    version: "test",
  };
  const events: string[] = [];
  const link = createLink({
    config,
    db,
    log: () => {},
    timing: { firstBackoffMs: 50 },
    hooks: {
      onGrant: (e) => events.push(`grant ${e.grant.job.id}`),
      onConfirmed: (_, cancelling) => cancelling && events.push("cancelling"),
      onLost: () => events.push("lost"),
    },
  });
  cleanup.push(() => {
    link.stop();
    sqlite.close();
    rmSync(dir, { recursive: true, force: true });
  });
  return { link, db, events };
}

async function createJob(): Promise<JobId> {
  const r = await admin().jobs.post({ title: "t", prompt: "p", repo: "/r", base_ref: "main" });
  if (r.error) throw new Error("no job");
  return r.data.id;
}
const statusOf = async (id: JobId) => (await admin().jobs({ id }).get()).data?.job.status;

/** A connection to the control plane that the test can cut. */
function proxy() {
  let cut = false;
  const target = new URL(url);
  type Pipe = { other?: Bun.Socket<Pipe>; waiting: Uint8Array[] };
  const open = new Set<Bun.Socket<Pipe>>();
  const server = Bun.listen<Pipe>({
    hostname: "127.0.0.1",
    port: 0,
    socket: {
      open(client) {
        client.data = { waiting: [] };
        if (cut) return void client.end();
        open.add(client);
        void Bun.connect<Pipe>({
          hostname: target.hostname,
          port: Number(target.port),
          socket: {
            open(upstream) {
              upstream.data = { other: client, waiting: [] };
              client.data.other = upstream;
              for (const chunk of client.data.waiting) upstream.write(chunk);
            },
            data: (upstream, chunk) => void upstream.data.other?.write(chunk),
            close: (upstream) => void upstream.data.other?.end(),
          },
        });
      },
      data: (client, chunk) => void (client.data.other ? client.data.other.write(chunk) : client.data.waiting.push(new Uint8Array(chunk))),
      close(client) {
        open.delete(client);
        client.data.other?.end();
      },
    },
  });
  cleanup.push(() => server.stop(true));
  return {
    url: `http://127.0.0.1:${server.port}`,
    cut() {
      cut = true;
      for (const s of open) s.end();
    },
    restore() {
      cut = false;
    },
  };
}

const workspace = { driver: "jj", path: "/w", branch: "b", repoPath: "/m", baseSha: brand<CommitId>("a".repeat(40)), baseRef: "main" };
const failed = (job: JobId) => ({
  reason: "failed" as const,
  agent: "pi",
  agent_session_id: brand<AgentSessionId>("s"),
  job,
  summary: "no",
  usage: { input_tokens: 0, output_tokens: 0 },
});

test("claims a job, keeps its lease alive, reports in order and frees the slot", async () => {
  const first = await createJob();
  const w = await worker();
  w.link.start();
  await until("the grant", () => w.events.includes(`grant ${first}`));
  const [e] = listHeld(w.db);
  if (!e) throw new Error("no execution");
  await Bun.sleep(3000); // longer than the lease lives
  expect(await statusOf(first)).toBe("leased");
  const started = w.link.report(e, { kind: "job_started", body: { agent: "pi", agent_session_id: brand<AgentSessionId>("s"), workspace } });
  const finished = w.link.report(e, { kind: "job_finished", body: failed(first) });
  expect(await started).toBe("ok");
  expect(await finished).toBe("ok");
  expect(await statusOf(first)).toBe("failed");
  expect(pendingReports(w.db, e.id)).toEqual([]);
  const second = await createJob();
  w.link.claim();
  await until("the second grant", () => w.events.includes(`grant ${second}`));
  await admin().jobs({ id: second }).patch({ status: "cancelled" });
  await until("the cancel", () => w.events.includes("cancelling"));
});

test("a report made while disconnected is kept, and sent after the expired lease is confirmed again", async () => {
  const id = await createJob();
  const line = proxy();
  const w = await worker(line.url);
  w.link.start();
  await until("the grant", () => w.events.includes(`grant ${id}`));
  const [e] = listHeld(w.db);
  if (!e) throw new Error("no execution");
  line.cut();
  await until("the disconnect", () => !w.link.connected);
  const finished = w.link.report(e, { kind: "job_finished", body: failed(id) });
  await until("the expiry", async () => (await statusOf(id)) === "queued");
  expect(pendingReports(w.db, e.id)).toHaveLength(1);
  line.restore();
  expect(await finished).toBe("ok");
  expect(await statusOf(id)).toBe("failed");
});

test("a worker whose job was claimed by another learns that the lease is lost", async () => {
  const id = await createJob();
  const line = proxy();
  const a = await worker(line.url);
  a.link.start();
  await until("the grant", () => a.events.includes(`grant ${id}`));
  const [e] = listHeld(a.db);
  if (!e) throw new Error("no execution");
  line.cut();
  await until("the expiry", async () => (await statusOf(id)) === "queued");
  const finished = a.link.report(e, { kind: "job_finished", body: failed(id) });
  const b = await worker();
  b.link.start();
  await until("the second grant", () => b.events.includes(`grant ${id}`));
  line.restore();
  expect(await finished).toBe("lost");
  expect(a.events).toContain("lost");
  expect(await statusOf(id)).toBe("leased");
});

test("a question's checkpoint, with a session of several files, is read back by the worker whose job resumes from the reply", async () => {
  const id = await createJob();
  const w = await worker();
  w.link.start();
  await until("the grant", () => w.events.includes(`grant ${id}`));
  const [e] = listHeld(w.db);
  if (!e) throw new Error("no execution");
  await w.link.report(e, { kind: "job_started", body: { agent: "pi", agent_session_id: brand<AgentSessionId>("s"), workspace } });
  await w.link.report(e, { kind: "job_publishing", body: {} });
  const transcript = { "s.jsonl": '{"a":1}\n{"b":2}\n', "s/subagents/x.jsonl": '{"c":3}\n' };
  const checkpoint = { transcript, base: brand<CommitId>("a".repeat(40)), result: null, diff: new Uint8Array() };
  expect(await w.link.uploadCheckpoint(e.id, await packCheckpoint(checkpoint, 1_000_000))).toBe(true);
  const question = { id: brand<QuestionId>("q"), text: "which?", commit: brand<CommitId>("a".repeat(40)), execution_id: e.id };
  await w.link.report(e, { kind: "job_finished", body: { ...failed(id), reason: "input_required", question } });
  const reply = await admin().jobs({ id }).comments.post({ text: "that one" });
  if (reply.error) throw new Error("no reply");
  w.link.claim();
  await until("the job of the reply", () => w.events.includes(`grant ${reply.data.id}`));
  const resumed = listHeld(w.db)[0];
  if (!resumed) throw new Error("no execution");
  expect(resumed.grant.resume?.execution_id).toBe(e.id);
  const read = await w.link.downloadCheckpoint(resumed.id, e.id);
  if (!(read instanceof Uint8Array)) throw new Error("no checkpoint");
  expect(await unpackCheckpoint(read)).toEqual(checkpoint);
  expect(await w.link.downloadCheckpoint(resumed.id, brand(Bun.randomUUIDv7()))).toBeNull(); // only that one
});
