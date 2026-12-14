import { afterAll, afterEach, beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { alive, gone, waitFor } from "./utils.ts";
import { prompt } from "./daemon-utils.ts";
import { isolateHome, makeUpstream, noJj, type Upstream } from "./helpers.ts";
import { FAKE_ADAPTER_MODULE, startStack } from "./stack.ts";

// The test harness itself: its teardown must not leave processes or directories behind.

setDefaultTimeout(60_000);
const cleanup: (() => void | Promise<void>)[] = [];
afterEach(async () => {
  for (const f of cleanup.splice(0).reverse()) await f();
});

let home: Awaited<ReturnType<typeof isolateHome>>;
let up: Upstream;
beforeAll(async () => {
  if (noJj) return;
  home = await isolateHome();
  up = await makeUpstream(home.dir);
});
afterAll(async () => home?.restore());

test("a control plane that never prints its URL hits the startup deadline and is torn down", async () => {
  const dir = mkdtempSync(join(tmpdir(), "nirvana-stack-stall-"));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  const stub = join(dir, "stub.ts");
  writeFileSync(
    stub,
    `import { writeFileSync } from "node:fs";\nwriteFileSync(${JSON.stringify(join(dir, "pid"))}, String(process.pid));\nawait new Promise(() => {});\n`,
  );
  const t0 = Date.now();
  await expect(startStack({ dir: join(dir, "stack"), controlPlaneMain: stub, startupMs: 300 })).rejects.toThrow(/timed out after 300 ms/u);
  expect(Date.now() - t0).toBeLessThan(5000);
  const pid = Number(readFileSync(join(dir, "pid"), "utf8"));
  await gone(pid);
  expect(existsSync(join(dir, "stack"))).toBe(false);
});

test.skipIf(noJj !== undefined)(
  "stop() ends detached tool commands that left the session's process group, not only the group",
  async () => {
    const dir = mkdtempSync(join(tmpdir(), "nirvana-stack-escape-"));
    const stack = await startStack({ dir: join(dir, "stack"), testAdapter: FAKE_ADAPTER_MODULE, home: process.env.HOME });
    const pidsFile = join(dir, "escape.pids");
    let pids: number[] = [];
    cleanup.push(() => {
      for (const p of pids) if (alive(p)) process.kill(p, "SIGKILL");
      rmSync(dir, { recursive: true, force: true });
    });
    // the agent hangs after starting a `setsid` sleep and a double-forked orphan (new session, outside the group)
    const taskId = await stack.createTask({
      title: "escape",
      repo: up.bare,
      baseRef: "main",
      prompt: prompt({ events: 1, mode: "hang", escape: pidsFile }),
    });
    pids = await waitFor(() => {
      const p = existsSync(pidsFile) ? readFileSync(pidsFile, "utf8").trim().split("\n").map(Number) : [];
      return p.length === 2 && p.every(alive) ? p : null;
    }, `the escaped processes of task ${taskId} to run`);
    await stack.stop();
    for (const p of pids) await gone(p);
  },
);
