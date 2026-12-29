import { expect, test, onTestFinished } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { address, serve } from "../../runtime/test/control.ts";

const workspaced = [process.execPath, join(import.meta.dir, "../src/main.ts")];
const workerEnv = {
  PATH: process.env.PATH,
  NIRVANA_TAGS: JSON.stringify({ agents: ["pi"], os: "linux", arch: "x64", type: "host" }),
  NIRVANA_WORKSPACE_DRIVER: "worktree",
  NIRVANA_FORGE_RPC_URL: "http://127.0.0.1:1",
};

test.each([
  ["missing token", {}, "NIRVANA_WORKER_TOKEN is not set"],
  ["invalid driver", { NIRVANA_WORKSPACE_DRIVER: "invalid" }, "NIRVANA_WORKSPACE_DRIVER is not jj or worktree"],
  ["malformed tags", { NIRVANA_TAGS: "{" }, "WorkerTags: not JSON"],
  ["invalid tags", { NIRVANA_TAGS: "{}" }, "WorkerTags: /"],
] as const)("workspaced refuses %s before connecting", async (_, invalid, reason) => {
  const child = Bun.spawn(workspaced, {
    env: { ...workerEnv, NIRVANA_AGENT_BIN: process.execPath, NIRVANA_DATA_DIR: import.meta.dir, ...invalid },
    stderr: "pipe",
  });
  expect(await child.exited).not.toBe(0);
  expect(await new Response(child.stderr).text()).toContain(reason);
});

test("workspaced authenticates but strips the token before starting the agent, and stops it on SIGTERM", async () => {
  const { control, controlUrl } = serve();
  const dir = await mkdtemp(join(tmpdir(), "workspaced-"));
  onTestFinished(() => rm(dir, { recursive: true, force: true }));
  const repo = "https://forge.test/repo.git";
  const origin = join(dir, "origin");
  const config = join(dir, "gitconfig");
  await Bun.write(config, `[user]\nname=Test\nemail=test@example.test\n[url "${origin}"]\ninsteadOf=${repo}\n`);
  const env = { ...workerEnv, HOME: dir, GIT_CONFIG_GLOBAL: config, GIT_ALLOW_PROTOCOL: "file", GIT_CONFIG_NOSYSTEM: "1" };
  for (const args of [
    ["init", "--initial-branch=main", origin],
    ["-C", origin, "commit", "--allow-empty", "-m", "base"],
  ]) {
    const result = Bun.spawnSync(["git", ...args], { env });
    expect(result.exitCode, result.stderr.toString()).toBe(0);
  }
  const started = Promise.withResolvers<string>();
  const probe = Bun.serve({
    ...address,
    async fetch(req) {
      started.resolve(await req.text());
      return new Response();
    },
  });
  onTestFinished(() => probe.stop(true));
  const agent = join(dir, "agent");
  await writeFile(
    agent,
    `#!${process.execPath}\nawait fetch("${probe.url.href}",{method:"POST",body:JSON.stringify([process.pid, "NIRVANA_WORKER_TOKEN" in process.env, !!process.env.NIRVANA_EXECUTION_ID])});process.stdin.resume();`,
    { mode: 0o755 },
  );
  const add = await control.admin("admin", JSON.stringify({ jsonrpc: "2.0", id: 1, method: "worker_add", params: { host: "daemon" } }));
  const { result }: { result: { token: string } } = JSON.parse(add.text);
  const created = await control.admin(
    "admin",
    JSON.stringify({ jsonrpc: "2.0", id: 2, method: "job_create", params: { repo, base_ref: "main", title: "smoke", prompt: "test" } }),
  );
  expect(JSON.parse(created.text)).toMatchObject({ result: { job_id: expect.any(String) } });
  const child = Bun.spawn(workspaced, {
    env: { ...env, NIRVANA_DATA_DIR: dir, NIRVANA_AGENT_BIN: agent, NIRVANA_WORKER_TOKEN: result.token, NIRVANA_CONTROL_URL: controlUrl },
    stderr: "inherit",
    stdout: "inherit",
  });
  onTestFinished(async () => {
    if (child.exitCode === null) child.kill();
    await child.exited;
  });
  const [pid, token, marked]: [number, boolean, boolean] = JSON.parse(
    await Promise.race([
      started.promise,
      child.exited.then((code) => {
        throw new Error(`early exit ${code}`);
      }),
    ]),
  );
  expect([token, marked]).toEqual([false, true]);
  child.kill("SIGTERM");
  expect(await child.exited).toBe(0);
  expect(child.signalCode).toBeNull();
  expect(() => process.kill(pid, 0)).toThrow();
});
