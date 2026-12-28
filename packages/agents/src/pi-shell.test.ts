import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createPiBashTool } from "./pi.ts";

// The group-bound bash operations keep Pi's timeout and abort behaviour: they end the command's own tree (found through
// /proc) and never signal a process group.

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});
const tmp = () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-shell-"));
  dirs.push(dir);
  return dir;
};
const isAlive = (pid: number) => {
  try {
    return !(readFileSync(`/proc/${pid}/stat`, "utf8").split(") ")[1] ?? "").startsWith("Z");
  } catch {
    return false;
  }
};
const until = async (fn: () => boolean) => {
  for (const end = Date.now() + 10_000; !fn();) {
    if (Date.now() > end) throw new Error("timed out");
    await Bun.sleep(5);
  }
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
  const cwd = tmp();
  const pidFile = join(cwd, "pid");
  await expect(run(cwd, `sleep 600 & echo $! > ${pidFile}; wait`, 1)).rejects.toThrow(/timed out after 1 seconds/u);
  const pid = Number(readFileSync(pidFile, "utf8").trim());
  await until(() => !isAlive(pid));
});

test("an abort kills the command's whole tree and reports it; this process's group is untouched", async () => {
  const cwd = tmp();
  const pidFile = join(cwd, "pid");
  const ac = new AbortController();
  const p = run(cwd, `sleep 600 & echo $! > ${pidFile}; wait`, undefined, ac.signal);
  const outcome = p.then(
    () => new Error("resolved"),
    (e: Error) => e,
  );
  await until(() => existsSync(pidFile) && readFileSync(pidFile, "utf8").trim() !== "");
  ac.abort();
  expect((await outcome).message).toMatch(/Command aborted/u);
  await until(() => !isAlive(Number(readFileSync(pidFile, "utf8").trim())));
  expect(isAlive(process.pid)).toBe(true);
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

test("a command stays in the process group of this process, where the daemon can stop it", async () => {
  const r = await run(tmp(), "cut -d' ' -f5 /proc/$$/stat");
  const own = readFileSync("/proc/self/stat", "utf8").split(") ")[1]?.split(" ")[2];
  expect((r.content[0] as { text: string }).text.trim()).toBe(String(own));
});
