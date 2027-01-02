import { afterEach, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PinnedProcess } from "@openclaw/proc-safe/windows-job";
import { identifyLeader, isRunning, LAUNCH_OPTIONS, launch, release, requestStop, stopIdentified, waitForExit } from "../src/index.ts";

const { PATH } = process.env;
/** Leaves a process in a session of its own, and one that has also lost its parent. Writes down both when they run. */
const SCATTER = `
  const stay = "console.log(process.pid); require('node:fs').watch('.', () => {})";
  const one = Bun.spawn([process.execPath, "-e", stay], { stdio: ["ignore", "pipe", "inherit"], detached: true });
  const orphan = "Bun.spawn([process.execPath, '-e', " + JSON.stringify(stay) + "], { stdio: ['ignore', 'inherit', 'inherit'], detached: true }).unref()";
  const two = Bun.spawn([process.execPath, "-e", orphan], { stdio: ["ignore", "pipe", "inherit"] });
  for (const { stdout } of [one, two]) require("fs").appendFileSync("pids", (await stdout.getReader().read()).value);
`;
const dirs: string[] = [];

afterEach(async () => {
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
});

async function scratch(): Promise<string> {
  const dir = await realpath(await mkdtemp(join(tmpdir(), "nirvana-launch-")));
  dirs.push(dir);
  return dir;
}

function start(cwd: string, command: readonly string[], env: Readonly<Record<string, string | undefined>> = { PATH }) {
  const launched = launch({ command, cwd, path: env.PATH });
  const child = Bun.spawn(launched, { ...LAUNCH_OPTIONS, env, stdin: "pipe", stdout: "pipe", stderr: "pipe" });
  release(child);
  return child;
}

async function scattered(cwd: string): Promise<number[]> {
  const pids = (await readFile(join(cwd, "pids"), "utf8")).trim().split("\n").map(Number);
  expect(pids).toHaveLength(2);
  return pids;
}

test.each([
  ["ends", "process.exit(3)", 3],
  ["crashes", "process.kill(process.pid, 'SIGKILL')", 1],
])("nothing is left when the program %s", async (_, ending, code) => {
  const cwd = await scratch();
  const child = start(cwd, [process.execPath, "-e", `${SCATTER} ${ending}`]);
  expect(await child.exited).toBe(code);
  expect((await scattered(cwd)).filter(isRunning)).toEqual([]);
});

test.each([
  ["heeds", "process.on('SIGTERM', () => { console.log('bye'); process.exit(); });", "ready\nbye\n"],
  ["ignores", "process.on('SIGTERM', () => {});", "ready\n"],
])("nothing is left after a stop that the program %s", async (_, handler, output) => {
  const cwd = await scratch();
  const child = start(cwd, [process.execPath, "-e", `${handler} ${SCATTER} console.log('ready'); process.stdin.resume()`]);
  const reader = child.stdout.getReader();
  const decoder = new TextDecoder();
  let text = "";
  while (!text.includes("ready\n")) {
    const read = await reader.read();
    if (read.done) throw new Error("the program exited before it was ready");
    text += decoder.decode(read.value);
  }
  const pids = await scattered(cwd);
  expect(pids.every(isRunning)).toBe(true);
  requestStop(child);
  await child.exited;
  if (process.platform === "win32") expect(child.exitCode).toBe(1);
  expect(pids.filter(isRunning)).toEqual([]);
  for (let read = await reader.read(); !read.done; read = await reader.read()) text += decoder.decode(read.value);
  // Windows stops the process tree without delivering a POSIX signal to the program.
  expect(text).toBe(process.platform === "win32" ? "ready\n" : output);
});

test("nothing is left when a running launch loses its daemon's IPC channel", async () => {
  const cwd = await scratch();
  const child = start(cwd, [process.execPath, "-e", `${SCATTER} console.log(process.pid); process.stdin.resume()`]);
  const { value } = await child.stdout.getReader().read();
  const pids = [Number(new TextDecoder().decode(value).trim()), ...(await scattered(cwd))];
  expect(pids.every(isRunning)).toBe(true);
  child.disconnect();
  await child.exited;
  if (process.platform === "win32") expect(child.exitCode).toBe(1);
  expect(pids.filter(isRunning)).toEqual([]);
  expect(await new Response(child.stderr).text()).not.toMatch(/^error:/mu);
});

test.skipIf(process.platform !== "win32")("a recovered stop drains the job with a retained descendant handle", async () => {
  const cwd = await scratch();
  const guard = start(cwd, [process.execPath, "-e", `${SCATTER} console.log('ready'); process.stdin.resume()`]);
  const { value } = await guard.stdout.getReader().read();
  expect(new TextDecoder().decode(value).trim()).toBe("ready");
  const identity = identifyLeader(guard.pid);
  const pids = await scattered(cwd);
  const [pid] = pids;
  if (!identity || pid === undefined) throw new Error("the launch did not start");
  using member = PinnedProcess.open(pid, { access: "lifetime-owner" });
  expect(member?.identity.exited).toBe(false);
  await stopIdentified(identity);
  expect(member?.identity.exited).toBe(true);
  expect([guard.pid, ...pids].filter(isRunning)).toEqual([]);
});

test.skipIf(process.platform !== "win32")("kill-on-close still stops the job when the guard is forcibly killed", async () => {
  const cwd = await scratch();
  const guard = start(cwd, [process.execPath, "-e", `${SCATTER} console.log('ready'); process.stdin.resume()`]);
  const { value } = await guard.stdout.getReader().read();
  expect(new TextDecoder().decode(value).trim()).toBe("ready");
  const pids = await scattered(cwd);
  expect(pids.every(isRunning)).toBe(true);
  guard.kill("SIGKILL");
  await guard.exited;
  const deadline = AbortSignal.timeout(2000);
  await Promise.all(pids.map((pid) => waitForExit(pid, deadline)));
  expect(pids.filter(isRunning)).toEqual([]);
});

async function killDaemon(): Promise<number[]> {
  const cwd = await scratch();
  const program = [process.execPath, "-e", `${SCATTER} console.log(process.pid); require("node:fs").watch(".", () => {})`];
  const command = [process.execPath, join(import.meta.dir, "fixtures/launching-daemon.ts"), ...program];
  const daemon = Bun.spawn(command, { cwd, env: { PATH }, stdout: "pipe", stderr: "inherit" });
  const { value } = await daemon.stdout.getReader().read();
  const pids = [Number(new TextDecoder().decode(value)), ...(await scattered(cwd))];
  expect(pids.every(isRunning)).toBe(true);
  daemon.kill("SIGKILL");
  const deadline = AbortSignal.timeout(2000);
  await Promise.all([daemon.exited, ...pids.map((pid) => waitForExit(pid, deadline))]);
  return pids.filter(isRunning);
}

// Without the guard, about one kill in sixteen left something.
test("nothing is left when the daemon is killed, however often", async () => {
  const left: number[] = [];
  for (let round = 0; round < 25; round += 1)
    left.push(...(await Promise.all([killDaemon(), killDaemon(), killDaemon(), killDaemon()])).flat());
  expect(left).toEqual([]);
}, 60_000);

test("a program gets its arguments, folder, input and environment as they are", async () => {
  const cwd = await scratch();
  const odd = "a 'b' \"c\" $HOME `id` \\n\n; é";
  const print = "console.log(JSON.stringify([process.argv.slice(1), process.cwd(), await Bun.stdin.text(), process.env]))";
  const env = { PATH, NIRVANA_TEST_ENTRY: odd };
  const child = start(cwd, [process.execPath, "-e", print, odd], env);
  child.stdin.write("the input");
  await child.stdin.end();
  const [args, folder, input, received] = JSON.parse(await new Response(child.stdout).text());
  expect([args, folder, input]).toEqual([[odd], cwd, "the input"]);
  expect(received).toMatchObject(env);
  expect(Object.keys(received).filter((name) => /^(?:npm_|BUN_|NODE_CHANNEL_)/u.test(name))).toEqual([]);
  expect(await new Response(child.stderr).text()).toBe("");
});

test("only the program writes to its error output", async () => {
  const cwd = await scratch();
  const child = start(cwd, [process.execPath, "-e", "console.error('refused'); process.exit(3)"], { PATH, HOME: cwd });
  expect(await new Response(child.stderr).text()).toBe("refused\n");
  expect(await child.exited).toBe(3);
});

test("the folder of the program does not configure its launch", async () => {
  const cwd = await scratch();
  await writeFile(join(cwd, "bunfig.toml"), 'preload = ["./preload.ts"]\n');
  await writeFile(join(cwd, "preload.ts"), 'await Bun.write("loaded", "");\n');
  await writeFile(join(cwd, "package.json"), '{ "scripts": { "launch": "bun preload.ts" } }\n');
  await writeFile(join(cwd, ".env"), "FROM_FOLDER=yes\n");
  const printEnv =
    process.platform === "win32"
      ? ["cmd.exe", "/d", "/c", "if defined FROM_FOLDER echo %FROM_FOLDER%"]
      : ["sh", "-c", 'if [ -n "$FROM_FOLDER" ]; then echo "$FROM_FOLDER"; fi'];
  const child = start(cwd, printEnv);
  expect(await new Response(child.stdout).text()).toBe("");
  expect(await child.exited).toBe(0);
  expect(existsSync(join(cwd, "loaded"))).toBe(false);
});
