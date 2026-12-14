import { afterAll, afterEach, beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import { existsSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { mirrorPath } from "../src/index.ts";
import { must } from "../src/must.ts";
import { prompt } from "./daemon-utils.ts";
import { git, isolateHome, makeUpstream, noJj, type Upstream } from "./helpers.ts";
import { FAKE_ADAPTER_MODULE, startStack, type Stack } from "./stack.ts";
import { waitFor } from "./utils.ts";

// End to end, offline: the real control plane, the real daemon as a subprocess, the real jj driver on a temp upstream
// and the fake adapter, which writes a file and commits it. The `nirvana` CLI creates the task and reads the transcript.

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

test.skipIf(noJj !== undefined)(
  "CLI create -> daemon claim -> jj workspace -> agent -> transcript; branch has the commit; workspace kept; cleanup removes it",
  async () => {
    const t0 = Date.now();
    const stack: Stack = await startStack({
      dir: mkdtempSync(join(tmpdir(), "nirvana-e2e-")),
      testAdapter: FAKE_ADAPTER_MODULE,
      home: process.env.HOME,
    });
    cleanup.push(() => stack.stop());

    const taskId = await stack.createTask({
      title: "e2e",
      repo: up.bare,
      baseRef: "main",
      prompt: prompt({ events: 3, commit: "agent.txt" }),
    });
    expect(await stack.finished(taskId, 20_000)).toBe("done");

    // the transcript, read through the CLI: the agent's events in order, then the result
    const events = await stack.transcript(taskId);
    expect(events.map((e) => e.seq)).toEqual(events.map((_, i) => i + 1));
    expect(events.filter((e) => e.type === "assistant_text")).toHaveLength(3);
    expect(must(events.at(-1), "the last event")).toMatchObject({ type: "result", payload: { status: "completed" } });
    expect(Date.now() - t0).toBeLessThan(20_000); // create -> claim -> workspace -> agent -> transcript

    // the output is the branch in the daemon's mirror: one commit on the base, with the file
    const mirror = mirrorPath(join(stack.dataDir, "worker-w1"), up.bare);
    const branch = `agent/${taskId}`;
    const commit = await git(mirror, "rev-parse", branch);
    expect(await git(mirror, "rev-parse", `${branch}~1`)).toBe(up.c2);
    expect(await git(mirror, "log", "-1", "--format=%s", branch)).toBe("agent work");
    expect(await git(mirror, "show", `${branch}:agent.txt`)).toBe(`written by ${taskId}`);

    // nothing cleans up: the workspace is still there once the session is closed
    const workspace = join(stack.dataDir, "worker-w1", "ws", taskId);
    await waitFor(() => stack.sessionState(taskId) === "closed", "the session to be closed");
    expect(existsSync(workspace)).toBe(true);

    // an explicit cleanup removes it and keeps the branch
    const removed = await stack.cleanup(taskId);
    expect(removed).toMatchObject({ code: 0 });
    expect(removed.stdout).toContain(workspace);
    expect(existsSync(workspace)).toBe(false);
    expect(await git(mirror, "rev-parse", branch)).toBe(commit);
  },
);
