import { expect, onTestFinished, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type DefName, parseDef } from "@nirvana/wire";
import { askQuestion, QUESTION } from "./scenario.ts";

const CLI = join(import.meta.dir, "../src/cli.ts");
const DAEMON = join(import.meta.dir, "../../nirvanad/src/main.ts");
const TOKEN = crypto.randomUUID();
const JOB = JSON.stringify({
  title: "Choose destination",
  prompt: "Ask where to put the report",
  repo: "https://example.test/repo.git",
  base_ref: "main",
});

async function startDaemon() {
  const dir = await mkdtemp(join(tmpdir(), "nirvana-cli-"));
  const child = Bun.spawn([process.execPath, DAEMON], {
    env: { PATH: process.env.PATH, NIRVANA_ADMIN_TOKEN: TOKEN, NIRVANA_DATA_DIR: dir, NIRVANA_LISTEN_ADDR: "127.0.0.1:0" },
    stdout: "pipe",
    stderr: "inherit",
  });
  onTestFinished(async () => {
    if (child.exitCode === null) child.kill("SIGTERM");
    await child.exited;
    await rm(dir, { force: true, recursive: true });
  });
  const decoder = new TextDecoder();
  let output = "";
  for await (const chunk of child.stdout) {
    output += decoder.decode(chunk, { stream: true });
    const origin = /^nirvanad listens on (http:\/\/127\.0\.0\.1:\d+)$/mu.exec(output)?.[1];
    if (origin) return origin;
  }
  throw new Error(`No daemon listening address in ${output}`);
}

async function cli(args: readonly string[], env: Record<string, string> = {}, input?: string) {
  const child = Bun.spawn([process.execPath, CLI, ...args], {
    env,
    stdin: input === undefined ? "ignore" : new Blob([input]),
    stdout: "pipe",
    stderr: "pipe",
  });
  const [code, stdout, stderr] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
  return { code, stdout, stderr };
}

test("help needs no credentials and admin commands fail without them", async () => {
  const help = await cli(["--help"]);
  expect(help.code).toBe(0);
  expect(help.stdout).toContain("NIRVANA_CONTROL_URL");
  expect(help.stdout).toContain("reply_resume");
  const unauthenticated = await cli(["job_list"]);
  expect(unauthenticated.code).toBe(1);
  expect(unauthenticated.stderr).toContain("NIRVANA_ADMIN_TOKEN");
});

test("CLI administers queued jobs, workers, questions, replies, and continuations over /rpc", async () => {
  const origin = await startDaemon();
  const env = { NIRVANA_ADMIN_TOKEN: TOKEN, NIRVANA_CONTROL_URL: `${origin}/ignored` };
  async function get<K extends DefName>(schema: K, args: readonly string[], input?: string) {
    const result = await cli(args, env, input);
    if (result.code !== 0) throw new Error(result.stderr);
    return parseDef(schema, result.stdout);
  }

  const invalidToken = await cli(["job_list"], { ...env, NIRVANA_ADMIN_TOKEN: "wrong" });
  expect(invalidToken.code).toBe(1);
  expect(invalidToken.stderr).toContain('"reason":"unauthorized"');
  const { job_id: first } = await get("JobCreateResult", ["job_create", "-"], JOB);
  const { job_id: second } = await get("JobCreateResult", ["job_create", "-"], JOB);
  const page = await get("JobListResult", ["job_list", "--limit", "1"]);
  expect(page.items.map((job) => job.id)).toEqual([first]);
  expect(page.next).toBe(first);
  expect((await get("JobListResult", ["job_list", "--after", first])).items.map((job) => job.id)).toEqual([second]);

  expect((await cli(["job_delete", first], env)).code).toBe(1);
  expect((await get("JobGetResult", ["job_get", first])).job.status).toBe("queued");
  await get("EmptyObject", ["job_delete", first, "--force"]);
  const deleted = await cli(["job_get", first], env);
  expect(deleted.code).toBe(1);
  expect(deleted.stderr).toContain('"reason":"not_found"');

  const worker = await get("WorkerAddResult", ["worker_add", "cli-test-host"]);
  const workers = await get("WorkerListResult", ["worker_list"]);
  expect(workers.items).toMatchObject([{ id: worker.worker_id, host: "cli-test-host", active: false }]);
  expect(JSON.stringify(workers)).not.toContain(worker.token);
  const execution = await askQuestion(origin, worker.token);
  expect(await get("JobGetResult", ["job_get", second])).toMatchObject({
    job: { id: second, status: "input_required" },
    executions: [{ id: execution, worker_id: worker.worker_id }],
  });
  const claimed = await cli(["job_delete", second, "--force"], env);
  expect(claimed.code).toBe(1);
  expect(claimed.stderr).toContain('"reason":"cannot_delete_claimed"');
  expect((await get("QuestionListResult", ["question_list"])).items).toMatchObject([{ job_id: second, text: QUESTION }]);
  const key = crypto.randomUUID();
  const answer = ["question_reply", second, "--key", key, "--", "- In docs."];
  const reply = await get("QuestionReplyResult", answer);
  expect(await get("QuestionReplyResult", answer)).toEqual(reply);
  expect((await get("QuestionListResult", ["question_list"])).items).toEqual([]);
  const comments = await get("CommentListResult", ["comment_list", second, "--limit", "1"]);
  expect(comments.items).toMatchObject([{ author: "agent", text: QUESTION }]);
  if (!comments.next) throw new Error("Expected a comment cursor");
  expect((await get("CommentListResult", ["comment_list", second, "--after", comments.next])).items).toMatchObject([
    { author: "admin", id: reply.reply_id, text: "- In docs." },
  ]);
  expect((await get("JobCancelResult", ["job_cancel", reply.job_id])).status).toBe("cancelled");
  const resumed = await get("ReplyResumeResult", ["reply_resume", reply.reply_id]);
  expect(resumed.job_id).not.toBe(reply.job_id);
  expect((await get("JobGetResult", ["job_get", resumed.job_id])).job).toMatchObject({ status: "queued", reply_id: reply.reply_id });
}, 10_000);
