import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { type AdminMethod, createWireClient, gitRef, type JobId, repositoryUrl } from "@nirvana/wire";

export function adminAt(origin: string, token: string) {
  return createWireClient<AdminMethod>(async (body) => {
    const response = await fetch(new URL("/rpc", origin), {
      method: "POST",
      body,
      redirect: "error",
      signal: AbortSignal.timeout(5000),
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
    });
    return response.text();
  });
}

// No paid inference in a release check. The second invocation has only the downloaded checkpoint.
const program = `import { join } from "node:path";
for await (const input of console) {
  const run = JSON.parse(input);
  const send = (event) => console.log(JSON.stringify(event));
  const path = join(run.session_dir, "session.jsonl");
  if (run.mode === "start") {
    await Bun.write(path, run.prompt);
    send({ type: "status", status: "session_started", session_id: "smoke" });
    send({ type: "question", question_id: "confirm", questions: [{ text: "Continue?" }] });
  } else {
    if (run.session_id !== "smoke" || run.reply?.question_id !== "confirm" || await Bun.file(path).text() !== run.reply.text) {
      send({ type: "result", outcome: "error", error: "wrong transcript or reply" });
      break;
    }
    send({ type: "status", status: "session_started", session_id: run.session_id });
    await Bun.write(path, run.reply.text + " answered");
    send({ type: "result", outcome: "completed", summary: "Completed " + run.reply.text });
  }
  break;
}`;

export async function smoke(origin: string, token: string, restart?: () => Promise<string>): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), "nirvana-smoke-"));
  const run = crypto.randomUUID();
  const repo = repositoryUrl(`https://smoke.invalid/${run}/source.git`);
  const source = join(dir, "source");
  const windows = process.platform === "win32";
  const agent = join(dir, windows ? "agent.cmd" : "agent");
  const config = join(dir, "gitconfig");
  const env = {
    PATH: process.env.PATH,
    HOME: dir,
    USERPROFILE: dir,
    GIT_CONFIG_GLOBAL: config,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_ALLOW_PROTOCOL: "file",
    NIRVANA_WORKSPACE_DRIVER: "worktree",
    NIRVANA_AGENT_BIN: agent,
    NIRVANA_TAGS: JSON.stringify({ agents: ["pi"], os: run, arch: "x64", type: "host" }),
  };
  const runJob = async (url: string, job_id: JobId, expected: "completed" | "input_required") => {
    const admin = adminAt(url, token);
    const worker = await admin.call("worker_add", { host: `${run}-${expected}` });
    const child = Bun.spawn([process.execPath, join(import.meta.dir, "../../workspaced/src/main.ts")], {
      env: { ...env, NIRVANA_CONTROL_URL: url, NIRVANA_WORKER_TOKEN: worker.token, NIRVANA_DATA_DIR: join(dir, expected) },
      stdout: "inherit",
      stderr: "inherit",
    });
    try {
      const deadline = Date.now() + 20000;
      while (Date.now() < deadline && child.exitCode === null) {
        const { job, executions } = await admin.call("job_get", { job_id });
        const result = executions.at(-1)?.result;
        if (result) {
          if (job.status !== expected || result.reason !== expected || executions.length !== 1)
            throw new Error(`Unexpected outcome: ${JSON.stringify(result)}`);
          if (expected === "completed" && result.summary !== `Completed ${run}`) throw new Error("Wrong continuation summary");
          return;
        }
        await Bun.sleep(100);
      }
      throw new Error(`Job ${job_id} did not settle, worker exit ${child.exitCode}`);
    } finally {
      if (child.exitCode === null) child.kill("SIGTERM");
      await child.exited;
    }
  };
  try {
    if (windows) {
      const script = join(dir, "agent.js");
      await writeFile(script, program);
      await writeFile(agent, `@"${process.execPath}" "${script}"\r\n`);
    } else {
      await writeFile(agent, `#!${process.execPath}\n${program}`, { mode: 0o700 });
    }
    await writeFile(config, `[user]\nname=Smoke\nemail=smoke@example.invalid\n[url "${pathToFileURL(source).href}"]\ninsteadOf=${repo}\n`);
    for (const args of [
      ["init", "--initial-branch=main", source],
      ["-C", source, "commit", "--allow-empty", "-m", "base"],
    ]) {
      const git = Bun.spawnSync(["git", ...args], { env });
      if (git.exitCode !== 0) throw new Error(git.stderr.toString());
    }
    const admin = adminAt(origin, token);
    const job = await admin.call("job_create", {
      repo,
      base_ref: gitRef("main"),
      title: "Smoke",
      prompt: run,
      required_tags: { os: [run] },
    });
    await runJob(origin, job.job_id, "input_required");
    const next = restart ? await restart() : origin;
    const resumed = adminAt(next, token);
    const reply = await resumed.call("question_reply", { job_id: job.job_id, text: run });
    if (reply.job_id <= job.job_id) throw new Error("Job IDs did not increase");
    await runJob(next, reply.job_id, "completed");
    const comments = await resumed.call("comment_list", { job_id: job.job_id });
    if (comments.items[0]?.text !== "Continue?" || comments.items[1]?.text !== run) throw new Error("Lost question or reply");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}
