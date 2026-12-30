import { expect, test } from "bun:test";
import { fileURLToPath } from "node:url";
import { commentId, jobId, workerId } from "@nirvana/wire";
import { build } from "esbuild";
import { convertV4MiniflareOptions, Miniflare } from "miniflare";
import { adminAt } from "../src/smoke.ts";

const fixture = fileURLToPath(new URL("./storage-object.ts", import.meta.url));
const { outputFiles } = await build({
  entryPoints: [fixture],
  bundle: true,
  format: "esm",
  platform: "node",
  loader: { ".sql": "text" },
  write: false,
});
const script = outputFiles[0]?.text;
if (script === undefined) throw new Error("missing bundled storage test worker");

const options = convertV4MiniflareOptions({
  script,
  modules: true,
  compatibilityDate: "2026-01-01",
  compatibilityFlags: ["nodejs_compat"],
  durableObjects: { STORAGE: { className: "StorageTestObject", useSQLite: true } },
});

test("SQLite preserves large records and rolls back row, index and chunk changes together", async () => {
  const mf = new Miniflare(options);
  try {
    const base = await mf.ready;
    expect(await (await fetch(new URL("/delete", base))).json()).toEqual({ gone: true, reused: true });
    expect((await fetch(new URL("/seed", base))).status).toBe(204);
    expect((await fetch(new URL("/conflict", base))).status).toBe(409);
    expect((await fetch(new URL("/thenable", base))).status).toBe(409);
    expect(await (await fetch(new URL("/inspect", base))).json()).toEqual({
      worker: "machine",
      queued: ["queued"],
      leased: [],
      large: true,
      short: false,
      lease: "active",
      attempts: ["active"],
      unreleased: ["01950000-0000-7000-8000-000000000003"],
      comments: true,
      question: true,
      announced: ["2026-03-04T05:06:07.000Z"],
    });
    expect((await fetch(new URL("/reassign", base))).status).toBe(204);
    expect(await (await fetch(new URL("/inspect", base))).json()).toMatchObject({
      queued: [],
      leased: ["leased"],
      large: false,
      short: true,
      lease: "reassigned",
      attempts: ["active", "reassigned"],
      unreleased: ["01950000-0000-7000-8000-000000000007"],
    });
  } finally {
    await mf.dispose();
  }
});

test("SQLite rejects missing chunks and identifies the damaged record", async () => {
  const mf = new Miniflare(options);
  try {
    const base = await mf.ready;
    const record = "jobs 01950000-0000-7000-8000-000000000001";
    for (const [path, message] of [
      ["/missing-chunks", `missing payload chunks for ${record}`],
      ["/missing-middle-chunk", `payload chunk gap for ${record} at offset`],
      ["/missing-last-chunk", `invalid chunked payload for ${record}`],
    ] as const) {
      const response = await fetch(new URL(path, base));
      expect(response.status).toBe(500);
      expect(await response.text()).toContain(message);
    }
  } finally {
    await mf.dispose();
  }
});

test("a reopened store issues UUID v7 in increasing order even when the clock moves backward", async () => {
  const mf = new Miniflare(options);
  try {
    const base = await mf.ready;
    const before: { ids: string[]; token: string } = JSON.parse(await (await fetch(new URL("/before", base))).text());
    const after: { ids: string[]; token: string } = JSON.parse(await (await fetch(new URL("/after", base))).text());
    const ids = [...before.ids, ...after.ids];
    expect(ids).toHaveLength(6);
    expect(ids).toEqual([...new Set(ids)].toSorted());
    for (const id of ids) expect(id).toMatch(/^[\da-f]{8}-[\da-f]{4}-7[\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12}$/u);
    expect(before.token).toMatch(/^[\da-f]{64}$/u);
    expect(after.token).not.toBe(before.token);
  } finally {
    await mf.dispose();
  }
});

test("SQLite pages jobs, workers, open questions and one job's comments, and resumes only the latest eligible reply", async () => {
  const mf = new Miniflare(options);
  try {
    const base = await mf.ready;
    const admin = adminAt(base.origin, "test");
    const raw: {
      jobs: [string, string, string];
      workers: [string, string, string];
      comments: [string, string, string];
      reply: string;
    } = JSON.parse(await (await fetch(new URL("/pages", base))).text());
    const jobs = [jobId(raw.jobs[0]), jobId(raw.jobs[1]), jobId(raw.jobs[2])] as const;
    const workers = [workerId(raw.workers[0]), workerId(raw.workers[1]), workerId(raw.workers[2])] as const;
    const comments = [commentId(raw.comments[0]), commentId(raw.comments[1]), commentId(raw.comments[2])] as const;
    const reply = commentId(raw.reply);
    expect(await admin.call("job_list", { limit: Number.MAX_SAFE_INTEGER })).toMatchObject({
      items: [{ id: jobs[0] }, { id: jobs[1] }, { id: jobs[2] }],
      next: null,
    });
    expect(await admin.call("job_list", { limit: 1e20 })).toMatchObject({
      items: [{ id: jobs[0] }, { id: jobs[1] }, { id: jobs[2] }],
      next: null,
    });
    const first = await admin.call("job_list", { limit: 1 });
    expect(first).toMatchObject({ items: [{ id: jobs[0] }], next: jobs[0] });
    expect(await admin.call("job_list", { after: jobs[0], limit: 2 })).toMatchObject({
      items: [{ id: jobs[1] }, { id: jobs[2] }],
      next: null,
    });
    expect(await admin.call("worker_list", { after: workers[0], limit: 1 })).toMatchObject({
      items: [{ id: workers[1] }],
      next: workers[1],
    });
    expect(await admin.call("question_list", { limit: 1 })).toMatchObject({ items: [{ comment_id: comments[0] }], next: comments[0] });
    expect(await admin.call("question_list", { after: comments[0], limit: 1 })).toMatchObject({
      items: [{ comment_id: comments[2] }],
      next: null,
    });
    expect(await admin.call("comment_list", { job_id: jobs[1], after: comments[1], limit: 1 })).toMatchObject({
      items: [{ id: reply }],
      next: null,
    });
    const params = { reply_id: reply };
    const queued = await admin.call("reply_resume", params);
    await admin.call("job_cancel", queued);
    const newer = await admin.call("reply_resume", params);
    await expect(admin.call("reply_resume", params)).rejects.toMatchObject({ refusal: { code: -32010 } });
    await admin.call("job_delete", newer);
    expect((await admin.call("reply_resume", params)).job_id > newer.job_id).toBe(true);
  } finally {
    await mf.dispose();
  }
});

test("upgrading SQLite preserves chunked continuations and excludes already answered questions", async () => {
  const mf = new Miniflare(options);
  try {
    const response = await fetch(new URL("/legacy", await mf.ready));
    expect(await response.json()).toEqual({ promptLength: 2_300_000, open: [] });
  } finally {
    await mf.dispose();
  }
});
