import { afterAll, beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import { treaty } from "@elysiajs/eden";
import type { Grant } from "../src/features/contract";
import type { App } from "../src/worker.ts";
import { ADMIN, startServer } from "./server.ts";
import { archive } from "./helpers.ts";
import { smoke } from "./smoke.ts";

setDefaultTimeout(60_000);
const TAGS = { os: "linux", arch: "x86_64", agents: ["pi"], type: "host" as const };
let url = "";
let stop = async () => {};
beforeAll(async () => {
  ({ url, stop } = await startServer());
});
afterAll(() => stop());

type Json = string | number | boolean | null | Json[] | { [key: string]: Json };

async function call(token: string, method: string, path: string, body?: Json, lease?: string) {
  const res = await fetch(url + path, {
    method,
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json", ...(lease ? { "lease-id": lease } : {}) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await res.text();
  const parsed: { [k: string]: Json } = text.startsWith("{") ? JSON.parse(text) : { text };
  return { status: res.status, body: parsed };
}

// Bun's WebSocket takes headers; the browser's type hides that.
const BunSocket = WebSocket as object as new (url: string, options: { headers: { [k: string]: string } }) => WebSocket;

async function connectWorker() {
  const { body } = await call(ADMIN, "POST", "/workers", { host: "test" });
  const token = String(body.token);
  const query = new URLSearchParams({ version: "1", tags: JSON.stringify(TAGS), capacity: "1" });
  const ws = new BunSocket(`${url.replace("http", "ws")}/socket?${query}`, { headers: { authorization: `Bearer ${token}` } });
  await new Promise((resolve, reject) => {
    ws.onopen = resolve;
    ws.onerror = reject;
  });
  return { token, ws, id: String(body.id) };
}

const job = (over: { [k: string]: Json } = {}) => ({ title: "t", prompt: "p", repo: "/r", base_ref: "main", ...over });
async function acquire(token: string, slots = 1, execution_ids: Grant["execution_id"][] = []) {
  const api = treaty<App>(url, { headers: { authorization: `Bearer ${token}` }, parseDate: false });
  const { data, error } = await api.leases.post({ tags: TAGS, capacity: slots, slots, execution_ids });
  if (error) throw new Error(JSON.stringify(error.value));
  return data;
}
const COMMIT = "b".repeat(40);
const WORKSPACE = { driver: "jj", path: "/w", branch: "b", repoPath: "/m", baseSha: "a".repeat(40), baseRef: "main" };
const USAGE = { input_tokens: 1, output_tokens: 1 };
const PUSHED = { branch: "b", commit: COMMIT };

/** The reports of one job execution. */
function reporter(token: string, grant: Grant | undefined) {
  if (!grant) throw new Error("no grant");
  const { execution_id, lease_id, job: claimed } = grant;
  const report = (part: string, body: Json) => call(token, "PUT", `/executions/${execution_id}/${part}`, body, lease_id);
  const headers = { authorization: `Bearer ${token}`, "lease-id": lease_id };
  const result = { agent: "pi", agent_session_id: "s", job: claimed.id, summary: "done", usage: USAGE };
  return {
    report,
    result,
    start: () => report("agent-session", { agent: "pi", agent_session_id: "s", workspace: WORKSPACE }),
    async upload(files: { [name: string]: string } = { "s.jsonl": "line\n" }) {
      const res = await fetch(`${url}/executions/${execution_id}/checkpoint`, { method: "PUT", headers, body: await archive(files) });
      return res.status;
    },
    read: (of: string) => fetch(`${url}/executions/${of}/checkpoint`, { headers }),
    question: (over: { [k: string]: Json } = {}) => ({
      ...result,
      reason: "input_required",
      question: { id: "q", text: "which?", commit: WORKSPACE.baseSha, execution_id },
      ...over,
    }),
  };
}
const status = async (id: string) => {
  const { body } = await call(ADMIN, "GET", `/jobs/${id}`);
  return body.job !== null && typeof body.job === "object" && !Array.isArray(body.job) ? body.job?.status : undefined;
};

test("tokens, unknown paths and invalid content are refused", async () => {
  expect((await call("wrong", "GET", "/jobs")).status).toBe(401);
  expect((await call("wrong", "PATCH", `/leases/${Bun.randomUUIDv7()}`)).status).toBe(401);
  expect((await call(ADMIN, "GET", "/nothing")).status).toBe(404);
  expect((await call(ADMIN, "POST", "/jobs", { title: "t" })).status).toBe(400);
  // Without a token the answer is 401 whatever was sent, and nothing about the schema.
  for (const [method, path] of [
    ["POST", "/jobs"],
    ["GET", "/jobs?limit=x"],
    ["POST", "/workers"],
    ["POST", "/leases"],
    ["GET", "/workers"],
  ] as const) {
    expect(await call("wrong", method, path, method === "POST" ? {} : undefined)).toEqual({ status: 401, body: { error: "unauthorized" } });
  }
  // Unknown fields and tags are refused, not dropped.
  expect((await call(ADMIN, "POST", "/jobs", job({ required_tags: { ox: ["linux"] } }))).status).toBe(400);
  expect((await call(ADMIN, "POST", "/jobs", job({ target_branch: "b", target_pr: "https://x.test/a/b/pull/1" }))).status).toBe(400);
  const w = await connectWorker();
  expect(await call(w.token, "PATCH", "/leases/x")).toMatchObject({
    status: 400,
    body: { refusal: "bad_request" },
  });
  w.ws.close();
});

test("a job runs from creation to its result, and its transcript can be read", async () => {
  const w = await connectWorker();
  const created = await call(ADMIN, "POST", "/jobs", job({ key: "k1" }));
  const id = String(created.body.id);
  expect((await call(ADMIN, "POST", "/jobs", job({ key: "k1" }))).body.id).toBe(id);
  const [grant] = (await acquire(w.token)).leases;
  if (!grant) throw new Error("no grant");
  expect<string>(grant.job.id).toBe(id);
  const e = reporter(w.token, grant);
  expect((await e.start()).status).toBe(200);
  expect(await status(id)).toBe("running");
  expect((await e.report("publishing", {})).status).toBe(200);
  expect(await status(id)).toBe("publishing");
  const long = `${"d".repeat(90)}/${"e".repeat(120)}.jsonl`;
  const large = `${"x".repeat(300_000)}\n`;
  expect(await e.upload({ "s.jsonl": "line\n", [long]: large, "open.jsonl": "no newline" })).toBe(200);
  const result = { ...e.result, reason: "completed" };
  for (let i = 0; i < 2; i++) expect((await e.report("result", result)).status).toBe(200);
  expect(await status(id)).toBe("completed");
  const read = await fetch(`${url}/jobs/${id}/transcript`, { headers: { authorization: `Bearer ${ADMIN}` } });
  expect(new TextDecoder().decode(await Bun.zstdDecompress(await read.arrayBuffer()))).toBe(
    `{"nirvana_file":"s.jsonl"}\nline\n{"nirvana_file":"${long}"}\n${large}{"nirvana_file":"open.jsonl"}\nno newline\n`,
  );
  expect((await call(w.token, "PATCH", `/leases/${grant.lease_id}`)).body.refusal).toBe("stale_lease");
  // The worker may not read it: its job resumes from no reply. Transcripts are for the admin.
  const path = `/executions/${grant.execution_id}`;
  expect(await call(w.token, "GET", `${path}/checkpoint`, undefined, grant.lease_id)).toEqual({
    status: 409,
    body: { refusal: "no_such_execution" },
  });
  expect((await call(w.token, "GET", `${path}/checkpoint`)).status).toBe(400);
  expect((await call(w.token, "GET", `${path}/transcript`)).status).toBe(401);
  expect(await call(ADMIN, "GET", `/executions/${Bun.randomUUIDv7()}/transcript`)).toEqual({
    status: 404,
    body: { error: "no such transcript" },
  });
  w.ws.close();
});

test("a claim takes more jobs, and names more job executions, than a query has parameters", async () => {
  const w = await connectWorker();
  const post = () => call(ADMIN, "POST", "/jobs", job({ priority: 100 }));
  await Promise.all(Array.from({ length: 120 }, post));
  const { leases } = await acquire(w.token, 120);
  expect(leases).toHaveLength(120);
  await post();
  const held = leases.map((l) => l.execution_id);
  const [last] = (await acquire(w.token, 1, held)).leases;
  if (!last) throw new Error("no grant");
  for (const l of [...leases, last]) {
    await reporter(w.token, l).report("result", { ...reporter(w.token, l).result, agent: null, agent_session_id: null, reason: "failed" });
  }
  w.ws.close();
});

test("an expired lease can be renewed until another worker claims the job", async () => {
  const [a, b] = [await connectWorker(), await connectWorker()];
  const id = String((await call(ADMIN, "POST", "/jobs", job())).body.id);
  const [grant] = (await acquire(a.token)).leases;
  if (!grant) throw new Error("no grant");
  const renew = () => call(a.token, "PATCH", `/leases/${grant.lease_id}`);
  await Bun.sleep(2100);
  expect(await status(id)).toBe("queued");
  expect((await renew()).status).toBe(200);
  expect(await status(id)).toBe("leased");
  await Bun.sleep(2100);
  expect<string | undefined>((await acquire(b.token)).leases[0]?.job.id).toBe(id);
  expect((await renew()).body.refusal).toBe("stale_lease");
  await call(ADMIN, "PATCH", `/jobs/${id}`, { status: "cancelled" });
  expect(await status(id)).toBe("cancelling");
  a.ws.close();
  b.ws.close();
});

test("a question is answered by a comment, which creates the job that resumes", async () => {
  const w = await connectWorker();
  const id = String((await call(ADMIN, "POST", "/jobs", job({ target_branch: "main" }))).body.id);
  const [grant] = (await acquire(w.token)).leases;
  const e = reporter(w.token, grant);
  await e.start();
  await e.report("publishing", {});
  await e.upload();
  const { question, ...result } = e.question();
  expect((await e.report("result", { ...result, question })).status).toBe(200);
  const reply = await call(ADMIN, "POST", `/jobs/${id}/comments`, { text: "that one" });
  expect(reply.status).toBe(201);
  expect((await call(ADMIN, "POST", `/jobs/${id}/comments`, { text: "again" })).status).toBe(409);
  expect((await call(ADMIN, "POST", `/comments/${reply.body.reply_id}/jobs`, {})).status).toBe(409);
  expect((await call(ADMIN, "DELETE", `/jobs/${reply.body.id}`)).status).toBe(204);
  const again = await call(ADMIN, "POST", `/comments/${reply.body.reply_id}/jobs`, {});
  expect(again.status).toBe(201);
  const [resumed] = (await acquire(w.token)).leases;
  expect<string | undefined>(resumed?.job.id).toBe(String(again.body.id));
  expect(resumed?.resume).toMatchObject({ reply: { text: "that one" }, question, agent_session_id: "s" });
  expect((await reporter(w.token, resumed).read(question.execution_id)).status).toBe(200);
  w.ws.close();
});

test("a replacement gets the recorded publication, reads the checkpoint and settles the job, also when another was lost before it", async () => {
  const [a, b, c] = [await connectWorker(), await connectWorker(), await connectWorker()];
  const id = String((await call(ADMIN, "POST", "/jobs", job({ priority: 100 }))).body.id);
  const [grant] = (await acquire(a.token)).leases;
  const first = reporter(a.token, grant);
  await first.start();
  await first.report("publishing", {});
  expect((await first.report("branch-pushed", PUSHED)).body.refusal).toBe("bad_terminal"); // no checkpoint
  await first.upload();
  await Bun.sleep(2100);
  expect(await status(id)).toBe("publishing");
  expect((await first.report("branch-pushed", PUSHED)).body.refusal).toBe("lease_expired");

  const [second] = (await acquire(b.token)).leases;
  const execution_id = grant?.execution_id;
  expect(second?.publishing as Json).toEqual({ execution_id, publication: "publishing" } as Json);
  const lost = reporter(b.token, second);
  expect((await lost.read(String(execution_id))).status).toBe(200);
  expect((await lost.report("publishing", {})).body.refusal).toBe("bad_terminal"); // it has started no agent
  expect((await lost.report("branch-pushed", PUSHED)).status).toBe(200);
  expect((await lost.start()).body.refusal).toBe("bad_terminal"); // the work is in the PR branch
  await Bun.sleep(2100);

  const [third] = (await acquire(c.token)).leases;
  expect(third?.publishing as Json).toEqual({ execution_id, publication: "branch_pushed", ...PUSHED } as Json);
  expect((await lost.read(String(execution_id))).status).toBe(409);
  const last = reporter(c.token, third);
  const pr = "https://github.com/O/R/pull/1";
  const result = { ...last.result, reason: "completed", commit: COMMIT, pr };
  expect((await last.report("result", result)).body.refusal).toBe("bad_terminal"); // not verified
  expect((await last.report("published", { ...PUSHED, commit: "c".repeat(40), pr })).body.refusal).toBe("bad_terminal");
  expect((await last.report("published", { ...PUSHED, pr })).status).toBe(200);
  expect((await last.report("branch-pushed", PUSHED)).status).toBe(200); // a repeat
  expect((await last.report("published", { ...PUSHED, pr: `${pr}2` })).body.refusal).toBe("bad_terminal");
  // While the job publishes, its PR is taken.
  const target = { title: "t", prompt: "p", repo: "/r", target_pr: pr.toLowerCase() };
  expect(await call(ADMIN, "POST", "/jobs", target)).toMatchObject({ status: 409, body: { job_id: id } });
  expect((await last.report("result", { ...result, agent_session_id: "other" })).body.refusal).toBe("bad_request");
  expect((await last.report("result", { ...result, commit: "c".repeat(40) })).body.refusal).toBe("bad_request");
  expect((await last.report("result", result)).status).toBe(200);
  expect(await status(id)).toBe("completed");
  expect((await last.report("published", { ...PUSHED, pr })).status).toBe(200);
  expect((await last.report("branch-pushed", { ...PUSHED, branch: "x" })).body.refusal).toBe("stale_lease");
  for (const w of [a, b, c]) w.ws.close();
});

test("a job that was cancelled before it started records the start, and publishes if the agent has ended", async () => {
  const w = await connectWorker();
  const id = String((await call(ADMIN, "POST", "/jobs", job({ priority: 100 }))).body.id);
  const e = reporter(w.token, (await acquire(w.token)).leases[0]);
  await call(ADMIN, "PATCH", `/jobs/${id}`, { status: "cancelled" });
  expect((await e.report("publishing", {})).body.refusal).toBe("bad_terminal");
  for (let i = 0; i < 2; i++) expect((await e.start()).body).toEqual({ cancelling: true });
  expect(await status(id)).toBe("cancelling");
  const other = { agent: "pi", agent_session_id: "s", workspace: { ...WORKSPACE, path: "/other" } };
  expect((await e.report("agent-session", other)).body.refusal).toBe("bad_request");
  expect((await e.report("publishing", {})).body).toEqual({ cancelling: false });
  expect(await status(id)).toBe("publishing");
  await e.upload();
  expect((await e.report("result", { ...e.result, reason: "cancelled" })).body.refusal).toBe("bad_terminal");
  expect((await e.report("result", { ...e.result, reason: "completed" })).status).toBe(200);
  w.ws.close();
});

test("the smoke test passes, also when an earlier run has left its job, and fails against a deployment that does not work", async () => {
  await call(ADMIN, "POST", "/jobs", job({ required_tags: { os: ["smoke"] }, priority: 100 }));
  await smoke(url, ADMIN);
  await expect(smoke(url, "wrong")).rejects.toThrow(/add a worker was answered 401/u);
});

test("without an admin token nobody is the admin", async () => {
  const open = await startServer({ admin: false });
  try {
    for (const headers of [{}, { authorization: "Bearer " }, { authorization: "Bearer undefined" }]) {
      expect((await fetch(`${open.url}/jobs`, { headers: headers as { [name: string]: string } })).status).toBe(401);
    }
  } finally {
    await open.stop();
  }
});

test("a PR has one job that has not ended, however its address is written", async () => {
  const target = (target_pr: string) => call(ADMIN, "POST", "/jobs", { title: "t", prompt: "p", repo: "/r", target_pr });
  const first = await target("https://github.com/Owner/Repo/pull/7");
  expect(first.status).toBe(201);
  for (const same of [
    "https://github.com/owner/repo/pull/7/",
    "https://www.github.com/Owner/Repo/pull/7/files",
    "https://github.com/Owner/Repo/pull/7#x",
  ]) {
    expect(await target(same)).toMatchObject({ status: 409, body: { job_id: String(first.body.id) } });
  }
  const other = await target("https://github.com/owner/repo/pull/70");
  expect(other.status).toBe(201);
  for (const r of [first, other]) await call(ADMIN, "DELETE", `/jobs/${r.body.id}`);
});

test("content that only a defective worker sends is refused, and the lease is renewed", async () => {
  const w = await connectWorker();
  const id = String((await call(ADMIN, "POST", "/jobs", job({ priority: 100 }))).body.id);
  const claim = (execution_ids: string[]) => call(w.token, "POST", "/leases", { tags: TAGS, capacity: 1, slots: 1, execution_ids });
  expect(await claim([Bun.randomUUIDv7()])).toMatchObject({ status: 409, body: { refusal: "no_such_execution" } });
  const [grant] = (await acquire(w.token)).leases;
  if (grant?.job.id !== id) throw new Error("no grant");
  const e = reporter(w.token, grant);
  const { report } = e;
  await e.start();
  const cancelled = { ...e.result, reason: "cancelled" };
  expect((await report("publishing", PUSHED)).body.refusal).toBe("bad_request");
  expect((await report("result", cancelled)).body.refusal).toBe("bad_terminal");
  expect((await report("result", { ...e.result, reason: "completed" })).body.refusal).toBe("bad_terminal");
  // Fields that come together, or that this kind of result does not have.
  const { question } = e.question();
  for (const wrong of [
    { ...e.result, agent_session_id: null, reason: "failed" },
    { ...e.result, reason: "completed", commit: COMMIT },
    e.question({ agent_session_id: null }),
    e.question({ question: { ...question, branch: "b" } }),
    { ...e.result, reason: "failed", pr: "https://github.com/o/r/pull/1" },
  ]) {
    expect((await report("result", wrong)).body.refusal).toBe("bad_request");
  }
  await Bun.sleep(1200);
  await report("result", cancelled);
  await Bun.sleep(1200); // longer than the lease lives, but not since the refused report
  expect(await status(id)).toBe("running");
  expect((await report("result", { ...e.result, reason: "failed" })).status).toBe(200);
  w.ws.close();
});

test("a claim says that its PR is a draft of a question, until a job has completed on it", async () => {
  const w = await connectWorker();
  const next = async (body: Json) => {
    const id = String((await call(ADMIN, "POST", "/jobs", body)).body.id);
    const [grant] = (await acquire(w.token)).leases;
    if (grant?.job.id !== id) throw new Error("no grant");
    const e = reporter(w.token, grant);
    await e.start();
    await e.report("publishing", {});
    await e.upload();
    return { id, grant, ...e };
  };
  const asked = async (e: Awaited<ReturnType<typeof next>>, pr: string) => {
    await e.report("branch-pushed", PUSHED);
    await e.report("published", { ...PUSHED, pr });
    const question = { ...e.question().question, ...PUSHED };
    expect((await e.report("result", e.question({ pr, question }))).status).toBe(200);
  };
  const target = (pr: string) => ({ title: "t", prompt: "p", repo: "/r", priority: 100, target_pr: pr });

  const pr = "https://github.com/o/r/pull/9";
  await asked(await next(job({ priority: 100 })), pr);
  const again = await next(target(pr));
  expect(again.grant.question_draft).toBe(true);
  await asked(again, pr);
  const completes = await next(target(pr));
  expect(completes.grant.question_draft).toBe(true);
  expect((await completes.report("result", { ...completes.result, reason: "completed", pr })).status).toBe(200);
  const after = await next(target(pr));
  expect(after.grant.question_draft).toBeUndefined();
  await after.report("result", { ...after.result, reason: "failed" });

  // A PR that the admin named first is the admin's, also after a question.
  const mine = "https://github.com/o/r/pull/10";
  await asked(await next(target(mine)), mine);
  const later = await next(target(mine));
  expect(later.grant.question_draft).toBeUndefined();
  await later.report("result", { ...later.result, reason: "failed" });
  w.ws.close();
});
