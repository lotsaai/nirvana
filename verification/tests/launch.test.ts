import { afterAll, beforeAll, expect, test } from "bun:test";
import { existsSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { type DaemonProcess, startNirvanad, startWorkspaced, VerificationRun, type WorkspacedOptions } from "../src/launch.ts";
import { newExecutionId, rejection, TAGS, useCleanup } from "./helpers.ts";
import { only } from "./layer1-helpers.ts";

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
async function eventually(what: string, isTrue: () => boolean): Promise<void> {
  const deadline = Date.now() + 5000;
  while (!isTrue()) {
    if (Date.now() > deadline) throw new Error(`not in time: ${what}`);
    await Bun.sleep(5);
  }
}
const read = (file: string) => readFileSync(file, "utf8");
const WORKER: WorkspacedOptions = { controlUrl: "http://127.0.0.1:1", workerToken: "worker-secret", tags: TAGS };

/** Starts a daemon that leaves a process of an execution behind. */
async function startLeaky(run: VerificationRun, bin: string) {
  const execution = newExecutionId();
  const config = JSON.stringify({ execution, port: run.watch.port });
  const daemon = await startWorkspaced(run, { ...WORKER, agent: { bin, config } });
  await eventually("start", () => run.watch.processes.length > 0);
  return { daemon, execution, left: only(run.watch.processes) };
}

test("nirvanad is ready when /healthz says exactly so, has its own directories and no secret of the developer", async () => {
  const run = newRun();
  const { process: daemon, url } = await startNirvanad(run, { adminToken: "admin-secret", leaseTtlSeconds: 2 });
  const env = await (await fetch(`${url}/env`)).json();
  expect(env).toMatchObject({
    NIRVANA_LISTEN_ADDR: "127.0.0.1:0",
    NIRVANA_ADMIN_TOKEN: "admin-secret",
    NIRVANA_LEASE_TTL_SECONDS: "2",
    NIRVANA_DATA_DIR: join(run.dir, "nirvanad-1/data"),
    HOME: join(run.dir, "nirvanad-1/home"),
  });
  expect(env).not.toHaveProperty("DEVELOPER_SECRET");
  expect(env).not.toHaveProperty("NIRVANA_NOTIFY_LIMIT");

  await run.cleanup();
  expect(daemon.isRunning).toBe(false);
  expect(existsSync(run.dir)).toBe(false);
  expect(read(join(run.evidence.dir, "nirvanad-1.stdout.log"))).toBe(
    `admin token [redacted]\nsee http://127.0.0.1:1/docs\nnirvanad listens on ${url}\n`,
  );
  expect(read(join(run.evidence.dir, "nirvanad-1.stderr.log"))).toBe("starting\n");
});

test("a crashed nirvanad starts again with the same data, and its URL is the one that it then reports", async () => {
  const run = newRun();
  const nirvanad = await startNirvanad(run, { adminToken: "a-token" });
  const { process: daemon } = nirvanad;
  const { pid } = daemon;
  expect((await rejection(daemon.restart())).message).toContain("still running");
  await daemon.kill();
  expect(await daemon.exited()).toEqual({ code: null, signal: "SIGKILL" });
  await daemon.restart();
  expect(daemon.pid).not.toBe(pid);
  expect(await (await fetch(`${nirvanad.url}/starts`)).text()).toBe("xx");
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
  expect(run.daemons.map(({ isRunning }) => isRunning)).toEqual([false]);
});

test("a daemon that is not ready yet is stopped by the cleanup, and stays stopped when it would have become ready", async () => {
  const run = newRun();
  const spawned = Promise.withResolvers<DaemonProcess>();
  const readiness = Promise.withResolvers<null>();
  const starting = startWorkspaced(run, WORKER, async (daemon) => {
    spawned.resolve(daemon);
    await readiness.promise;
  });
  const daemon = await spawned.promise;
  defer(() => daemon.kill());
  expect(daemon.isRunning).toBe(true);
  await run.cleanup();
  expect(daemon.isRunning).toBe(false);
  readiness.resolve(null);
  expect((await starting).isRunning).toBe(false);
  expect(existsSync(run.dir)).toBe(false);
});

test("a nirvanad that is still starting when its run is cleaned up does not come up", async () => {
  const run = newRun();
  const refused = rejection(startNirvanad(run, { adminToken: "a-token" }));
  await run.cleanup();
  expect((await refused).message).toContain("nirvanad-1 ended before it was ready");
  expect(run.daemons.map(({ isRunning }) => isRunning)).toEqual([false]);
  expect(existsSync(run.dir)).toBe(false);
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
  const { daemon, left } = await startLeaky(run, "stubborn");
  await daemon.stop(50);
  expect(await daemon.exited()).toEqual({ code: null, signal: "SIGKILL" });
  // Only the daemon itself has been signalled.
  expect(await left.isAlive()).toBe(true);
  await left.end();
});

test("a process that an execution left behind is a failure that names it, and is ended", async () => {
  const run = newRun();
  const other = newRun();
  const { execution, left } = await startLeaky(run, "leaky");
  expect(other.watch.processes).toEqual([]);
  expect((await rejection(run.cleanup())).message).toBe(`processes are left: left_behind of execution ${execution}`);
  expect(existsSync(run.dir)).toBe(false);
  expect(await left.isAlive()).toBe(false);
});

test("a run id is used once, and cannot leave the temporary directory", () => {
  const run = newRun();
  expect(() => new VerificationRun(run.id)).toThrow("EEXIST");
  expect(() => new VerificationRun("../x")).toThrow("run id");
});
