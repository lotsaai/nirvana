import { afterAll, beforeAll, expect, test } from "bun:test";
import { existsSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { startNirvanad, startWorkspaced, VerificationRun, type WorkspacedOptions } from "../src/launch.ts";
import { newExecutionId, rejection, TAGS, useCleanup } from "./helpers.ts";

const defer = useCleanup();
const saved = { ...process.env };
const fixture = (name: string) => join(import.meta.dir, "fixtures", name);

beforeAll(() => {
  process.env.NIRVANAD_BIN = fixture("nirvanad.ts");
  process.env.WORKSPACED_BIN = fixture("workspaced.ts");
  process.env.DEVELOPER_SECRET = "hidden";
});
afterAll(() => {
  for (const name of ["NIRVANAD_BIN", "WORKSPACED_BIN", "DEVELOPER_SECRET"]) {
    if (saved[name] === undefined) delete process.env[name];
    else process.env[name] = saved[name];
  }
});

function newRun() {
  const run = new VerificationRun(`unit-${Bun.randomUUIDv7()}`);
  defer(() => rmSync(run.evidence.dir, { recursive: true, force: true }));
  defer(() => run.cleanup());
  return run;
}
const isAlive = (pid: number) => {
  try {
    return process.kill(pid, 0);
  } catch {
    return false;
  }
};
async function eventually(what: string, isTrue: () => boolean): Promise<void> {
  const deadline = Date.now() + 5000;
  while (!isTrue()) {
    if (Date.now() > deadline) throw new Error(`not in time: ${what}`);
    await Bun.sleep(5);
  }
}
const read = (file: string) => readFileSync(file, "utf8");
const WORKER: WorkspacedOptions = { controlUrl: "http://127.0.0.1:1", workerToken: "worker-secret", tags: TAGS };

/** Starts a daemon that leaves a process of an execution behind. Its pid is stopped after the test. */
async function startLeaky(run: VerificationRun, bin: string) {
  const execution = newExecutionId();
  const daemon = await startWorkspaced(run, { ...WORKER, agent: { bin, config: execution } });
  const data = join(run.dir, "workspaced-1/data");
  await eventually("start", () => existsSync(join(data, "env.json")));
  const orphan = Number(read(join(data, "orphan")));
  // A signal to 0 or to a stranger would hit other processes than the one of this test.
  expect(orphan).toBeGreaterThan(0);
  expect(read(`/proc/${orphan}/environ`).split("\0")).toContain(`NIRVANA_EXECUTION_ID=${execution}`);
  defer(() => void (isAlive(orphan) && process.kill(orphan, "SIGKILL")));
  return { daemon, execution, orphan };
}

test("nirvanad is ready when /healthz says exactly so, has its own directories and no secret of the developer", async () => {
  const run = newRun();
  const { process: daemon, url } = await startNirvanad(run, { adminToken: "admin-secret", leaseTtlSeconds: 2 });
  const env = await (await fetch(`${url}/env`)).json();
  expect(env).toMatchObject({
    NIRVANA_LISTEN_ADDR: new URL(url).host,
    NIRVANA_ADMIN_TOKEN: "admin-secret",
    NIRVANA_LEASE_TTL_SECONDS: "2",
    NIRVANA_DATA_DIR: join(run.dir, "nirvanad-1/data"),
    HOME: join(run.dir, "nirvanad-1/home"),
  });
  expect(env).not.toHaveProperty("DEVELOPER_SECRET");
  expect(env).not.toHaveProperty("NIRVANA_NOTIFY_LIMIT");

  await run.cleanup();
  expect(isAlive(daemon.pid)).toBe(false);
  expect(existsSync(run.dir)).toBe(false);
  expect(read(join(run.evidence.dir, "nirvanad-1.stdout.log"))).toBe("admin token [redacted]\n");
  expect(read(join(run.evidence.dir, "nirvanad-1.stderr.log"))).toBe("starting\n");
});

test("a crashed nirvanad starts again with the same address and data", async () => {
  const run = newRun();
  const { process: daemon, url } = await startNirvanad(run, { adminToken: "a-token" });
  const { pid } = daemon;
  expect((await rejection(daemon.restart())).message).toContain("still running");
  await daemon.kill();
  expect(await daemon.exited()).toEqual({ code: null, signal: "SIGKILL" });
  await daemon.restart();
  expect(daemon.pid).not.toBe(pid);
  expect(await (await fetch(`${url}/starts`)).text()).toBe("xx");
});

test("two instances of one run do not share anything", async () => {
  const run = newRun();
  const [one, two] = await Promise.all([startNirvanad(run, { adminToken: "a-token" }), startNirvanad(run, { adminToken: "b-token" })]);
  expect(one.url).not.toBe(two.url);
  expect(await (await fetch(`${two.url}/starts`)).text()).toBe("x");
});

test("an early exit is an error that names the exit code, and leaves nothing", async () => {
  process.env.NIRVANAD_BIN = fixture("exits.ts");
  defer(() => void (process.env.NIRVANAD_BIN = fixture("nirvanad.ts")));
  const run = newRun();
  const error = await rejection(startNirvanad(run, { adminToken: "a-token" }));
  expect(error.message).toContain("nirvanad-1 ended before it was ready (exit 3)");
  expect(read(join(run.evidence.dir, "nirvanad-1.stderr.log"))).toBe("cannot start\n");
});

test("a nirvanad that is never ready is stopped", async () => {
  process.env.NIRVANAD_BIN = fixture("never-ready.ts");
  defer(() => void (process.env.NIRVANAD_BIN = fixture("nirvanad.ts")));
  const run = newRun();
  const error = await rejection(startNirvanad(run, { adminToken: "a-token", readyTimeoutMs: 400 }));
  expect(error.message).toContain('not ready within 400 ms. The last answer of GET /healthz: HTTP 200 {"status":"starting"}');
  expect(run.findProcesses()).toEqual([]);
});

test("a missing executable is named", async () => {
  const run = newRun();
  process.env.NIRVANAD_BIN = "/nonexistent/nirvanad";
  defer(() => void (process.env.NIRVANAD_BIN = fixture("nirvanad.ts")));
  expect((await rejection(startNirvanad(run, { adminToken: "a-token" }))).message).toContain("/nonexistent/nirvanad");
  delete process.env.NIRVANAD_BIN;
  expect((await rejection(startNirvanad(run, { adminToken: "a-token" }))).message).toContain("NIRVANAD_BIN is not set");
});

test("workspaced gets its configuration as documented", async () => {
  const run = newRun();
  await startWorkspaced(run, {
    ...WORKER,
    capacity: 2,
    workspaceDriver: "worktree",
    forgeRpcUrl: "http://127.0.0.1:2/",
    claimIntervalMs: 50,
  });
  const file = join(run.dir, "workspaced-1/data/env.json");
  await eventually("start", () => existsSync(file) && read(file).endsWith("}"));
  const env = JSON.parse(read(file));
  expect(env).toMatchObject({
    NIRVANA_CONTROL_URL: "http://127.0.0.1:1",
    NIRVANA_WORKER_TOKEN: "worker-secret",
    NIRVANA_TAGS: JSON.stringify(TAGS),
    NIRVANA_CAPACITY: "2",
    NIRVANA_WORKSPACE_DRIVER: "worktree",
    NIRVANA_FORGE_RPC_URL: "http://127.0.0.1:2/",
    NIRVANA_CLAIM_INTERVAL_MS: "50",
    HOME: join(run.dir, "workspaced-1/home"),
  });
  expect(Object.keys(env)).not.toContain("NIRVANA_AGENT_BIN");
  expect(Object.keys(env)).not.toContain("DEVELOPER_SECRET");
});

test("git and jj commit with the home directory of a worker, and nothing else that names an author", async () => {
  const run = newRun();
  await startWorkspaced(run, WORKER);
  const home = join(run.dir, "workspaced-1/home");
  const inHome = async (cwd: string, ...command: string[]) => {
    const env = { PATH: process.env.PATH, HOME: home, GIT_CONFIG_NOSYSTEM: "1" };
    const proc = Bun.spawn(command, { cwd, env, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
    const [stdout, stderr, code] = await Promise.all([proc.stdout.text(), proc.stderr.text(), proc.exited]);
    if (code !== 0) throw new Error(`${command.join(" ")}: ${stderr}`);
    return stdout.trim();
  };
  const [gitRepo, jjRepo] = [join(run.dir, "git-repo"), join(run.dir, "jj-repo")];
  const worker = "Verification Worker <worker@example.test>";

  await inHome(run.dir, "git", "init", "--quiet", gitRepo);
  await inHome(gitRepo, "git", "commit", "--quiet", "--allow-empty", "-m", "Work");
  expect(await inHome(gitRepo, "git", "log", "-1", "--format=%an <%ae>%n%cn <%ce>")).toBe(`${worker}\n${worker}`);

  await inHome(run.dir, "jj", "git", "init", jjRepo);
  await inHome(jjRepo, "jj", "commit", "-m", "Work");
  const author = 'author.name() ++ " <" ++ author.email() ++ ">"';
  expect(await inHome(jjRepo, "jj", "log", "--no-graph", "-r", "@-", "-T", author)).toBe(worker);
});

test("a process that ignores SIGTERM is killed after the deadline", async () => {
  const run = newRun();
  const { daemon, orphan } = await startLeaky(run, "stubborn");
  await daemon.stop(50);
  expect(await daemon.exited()).toEqual({ code: null, signal: "SIGKILL" });
  // Only the daemon itself has been signalled.
  expect(isAlive(orphan)).toBe(true);
  process.kill(orphan, "SIGKILL");
  await eventually("end of the orphan", () => !isAlive(orphan));
});

test("a process that an execution left behind is a failure that names it, and the directory is removed", async () => {
  const run = newRun();
  const other = newRun();
  const { execution, orphan } = await startLeaky(run, "leaky");
  expect(other.findProcesses()).toEqual([]);
  expect((await rejection(run.cleanup())).message).toBe(`orphaned processes: pid ${orphan} of execution ${execution}`);
  expect(existsSync(run.dir)).toBe(false);
  expect(isAlive(orphan)).toBe(true);
  process.kill(orphan, "SIGKILL");
  await eventually("end of the orphan", () => !isAlive(orphan));
});

test("a process without a path of the run is found by the id of its execution", async () => {
  const run = newRun();
  const { execution, orphan } = await startLeaky(run, "bare");
  expect(run.findProcesses()).toEqual([]);
  run.expectExecution(execution);
  expect(run.findProcesses()).toEqual([{ pid: orphan, executionId: execution }]);
  process.kill(orphan, "SIGKILL");
  await eventually("end of the orphan", () => !isAlive(orphan));
});

test("a run id is used once, and cannot leave /tmp", () => {
  const run = newRun();
  expect(() => new VerificationRun(run.id)).toThrow("EEXIST");
  expect(() => new VerificationRun("../x")).toThrow("run id");
});
