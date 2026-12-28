import { afterEach, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type HeldProgram, holdProgram } from "../src/lib/held-program.ts";
import { identifyProcess, stopProcesses } from "../src/lib/processes.ts";

const NOBODY = "NIRVANA_TEST_ENTRY=nobody";
const held: HeldProgram[] = [];
const dirs: string[] = [];

afterEach(async () => {
  for (const { leader } of held.splice(0)) Bun.spawnSync(["kill", "-9", "--", `-${leader.pid}`], { stderr: "ignore" });
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
});

async function scratch(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "nirvana-held-"));
  dirs.push(dir);
  return dir;
}

function hold(cwd: string, ...command: readonly string[]): HeldProgram {
  const program = holdProgram(command, { cwd, env: { PATH: process.env.PATH } });
  held.push(program);
  return program;
}

test("a program gets its input and folder, and its leader stays until the group is stopped", async () => {
  const cwd = await scratch();
  const { leader, exited, start } = hold(cwd, "sh", "-c", "pwd; read -r line; echo $line; sleep 60 > /dev/null & exit 3");
  const identity = identifyProcess(leader.pid);
  expect(identity?.group).toBe(leader.pid);
  start();
  leader.stdin.write("the input\n");
  expect(await exited).toEqual({ code: 3, signal: null, error: null });
  expect(leader.exitCode).toBeNull();
  await stopProcesses(NOBODY, identity);
  await leader.exited;
  expect(leader.signalCode).toBe("SIGKILL");
  expect(await leader.stdout.text()).toBe(`${cwd}\nthe input\n`);
});

test("a program does not start before it is told to, and never when its starter has gone", async () => {
  const cwd = await scratch();
  const { leader, exited } = hold(cwd, "touch", "started");
  await Bun.sleep(200);
  expect(leader.exitCode).toBeNull();
  await leader.stdin.end();
  expect(await exited).toEqual({ code: null, signal: null, error: null });
  expect(await leader.exited).toBe(0);
  expect(existsSync(join(cwd, "started"))).toBe(false);
});

test("a program that has ended without reading does not block a write", async () => {
  const { leader, exited, start } = hold(await scratch(), "true");
  start();
  await exited;
  const write = async () => {
    await leader.stdin.write("x".repeat(5 * 1024 ** 2));
    await leader.stdin.flush();
  };
  await expect(write()).rejects.toThrow("EPIPE");
});

test("the leader runs nothing that the folder of the program configures", async () => {
  const cwd = await scratch();
  await writeFile(join(cwd, "bunfig.toml"), 'preload = ["./preload.ts"]\n');
  await writeFile(join(cwd, "preload.ts"), 'await Bun.write("loaded", "");\n');
  await writeFile(join(cwd, ".env"), "FROM_FOLDER=yes\n");
  const { leader, exited, start } = hold(cwd, "sh", "-c", "echo $FROM_FOLDER");
  start();
  expect((await exited).code).toBe(0);
  await stopProcesses(NOBODY, identifyProcess(leader.pid));
  expect(await leader.stdout.text()).toBe("\n");
  expect(existsSync(join(cwd, "loaded"))).toBe(false);
});
