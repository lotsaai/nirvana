import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isRunning } from "@nirvana/juggler";
import { holdCommand } from "../test/held-command.ts";
import { createPiBashTool } from "./pi.ts";

// The group-bound bash operations keep Pi's timeout and abort behaviour: they end the command's own tree, and never
// signal a process group.

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});
const tmp = () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-shell-"));
  dirs.push(dir);
  return dir;
};
const run = (cwd: string, command: string, timeout?: number, signal?: AbortSignal) =>
  createPiBashTool(cwd, {}).execute("c", { command, ...(timeout ? { timeout } : {}) } as never, signal, undefined, undefined as never);

test("output, exit codes and the allowlisted environment still work", async () => {
  const cwd = tmp();
  const ok = await run(cwd, "echo hello; echo $HOME >/dev/null");
  expect((ok.content[0] as { text: string }).text).toContain("hello");
  const bad = await run(cwd, "echo oops; exit 3");
  expect(bad.isError).toBe(true);
  expect((bad.content[0] as { text: string }).text).toContain("Command exited with code 3");
  process.env.SECRET_FOR_TEST = "should-not-leak";
  const env = await run(cwd, "echo [$SECRET_FOR_TEST]");
  delete process.env.SECRET_FOR_TEST;
  expect((env.content[0] as { text: string }).text).toContain("[]");
});

test("a timeout kills the command's whole tree and reports it", async () => {
  using held = holdCommand();
  await expect(run(tmp(), `${held.command} & wait`, 1)).rejects.toThrow(/timed out after 1 seconds/u);
  await held.started;
  await held.ended;
});

test("an abort kills the command's whole tree and reports it; this process's group is untouched", async () => {
  using held = holdCommand();
  const ac = new AbortController();
  const p = run(tmp(), `${held.command} & wait`, undefined, ac.signal);
  const outcome = p.then(
    () => new Error("resolved"),
    (e: Error) => e,
  );
  await held.started;
  ac.abort();
  expect((await outcome).message).toMatch(/Command aborted/u);
  await held.ended;
  expect(isRunning(process.pid)).toBe(true);
});

test("spec.env reaches the bash tool's commands (the daemon puts its marker of the job execution there)", async () => {
  const cwd = tmp();
  const r = await createPiBashTool(cwd, { NIRVANA_EXECUTION_ID: "execution-abc" }).execute(
    "c",
    { command: "echo [$NIRVANA_EXECUTION_ID]" } as never,
    undefined,
    undefined,
    undefined as never,
  );
  expect((r.content[0] as { text: string }).text).toContain("[execution-abc]");
});

test.skipIf(process.platform === "win32")("a command stays in the process group of this process", async () => {
  const r = await run(tmp(), "ps -o pgid= -p $$");
  const own = Bun.spawnSync(["ps", "-o", "pgid=", "-p", String(process.pid)])
    .stdout.toString()
    .trim();
  expect((r.content[0] as { text: string }).text.trim()).toBe(String(own));
});
