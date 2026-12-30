import { once } from "node:events";
import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gitRef, idempotencyKey, repositoryUrl } from "@nirvana/wire";
import { adminAt, smoke } from "../src/smoke.ts";

async function start(dataDir: string, token: string) {
  const child = Bun.spawn([process.execPath, join(import.meta.dir, "../../nirvanad/src/main.ts")], {
    env: { PATH: process.env.PATH, NIRVANA_DATA_DIR: dataDir, NIRVANA_LISTEN_ADDR: "127.0.0.1:0", NIRVANA_ADMIN_TOKEN: token },
    stdout: "pipe",
    stderr: "inherit",
  });
  let output = "";
  for await (const chunk of child.stdout) {
    output += Buffer.from(chunk).toString();
    const origin = /nirvanad listens on (https?:\/\/\S+)\n/u.exec(output)?.[1];
    if (origin)
      return {
        origin,
        async stop() {
          child.kill("SIGTERM");
          expect(await child.exited).toBe(0);
        },
      };
  }
  throw new Error(`nirvanad exited ${await child.exited}: ${output}`);
}

test("a fresh worker continues a question after a control-plane restart, using the original R2 session", async () => {
  const dir = await mkdtemp(join(tmpdir(), "nirvana-control-"));
  const token = crypto.randomUUID();
  let server = await start(dir, token);
  try {
    const admin = adminAt(server.origin, token);
    const job = {
      repo: repositoryUrl("https://example.invalid/o/repo.git"),
      base_ref: gitRef("main"),
      key: idempotencyKey(crypto.randomUUID()),
      prompt: "restore",
      title: "a".repeat(2_100_000),
      required_tags: { os: ["other"] },
    };
    const created = await admin.call("job_create", job);
    await smoke(server.origin, token, async () => {
      await server.stop();
      server = await start(dir, token);
      return server.origin;
    });
    const restarted = adminAt(server.origin, token);
    expect(await restarted.call("job_create", { ...job, title: "duplicate" })).toEqual(created);
    const restored = await restarted.call("job_get", created);
    expect(restored.job.title === job.title).toBe(true);
    expect(restored.job.status).toBe("queued");
    await restarted.call("job_delete", created);
    expect((await restarted.call("job_create", { ...job, title: "new" })).job_id > created.job_id).toBe(true);
  } finally {
    await server.stop();
    await rm(dir, { recursive: true, force: true });
  }
}, 60000);

test("workspaced resumes Pi after a crash and publishes the saved edit through the GitHub API", async () => {
  const root = await mkdtemp(join(tmpdir(), "nirvana-publish-"));
  const control = await start(join(root, "control"), "admin");
  const admin = adminAt(control.origin, "admin");
  const remote = join(root, "remote");
  const config = join(root, ".gitconfig");
  const home = { PATH: process.env.PATH, HOME: root, USERPROFILE: root, GIT_CONFIG_NOSYSTEM: "1", GIT_ALLOW_PROTOCOL: "file" };
  function git(...args: string[]) {
    const result = Bun.spawnSync(["git", ...args], { env: home });
    if (result.exitCode !== 0) throw new Error(result.stderr.toString());
    return result.stdout.toString().trimEnd();
  }
  const pending = Promise.withResolvers<null>();
  const message = "Add the note\n\nVerified locally";
  const requests: string[] = [];
  const receipts: object[] = [];
  const service = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request, server) {
      const path = new URL(request.url).pathname;
      if (path === "/api/v3/repos/org/repo/pulls" && request.method === "POST") {
        if (request.headers.get("authorization") !== "Bearer local-github") return new Response(null, { status: 401 });
        const data: { head: string; base: string; body: string; title: string; draft: boolean } = JSON.parse(await request.text());
        receipts.push(data);
        return Response.json(
          {
            ...data,
            number: 1,
            html_url: `${server.url.origin}/org/repo/pull/1`,
            state: "open",
            head: { ref: data.head, repo: { id: 1 }, sha: git("-C", remote, "rev-parse", `refs/heads/${data.head}`) },
            base: { ref: data.base, repo: { id: 1 } },
          },
          { status: 201 },
        );
      }
      if (path !== "/v1/chat/completions") return new Response(null, { status: 404 });
      requests.push(await request.text());
      if (requests.length === 2) {
        pending.resolve(null);
        return new Response(new ReadableStream<Uint8Array>(), { headers: { "Content-Type": "text/event-stream" } });
      }
      let tool: { name: string; arguments: string } | undefined;
      if (requests.length === 1) tool = { name: "write", arguments: JSON.stringify({ path: "note.txt", content: "before restart" }) };
      if (requests.length === 4) tool = { name: "version_control", arguments: JSON.stringify({ operation: "commit", message }) };
      if (requests.length === 6) {
        const commit = /Merge ([a-f0-9]{40}) into /u.exec(requests.at(-1) ?? "")?.[1];
        tool = { name: "version_control", arguments: JSON.stringify({ operation: "merge", commit, message }) };
      }
      const delta = tool
        ? { tool_calls: [{ index: 0, id: `tool_${requests.length}`, type: "function", function: tool }] }
        : { content: "Done" };
      const chunk = { id: `part_${requests.length}`, object: "chat.completion.chunk", model: "gpt-6.2-sol", created: 1 };
      const body = [
        { ...chunk, choices: [{ index: 0, delta: { role: "assistant", ...delta }, finish_reason: null }] },
        { ...chunk, choices: [{ index: 0, delta: {}, finish_reason: tool ? "tool_calls" : "stop" }] },
      ]
        .map((part) => `data: ${JSON.stringify(part)}\n\n`)
        .join("");
      return new Response(`${body}data: [DONE]\n\n`, { headers: { "Content-Type": "text/event-stream" } });
    },
  });
  const repo = repositoryUrl(`${service.url.origin}/org/repo.git`);
  const pi = join(root, "pi");
  const { token } = await admin.call("worker_add", { host: "publisher" });
  const env = {
    ...home,
    PI_CODING_AGENT_DIR: pi,
    NIRVANA_CONTROL_URL: control.origin,
    NIRVANA_WORKER_TOKEN: token,
    NIRVANA_TAGS: JSON.stringify({ agents: ["pi"], os: "linux", arch: "x64", type: "host" }),
    NIRVANA_WORKSPACE_DRIVER: "worktree",
    NIRVANA_DATA_DIR: join(root, "worker"),
    NIRVANA_GITHUB_URL: service.url.origin,
    NIRVANA_GITHUB_TOKEN: "local-github",
  };
  const launch = () =>
    Bun.spawn([process.execPath, join(import.meta.dir, "../../workspaced/src/main.ts")], {
      env,
      stdout: "inherit",
      stderr: "inherit",
    });
  let daemon: Bun.Subprocess | undefined;
  try {
    await Bun.write(config, `[user]\nname=Test\nemail=test@example.test\n[url "${remote}"]\ninsteadOf=${repo}\n`);
    git("init", "--initial-branch=main", remote);
    git("-C", remote, "commit", "--allow-empty", "-m", "base");
    await Bun.write(
      join(pi, "models.json"),
      JSON.stringify({
        providers: {
          "openai-codex": {
            baseUrl: `${service.url.origin}/v1`,
            api: "openai-completions",
            apiKey: "offline",
            models: [{ id: "gpt-6.2-sol" }],
          },
        },
      }),
    );
    const job = await admin.call("job_create", { title: "Note", prompt: "Write a note", repo, base_ref: gitRef("main") });
    daemon = launch();
    await Promise.race([pending.promise, daemon.exited, once(AbortSignal.timeout(10000), "abort")]);
    const before = await admin.call("job_get", job);
    expect(before.job.status, JSON.stringify(before.executions)).toBe("running");
    expect(requests).toHaveLength(2);
    daemon.kill("SIGKILL");
    await daemon.exited;
    const workspace = before.executions[0]?.workspace;
    if (!workspace) throw new Error("No recorded workspace");
    git("-C", remote, "switch", "-c", workspace.branch);
    await Bun.write(join(remote, "operator.txt"), "concurrent edit");
    git("-C", remote, "add", "operator.txt");
    git("-C", remote, "commit", "-m", "Operator change");
    const competing = git("-C", remote, "rev-parse", "HEAD");
    git("-C", remote, "switch", "main");
    daemon = launch();
    const deadline = Date.now() + 15000;
    let after = await admin.call("job_get", job);
    // The admin API has no settlement notification. The daemon runs in a separate process on the real clock.
    while (!after.executions[0]?.result && Date.now() < deadline) {
      await Bun.sleep(100);
      after = await admin.call("job_get", job);
    }
    const [attempt] = after.executions;
    expect(after.job.status, JSON.stringify(attempt?.result)).toBe("completed");
    expect(after.executions).toHaveLength(1);
    expect(attempt?.id).toBe(before.executions[0]?.id);
    expect(attempt?.agent_session_id).toBe(before.executions[0]?.agent_session_id);
    expect(requests[2]).toContain("before restart");
    expect(receipts).toEqual([{ title: "Note", body: message, head: attempt?.branch, base: "main", draft: false }]);
    expect(git("-C", remote, "show", `${attempt?.commit}:note.txt`)).toBe("before restart");
    expect(git("-C", remote, "show", `${attempt?.commit}:operator.txt`)).toBe("concurrent edit");
    expect(git("-C", remote, "rev-parse", `${attempt?.commit}^2`)).toBe(competing);
    expect(attempt?.result).toMatchObject({ summary: message, pr: `${service.url.origin}/org/repo/pull/1` });
  } finally {
    if (daemon?.exitCode === null) daemon.kill("SIGTERM");
    await daemon?.exited;
    await service.stop(true);
    await control.stop();
    await rm(root, { recursive: true, force: true });
  }
}, 35000);
