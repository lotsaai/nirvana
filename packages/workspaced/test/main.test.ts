import { expect, test, onTestFinished } from "bun:test";
import { mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { delimiter, dirname, join } from "node:path";
import { tmpdir } from "node:os";
import { pathToFileURL } from "node:url";
import { address, serve } from "../../runtime/test/control.ts";

const workspaced = [process.execPath, join(import.meta.dir, "../src/main.ts")];
const windows = process.platform === "win32";
const workerEnv = {
  NIRVANA_TAGS: JSON.stringify({ agents: ["pi"], os: "linux", arch: "x64", type: "host" }),
  NIRVANA_FORGE_RPC_URL: "http://127.0.0.1:1",
};
const unavailableJj = [
  ["missing", null, false],
  ["too old", "0.45.0", false],
] as const;
const fallbackCases = [...unavailableJj, ["incompatible with the mirror", "0.48.0", true]] as const;

async function toolsPath(version: string | null): Promise<string> {
  const bin = await mkdtemp(join(tmpdir(), "workspaced-tools-"));
  onTestFinished(() => rm(bin, { recursive: true, force: true }));
  if (windows) {
    const git = Bun.which("git");
    const powershell = Bun.which("powershell.exe");
    if (!git || !powershell) throw new Error("git and PowerShell are required");
    if (version) await writeFile(join(bin, "jj.cmd"), `@if not "%~1"=="--version" exit /b 1\r\n@echo jj ${version}\r\n`);
    return [bin, dirname(git), dirname(powershell)].join(delimiter);
  }
  for (const tool of ["git", "ps", process.platform === "darwin" ? "python3" : "pidwait"]) {
    const path = Bun.which(tool);
    if (!path) throw new Error(`${tool} is required`);
    await symlink(path, join(bin, tool));
  }
  if (version)
    await writeFile(join(bin, "jj"), `#!/bin/sh\n[ "$1" = --version ] || exit 1\nprintf 'jj %s\\n' '${version}'\n`, { mode: 0o755 });
  return bin;
}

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

test("workspaced refuses an unsupported native harness before connecting", async () => {
  const contacted = Promise.withResolvers<string>();
  const server = Bun.serve({
    ...address,
    fetch() {
      contacted.resolve("connected");
      return new Response(null, { status: 401 });
    },
  });
  onTestFinished(() => server.stop(true));
  const child = Bun.spawn(workspaced, {
    env: {
      ...workerEnv,
      NIRVANA_DATA_DIR: import.meta.dir,
      NIRVANA_WORKER_TOKEN: "test-worker-token",
      NIRVANA_CONTROL_URL: server.url.origin,
      NIRVANA_TAGS: JSON.stringify({ agents: ["pi", "custom"], os: "linux", arch: "x64", type: "host" }),
    },
    stderr: "pipe",
  });
  onTestFinished(async () => {
    if (child.exitCode === null) child.kill();
    await child.exited;
  });
  expect(await Promise.race([child.exited, contacted.promise])).toBe(1);
  expect(await new Response(child.stderr).text()).toContain("unsupported native agent: custom");
});

test.each(unavailableJj)("workspaced refuses an explicit jj driver when jj is %s", async (_, version) => {
  const dir = await mkdtemp(join(tmpdir(), "workspaced-"));
  onTestFinished(() => rm(dir, { recursive: true, force: true }));
  const contacted = Promise.withResolvers<string>();
  const server = Bun.serve({
    ...address,
    fetch() {
      contacted.resolve("connected");
      return new Response(null, { status: 401 });
    },
  });
  onTestFinished(() => server.stop(true));
  const token = "test-worker-token";
  const child = Bun.spawn(workspaced, {
    env: {
      ...workerEnv,
      PATH: await toolsPath(version),
      NIRVANA_DATA_DIR: dir,
      NIRVANA_WORKER_TOKEN: token,
      NIRVANA_CONTROL_URL: server.url.origin,
      NIRVANA_WORKSPACE_DRIVER: "jj",
    },
    stderr: "pipe",
  });
  onTestFinished(async () => {
    if (child.exitCode === null) child.kill();
    await child.exited;
  });
  expect(await Promise.race([child.exited, contacted.promise])).toBe(1);
  const error = await new Response(child.stderr).text();
  expect(error).toContain(`jj driver requested but unavailable: jj ${version ?? "missing"} found`);
  expect(error).not.toContain(token);
});

const stop = windows ? "Windows process termination" : "SIGTERM";
test.each(fallbackCases)(
  `workspaced falls back when jj is %s, strips the token, and stops after ${stop}`,
  async (_, version, reftable) => {
    const { control, controlUrl } = serve();
    const dir = await mkdtemp(join(tmpdir(), "workspaced-"));
    onTestFinished(() => rm(dir, { recursive: true, force: true }));
    const repo = "https://forge.test/repo.git";
    const origin = join(dir, "origin");
    const config = join(dir, "gitconfig");
    const init = reftable ? "[init]\n\tdefaultRefFormat=reftable\n" : "";
    await Bun.write(
      config,
      `${init}[user]\nname=Test\nemail=test@example.test\n[url "${pathToFileURL(origin).href}"]\ninsteadOf=${repo}\n`,
    );
    const env = {
      ...workerEnv,
      NIRVANA_TAGS: JSON.stringify({ agents: ["pi", "custom"], os: "linux", arch: "x64", type: "host" }),
      PATH: await toolsPath(version),
      HOME: dir,
      GIT_CONFIG_GLOBAL: config,
      GIT_ALLOW_PROTOCOL: "file",
      GIT_CONFIG_NOSYSTEM: "1",
    };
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
    const agent = join(dir, windows ? "agent.cmd" : "agent");
    // The harness stays alive after stdin closes, so a crash must kill it rather than just close its pipe.
    const script = `
    Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response() });
    process.stdin.resume();
    await fetch("${probe.url.href}", {
      method: "POST",
      body: JSON.stringify([process.pid, "NIRVANA_WORKER_TOKEN" in process.env, !!process.env.NIRVANA_EXECUTION_ID]),
    });
  `;
    if (windows) {
      await writeFile(join(dir, "agent.ts"), script);
      await writeFile(agent, `@"${process.execPath}" "%~dp0agent.ts"\r\n`);
    } else {
      await writeFile(agent, `#!${process.execPath}\n${script}`, { mode: 0o755 });
    }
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
    if (windows) {
      const result = Bun.spawnSync(["taskkill.exe", "/F", "/PID", String(child.pid)]);
      expect(result.exitCode, result.stderr.toString()).toBe(0);
      expect(await child.exited).not.toBe(0);
      const waiter = Bun.spawn(
        [
          "powershell.exe",
          "-NoProfile",
          "-NonInteractive",
          "-Command",
          `$agent = Get-Process -Id ${pid} -ErrorAction SilentlyContinue; if ($agent) { Wait-Process -InputObject $agent -Timeout 3 -ErrorAction Stop }; exit 0`,
        ],
        { stderr: "pipe" },
      );
      const [code, error] = await Promise.all([waiter.exited, new Response(waiter.stderr).text()]);
      if (code !== 0) throw new Error(`agent ${pid} did not exit: ${error.trim()}`);
    } else {
      child.kill("SIGTERM");
      expect(await child.exited).toBe(0);
      expect(child.signalCode).toBeNull();
    }
    expect(() => process.kill(pid, 0)).toThrow();
  },
  15000,
);
