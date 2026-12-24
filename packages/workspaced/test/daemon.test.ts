import { afterAll, afterEach, beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { treaty } from "@elysiajs/eden";
import type { App } from "@nirvana/nirvanad";
import type { AgentSessionId, CommitId, JobId } from "@nirvana/nirvanad/model";
import { ADMIN, startServer } from "@nirvana/nirvanad/test-server";
import { packCheckpoint } from "../src/features/checkpoints";
import type { WorkspacedConfig } from "../src/lib/config.ts";
import { brand, git, isolateHome, makeUpstream, type Upstream } from "./helpers.ts";
import type { Task } from "./job-agent.ts";
import { waitFor } from "./utils.ts";

// Whole jobs: the real control plane, daemon, processes and repositories. The agents and the forge's command are fakes.

setDefaultTimeout(120_000);
let url = "";
let stopServer = async () => {};
let home: Awaited<ReturnType<typeof isolateHome>>;
let up: Upstream;
const path = process.env.PATH;
let n = 0;
beforeAll(async () => {
  ({ url, stop: stopServer } = await startServer());
  home = await isolateHome();
  await git(home.dir, "config", "--global", "user.name", "worker");
  await git(home.dir, "config", "--global", "user.email", "worker@example.invalid");
  up = await makeUpstream(home.dir, "up", "agent/old");
  const bin = join(home.dir, "bin");
  mkdirSync(bin);
  chmodSync(join(import.meta.dir, "fake-gt.ts"), 0o755);
  symlinkSync(join(import.meta.dir, "fake-gt.ts"), join(bin, "gt"));
  process.env.PATH = `${bin}:${path}`;
});
afterAll(async () => {
  process.env.PATH = path;
  await home.restore();
  await stopServer();
});
const cleanup: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const f of cleanup.splice(0).reverse()) await f();
});

const admin = () => treaty<App>(url, { headers: { authorization: `Bearer ${ADMIN}` }, parseDate: false });

async function worker() {
  const added = await admin().workers.post({ host: "test" });
  if (added.error) throw new Error("no worker");
  const dir = join(home.dir, `w${++n}`);
  mkdirSync(dir);
  const config: WorkspacedConfig = {
    name: "w",
    token: added.data.token,
    url,
    dataDir: dir,
    checkoutsDir: join(dir, "checkouts"),
    worktreesDir: join(dir, "worktrees"),
    capacity: 1,
    tags: { os: "linux", arch: "x86_64", agents: ["pi"], type: "host" },
    retry: { retries: 1, retryDelay: 1 },
    requestBodyLimit: 1_000_000,
    credentialEnv: [],
    version: "test",
  };
  const logs: string[] = [];
  const start = () => {
    const p = Bun.spawn([process.execPath, join(import.meta.dir, "daemon-process.ts"), JSON.stringify(config)], {
      env: { ...process.env },
      stdin: "ignore",
      stdout: "pipe",
      stderr: "inherit",
    });
    void (async () => {
      for await (const chunk of p.stdout.pipeThrough(new TextDecoderStream())) logs.push(chunk.trim());
    })();
    return p;
  };
  let daemon = start();
  const stop = async () => {
    daemon.kill("SIGTERM");
    await daemon.exited;
  };
  cleanup.push(stop);
  const workspaces = () =>
    existsSync(config.worktreesDir) ? readdirSync(config.worktreesDir).filter((name) => /^[0-9a-f-]{36}$/u.test(name)) : [];
  return {
    config,
    logs,
    workspaces,
    async restart() {
      await stop();
      daemon = start();
    },
  };
}

async function createJob(task: Task): Promise<JobId> {
  const r = await admin().jobs.post({ title: "The title", prompt: JSON.stringify(task), repo: up.bare, base_ref: "main" });
  if (r.error) throw new Error("no job");
  return r.data.id;
}
async function detail(id: JobId) {
  const r = await admin().jobs({ id }).get();
  if (r.error) throw new Error("no such job");
  return r.data;
}
const reaches = (id: JobId, status: string, w: { logs: string[] }) =>
  waitFor(async () => (await detail(id)).job.status === status, `${status}: ${w.logs.join("; ")}`, 60_000).then(
    async () => (await detail(id)).executions.at(-1)?.result,
  );
const prs = () => {
  const file = join(home.dir, "home", "prs.json");
  return (existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : []) as {
    url: string;
    head: string;
    base: string;
    title: string;
    body: string;
    draft: boolean;
  }[];
};
/** A PR that the admin has opened, and a job for it. */
async function targetPr(branch: string, draft: boolean): Promise<string> {
  await git(up.bare, "update-ref", `refs/heads/${branch}`, up.c2);
  const file = join(home.dir, "home", "prs.json");
  const address = `http://forge.test/o/r/pulls/${prs().length + 1}`;
  const repo = up.bare.replace(/\.git$/u, "");
  writeFileSync(
    file,
    JSON.stringify([...prs(), { url: address, state: "open", draft, head: branch, base: "main", title: "Mine", body: "My text.", repo }]),
  );
  return address;
}
async function createTargetJob(task: Task, target_pr: string): Promise<JobId> {
  const r = await admin().jobs.post({ title: "The title", prompt: JSON.stringify(task), repo: up.bare, target_pr });
  if (r.error) throw new Error(JSON.stringify(r.error.value));
  return r.data.id;
}
const onForge = (branch: string, file: string) => git(up.bare, "show", `refs/heads/${branch}:${file}`);

test("a job becomes a PR with the work and the final message, and its workspace is deleted", async () => {
  const id = await createJob({ write: "one.txt" });
  const w = await worker();
  const result = await reaches(id, "completed", w);
  const pr = prs().find((p) => p.head === `nirvana/${id}`);
  expect(pr).toMatchObject({ base: "main", title: "The title", body: "The final message.", draft: false });
  const commit = await git(up.bare, "rev-parse", `refs/heads/nirvana/${id}`);
  expect(result).toMatchObject({ summary: "The final message.", pr: pr?.url, commit, usage: { input_tokens: 10, output_tokens: 1 } });
  expect(await onForge(`nirvana/${id}`, "one.txt")).toBe("one.txt");
  await waitFor(() => w.workspaces().length === 0, "the workspace to be deleted");
  const stored = await fetch(`${url}/jobs/${id}/transcript`, { headers: { authorization: `Bearer ${ADMIN}` } });
  expect((await Bun.zstdDecompress(await stored.arrayBuffer())).toString()).toContain("one.txt");
});

test("a question opens a draft PR, and the job of its reply continues on that PR and marks it ready", async () => {
  const id = await createJob({ write: "half.txt", ask: "Which way?" });
  const w = await worker();
  const asked = await reaches(id, "input_required", w);
  const branch = `nirvana/${id}`;
  const pr = prs().find((p) => p.head === branch);
  expect(pr?.draft).toBe(true);
  expect(asked).toMatchObject({ summary: "Which way?", pr: pr?.url, question: { id: "q", text: "Which way?", branch } });
  const reply = await admin().jobs({ id }).comments.post({ text: "left" });
  if (reply.error) throw new Error("no reply");
  const result = await reaches(reply.data.id, "completed", w);
  expect(result).toMatchObject({ pr: pr?.url, agent_session_id: "session" });
  expect(prs().filter((p) => p.head === branch)).toMatchObject([{ draft: false }]);
  expect(await onForge(branch, "half.txt")).toBe("half.txt");
  expect(await onForge(branch, "reply-left.txt")).toBe("reply-left.txt");
});

test("a cancel stops the agent, publishes nothing and deletes the workspace", async () => {
  const id = await createJob({ write: "never.txt", wait: 60_000 });
  const w = await worker();
  await waitFor(async () => (await detail(id)).job.status === "running", "the agent", 60_000);
  await admin().jobs({ id }).patch({ status: "cancelled" });
  expect(await reaches(id, "cancelled", w)).toMatchObject({ reason: "cancelled", agent_session_id: "session" });
  expect(w.workspaces()).toEqual([]);
  expect(prs().some((p) => p.head === `nirvana/${id}`)).toBe(false);
});

test("commits that someone else pushed first are merged, never replaced", async () => {
  await git(up.bare, "update-ref", "refs/heads/origin-main", "refs/heads/main");
  const id = await createJob({ write: "race.txt" });
  const w = await worker();
  await reaches(id, "completed", w);
  const history = await git(up.bare, "log", "--format=%s", `refs/heads/nirvana/${id}`);
  expect(history).toContain("from someone else");
  expect(await onForge(`nirvana/${id}`, "race.txt")).toBe("race.txt");
});

test("a restarted daemon follows the running agent and publishes its work once", async () => {
  const id = await createJob({ write: "kept.txt", wait: 4000 });
  const w = await worker();
  await waitFor(async () => (await detail(id)).job.status === "running", "the agent", 60_000);
  await w.restart();
  await reaches(id, "completed", w);
  expect((await detail(id)).executions).toHaveLength(1);
  expect(prs().filter((p) => p.head === `nirvana/${id}`)).toHaveLength(1);
});

test("a job without changes completes without a PR, and one whose agent fails or cannot start fails with the reason", async () => {
  const w = await worker();
  const none = await reaches(await createJob({}), "completed", w);
  expect(none).toMatchObject({ summary: "The final message." });
  expect(none).not.toHaveProperty("pr");
  expect(none).not.toHaveProperty("commit");
  expect(await reaches(await createJob({ fail: "no credit" }), "failed", w)).toMatchObject({ summary: "no credit" });
  const bad = await admin().jobs.post({ title: "t", prompt: "{}", repo: up.bare, base_ref: "no-such-branch" });
  if (bad.error) throw new Error("no job");
  expect(await reaches(bad.data.id, "failed", w)).toMatchObject({ agent: null, summary: expect.stringContaining("no-such-branch") });
});

test("work that the publishing agent did not commit is not lost: it starts again", async () => {
  const id = await createJob({ write: "forget.txt" });
  const result = await reaches(id, "completed", await worker());
  expect(result).toMatchObject({ summary: "The final message.", commit: expect.any(String) });
  expect(await onForge(`nirvana/${id}`, "forget.txt")).toBe("forget.txt");
});

test("a workspace that git cannot read leaves its transcript, and is still published", async () => {
  const id = await createJob({ write: "readable.txt", unreadable: true });
  const w = await worker();
  await reaches(id, "completed", w);
  expect(await onForge(`nirvana/${id}`, "readable.txt")).toBe("readable.txt");
  expect(w.logs.join()).toContain("the checkpoint has no diff");
  const stored = await fetch(`${url}/jobs/${id}/transcript`, { headers: { authorization: `Bearer ${ADMIN}` } });
  expect((await Bun.zstdDecompress(await stored.arrayBuffer())).toString()).toContain("readable.txt");
});

test("a draft target PR stays a draft through a question, and an unchanged one keeps its text", async () => {
  const w = await worker();
  const address = await targetPr("agent/mine", true); // any name is the user's to choose
  const id = await createTargetJob({ ask: "Which way?" }, address);
  expect(await reaches(id, "input_required", w)).toMatchObject({ pr: address });
  const mine = () => prs().find((p) => p.url === address);
  expect(mine()).toMatchObject({ draft: true, body: "My text." });
  const reply = await admin().jobs({ id }).comments.post({ text: "up" });
  if (reply.error) throw new Error("no reply");
  expect(await reaches(reply.data.id, "completed", w)).toMatchObject({ pr: address });
  expect(mine()).toMatchObject({ draft: true, body: "The final message." });
  expect(await onForge("agent/mine", "reply-up.txt")).toBe("reply-up.txt");
});

test("a question without text is a failure with that reason", async () => {
  const w = await worker();
  expect(await reaches(await createJob({ ask: " " }), "failed", w)).toMatchObject({ summary: expect.stringContaining("without text") });
});

const BunSocket = WebSocket as object as new (url: string, o: { headers: { [k: string]: string } }) => WebSocket;
/** A worker that finishes a job's work, reports `job_publishing` and `then`, and is never heard of again. */
async function lostWorker(task: Task, then: (e: Awaited<ReturnType<typeof claimed>>) => Promise<void>) {
  const e = await claimed(task);
  await then(e);
  e.socket.close();
  await Bun.sleep(2500); // its lease expires
  return e;
}
async function claimed(task: Task) {
  const added = await admin().workers.post({ host: "lost" });
  if (added.error) throw new Error("no worker");
  const { token } = added.data;
  const api = treaty<App>(url, { headers: { authorization: `Bearer ${token}` }, parseDate: false });
  const tags = { os: "linux", arch: "x86_64", agents: ["pi"], type: "host" as const };
  const query = new URLSearchParams({ version: "t", tags: JSON.stringify(tags), capacity: "1" });
  const socket = new BunSocket(`${url.replace("http", "ws")}/socket?${query}`, { headers: { authorization: `Bearer ${token}` } });
  await new Promise((resolve) => (socket.onopen = resolve));
  const id = await createJob(task);
  const grant = (await api.leases.post({ tags, capacity: 1, slots: 1, execution_ids: [] })).data?.leases[0];
  if (grant?.job.id !== id) throw new Error("no grant");
  const execution = api.executions({ execution_id: grant.execution_id });
  const headers = { "lease-id": grant.lease_id };
  const base = brand<CommitId>(up.c2);
  const workspace = { driver: "jj", path: "/w", branch: "b", repoPath: "/m", baseSha: base, baseRef: "main" };
  await execution["agent-session"].put({ agent: "pi", agent_session_id: SESSION, workspace }, { headers });
  await execution.publishing.put({}, { headers });
  const upload = async (diff: string | null) => {
    const end = { kind: "completed" as const, summary: "worked", usage: { input_tokens: 5, output_tokens: 5 } };
    const checkpoint = { transcript: { "s.jsonl": "{}\n" }, base, result: { agent: "pi", agent_session_id: SESSION, end } };
    const archive = await packCheckpoint({ ...checkpoint, diff: diff === null ? null : new TextEncoder().encode(diff) }, 1_000_000);
    const res = await fetch(`${url}/executions/${grant.execution_id}/checkpoint`, {
      method: "PUT",
      headers: { ...headers, authorization: `Bearer ${token}` },
      body: new Uint8Array(archive),
    });
    expect(res.status).toBe(200);
  };
  return { id, branch: `nirvana/${id}`, executionId: grant.execution_id, socket, upload };
}
const SESSION = brand<AgentSessionId>("lost-session");
const ADDED = "diff --git a/lost.txt b/lost.txt\nnew file mode 100644\n--- /dev/null\n+++ b/lost.txt\n@@ -0,0 +1 @@\n+lost\n";

test("the work that a lost worker has pushed is only completed, also when it was not reported and more was pushed on top", async () => {
  let commit = "";
  let above = "";
  const lost = await lostWorker({ write: "again.txt" }, async (e) => {
    await e.upload(ADDED);
    const tree = await git(up.bare, "rev-parse", "main^{tree}");
    const message = `of the lost worker\n\nNirvana-Execution: ${e.executionId}`;
    commit = await git(up.bare, "commit-tree", tree, "-p", "main", "-m", message);
    above = await git(up.bare, "commit-tree", tree, "-p", commit, "-m", "on top");
    await git(up.bare, "update-ref", `refs/heads/${e.branch}`, above);
  });
  const w = await worker();
  const result = await reaches(lost.id, "completed", w);
  const pr = prs().find((p) => p.head === lost.branch);
  expect(result).toMatchObject({
    agent_session_id: SESSION,
    commit,
    pr: pr?.url,
    usage: { input_tokens: 5 },
    summary: "The final message.",
  });
  expect(pr).toMatchObject({ body: "The final message.", draft: false });
  expect(await git(up.bare, "rev-parse", `refs/heads/${lost.branch}`)).toBe(above);
  expect((await detail(lost.id)).executions.at(-1)).toMatchObject({ agent: null, publication: "pr_created", commit, pr: pr?.url }); // no agent ran
});

test("the work of a lost worker is restored from its checkpoint, and the job runs again when that is not possible", async () => {
  const restored = await lostWorker({ write: "again.txt" }, (e) => e.upload(ADDED));
  const w = await worker();
  expect(await reaches(restored.id, "completed", w)).toMatchObject({ agent_session_id: SESSION });
  expect(await onForge(restored.branch, "lost.txt")).toBe("lost");
  const trailer = await git(up.bare, "log", "-1", "--format=%(trailers:key=Nirvana-Execution,valueonly)", restored.branch);
  expect(trailer).toBe(restored.executionId);
  await expect(onForge(restored.branch, "again.txt")).rejects.toThrow();

  for (const lose of [async () => {}, (e: { upload: (diff: null) => Promise<void> }) => e.upload(null)]) {
    const again = await lostWorker({ write: "again.txt" }, lose);
    await w.restart(); // it claims
    expect(await reaches(again.id, "completed", w)).toMatchObject({ agent_session_id: "session" });
    expect(await onForge(again.branch, "again.txt")).toBe("again.txt");
  }
});

test("a lost worker's work without changes completes without a PR", async () => {
  const lost = await lostWorker({}, (e) => e.upload(""));
  const result = await reaches(lost.id, "completed", await worker());
  expect(result).toMatchObject({ agent_session_id: SESSION, summary: "The final message." });
  expect(result).not.toHaveProperty("commit");
  expect(prs().some((p) => p.head === lost.branch)).toBe(false);
});
