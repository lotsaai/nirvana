import { afterEach, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { identifyProcess, stopProcesses } from "../src/lib/processes.ts";

const NOBODY = "NIRVANA_TEST_ENTRY=nobody";
const started: Bun.Subprocess[] = [];
const groups: number[] = [];

afterEach(() => {
  for (const child of started.splice(0)) child.kill("SIGKILL");
  for (const group of groups.splice(0)) Bun.spawnSync(["kill", "-9", "--", `-${group}`], { stderr: "ignore" });
});

function lead(command: readonly string[]) {
  const child = Bun.spawn([...command], { env: { PATH: process.env.PATH }, detached: true, stdout: "pipe" });
  started.push(child);
  groups.push(child.pid);
  const identity = identifyProcess(child.pid);
  if (!identity) throw new Error("the process was not identified");
  return { child, identity };
}

test("a process id that belongs to another process now is not signalled", async () => {
  const { child, identity } = lead(["sleep", "60"]);
  await stopProcesses(NOBODY, { ...identity, start: identity.start.replace(/\d+$/u, "1") });
  expect([child.exitCode, child.signalCode]).toEqual([null, null]);

  await stopProcesses(NOBODY, identity);
  await child.exited;
  expect(child.signalCode).toBe("SIGTERM");
});

test("a group from before the machine was started again is not signalled", async () => {
  const { child, identity } = lead(["sh", "-c", "sleep 60 > /dev/null & echo $!"]);
  const left = Number(await new Response(child.stdout).text());
  await child.exited;
  await stopProcesses(NOBODY, { ...identity, start: identity.start.replace(/^\S+/u, "another-boot") });
  expect(existsSync(`/proc/${left}`)).toBe(true);

  // This process has watched the group since it started.
  await stopProcesses(NOBODY, identity, child);
  expect(existsSync(`/proc/${left}`)).toBe(false);
});

test("a group whose id was used again is not signalled, also when its new leader has ended", async () => {
  const { child, identity } = lead(["sh", "-c", "sleep 60 > /dev/null & echo $!"]);
  const left = Number(await new Response(child.stdout).text());
  await child.exited;
  // The recorded leader had the same id, in the same boot.
  await stopProcesses(NOBODY, { ...identity, start: identity.start.replace(/\d+$/u, "1") });
  expect(existsSync(`/proc/${left}`)).toBe(true);
});

test("a group whose leader has ended is known by a process that names the execution", async () => {
  const entry = `NIRVANA_TEST_ENTRY=${crypto.randomUUID()}`;
  const { child, identity } = lead(["sh", "-c", `sleep 60 > /dev/null & echo $!; env '${entry}' sleep 60 > /dev/null & echo $!`]);
  const left = (await new Response(child.stdout).text()).trim().split("\n");
  await child.exited;
  expect(left).toHaveLength(2);
  // Its environment is there when it runs its own program.
  while (!readFileSync(`/proc/${left[1]}/environ`, "utf8").includes(entry)) await Bun.sleep(5);
  await stopProcesses(entry, identity);
  expect(left.filter((pid) => existsSync(`/proc/${pid}`))).toEqual([]);
});

test("what ignores SIGTERM is killed also when the leader of its group has followed it", async () => {
  const stubborn = "trap '' TERM; echo $$; while :; do sleep 0.1; done";
  const { child, identity } = lead(["sh", "-c", `sh -c "${stubborn.replaceAll("$", "\\$")}" & exec sleep 60`]);
  const { value } = await child.stdout.getReader().read();
  const left = Number(new TextDecoder().decode(value));
  await stopProcesses(NOBODY, identity);
  expect(child.signalCode ?? (await child.exited.then(() => child.signalCode))).toBe("SIGTERM");
  expect(existsSync(`/proc/${left}`)).toBe(false);
});

test("a group that ignores SIGTERM is killed", async () => {
  const { child, identity } = lead(["sh", "-c", "trap '' TERM; echo ready; while :; do sleep 0.1; done"]);
  await child.stdout.getReader().read();
  await stopProcesses(NOBODY, identity);
  await child.exited;
  expect(child.signalCode).toBe("SIGKILL");
});
