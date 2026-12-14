import { afterAll, afterEach, beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { mirrorPath } from "../src/index.ts";
import { must } from "../src/must.ts";
import { git, isolateHome, makeUpstream, noJj, type Upstream } from "./helpers.ts";
import { startStack, type Stack, type StackOptions } from "./stack.ts";
import { waitFor } from "./utils.ts";

// The end-to-end flow of e2e.test.ts with the real adapters. Opt in with NIRVANA_INTEGRATION=1 (`bun run test:integration`);
// real models, they cost money. Each runner is skipped, with a warning, when its credentials are missing:
//   Claude: CLAUDE_CODE_OAUTH_TOKEN, or ~/.claude/.credentials.json     Pi: ~/.pi/agent/auth.json (Pi login, openai-codex)

const INTEGRATION = process.env.NIRVANA_INTEGRATION === "1";
const CEILING_MS = 5 * 60_000;
setDefaultTimeout(CEILING_MS + 60_000);

const claudeToken = process.env.CLAUDE_CODE_OAUTH_TOKEN;
const claudeLogin = join(homedir(), ".claude", ".credentials.json");
const piLogin = join(homedir(), ".pi", "agent", "auth.json");
const missing = {
  claude: claudeToken || existsSync(claudeLogin) ? undefined : "set CLAUDE_CODE_OAUTH_TOKEN or log in with `claude`",
  pi: existsSync(piLogin) ? undefined : `log in with the Pi CLI (${piLogin} is missing)`,
};
if (INTEGRATION) {
  for (const [runner, why] of Object.entries(missing)) if (why) console.warn(`workspaced ${runner} end-to-end skipped: ${why}`);
  if (noJj) console.warn(`workspaced real-agent end-to-end skipped: ${noJj}`);
}

const cleanup: (() => void | Promise<void>)[] = [];
afterEach(async () => {
  for (const f of cleanup.splice(0).reverse()) await f();
});

let home: Awaited<ReturnType<typeof isolateHome>>;
let up: Upstream;
beforeAll(async () => {
  if (!INTEGRATION || noJj) return;
  home = await isolateHome();
  up = await makeUpstream(home.dir);
});
afterAll(async () => home?.restore());

const PROMPT =
  "Create one small file named hello.txt in the current directory containing the single line `hello from nirvana`. " +
  "Then commit it with git (`git add hello.txt` and `git commit -m 'add hello.txt'`). " +
  "Change and commit nothing else, and do not push anywhere. When the commit exists, reply with the word done.";

/** A HOME for the agent: a git identity, plus only the login files it needs (symlinked, so a token refresh is kept). */
function agentHome(runner: "claude" | "pi"): string {
  const dir = mkdtempSync(join(tmpdir(), "nirvana-e2e-home-"));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(join(dir, ".gitconfig"), "[user]\n\tname = nirvana e2e\n\temail = e2e@example.invalid\n[commit]\n\tgpgsign = false\n");
  if (runner === "pi") {
    mkdirSync(join(dir, ".pi", "agent"), { recursive: true });
    symlinkSync(piLogin, join(dir, ".pi", "agent", "auth.json"));
  } else if (!claudeToken) {
    mkdirSync(join(dir, ".claude"), { recursive: true });
    symlinkSync(claudeLogin, join(dir, ".claude", ".credentials.json"));
  }
  return dir;
}

async function runFlow(runner: "claude" | "pi", extra: Partial<StackOptions>) {
  const t0 = Date.now();
  const stack: Stack = await startStack({
    dir: mkdtempSync(join(tmpdir(), "nirvana-e2e-real-")),
    home: agentHome(runner),
    runners: [runner],
    ...extra,
  });
  cleanup.push(() => stack.stop());
  const taskId = await stack.createTask({ title: `e2e ${runner}`, repo: up.bare, baseRef: "main", prompt: PROMPT, runner });
  const status = await stack.finished(taskId, CEILING_MS);
  const events = await stack.transcript(taskId);
  expect(status, `daemon log:\n${stack.daemonLog()}\ntranscript tail: ${JSON.stringify(events.slice(-3))}`).toBe("done");
  expect(must(events.at(-1), "the last event")).toMatchObject({ type: "result", payload: { status: "completed" } });

  // the output: only hello.txt differs from the base, and it is committed on agent/<task-id> in the mirror
  const mirror = mirrorPath(join(stack.dataDir, "worker-w1"), up.bare);
  const branch = `agent/${taskId}`;
  expect((await git(mirror, "diff", "--name-only", `${up.c2}..${branch}`)).split("\n")).toEqual(["hello.txt"]);
  expect(await git(mirror, "show", `${branch}:hello.txt`)).toContain("hello from nirvana");
  expect(Number(await git(mirror, "rev-list", "--count", `${up.c2}..${branch}`))).toBeGreaterThanOrEqual(1);
  const workspace = join(stack.dataDir, "worker-w1", "ws", taskId);
  expect(existsSync(workspace)).toBe(true);
  await waitFor(() => stack.sessionState(taskId) === "closed", "the session to be closed");
  expect(await stack.cleanup(taskId)).toMatchObject({ code: 0 });
  expect(existsSync(workspace)).toBe(false);
  console.log(`${runner} end-to-end: ${events.length} events, ${Date.now() - t0} ms`);
}

test.skipIf(!INTEGRATION || noJj !== undefined || missing.claude !== undefined)(
  "real Claude: CLI task -> daemon -> jj workspace -> commit on agent/<task-id>",
  () =>
    runFlow("claude", {
      credentialEnv: ["CLAUDE_CODE_OAUTH_TOKEN"],
      daemonEnv: claudeToken ? { CLAUDE_CODE_OAUTH_TOKEN: claudeToken } : {},
    }),
);

test.skipIf(!INTEGRATION || noJj !== undefined || missing.pi !== undefined)(
  "real Pi (openai-codex): CLI task -> daemon -> jj workspace -> commit on agent/<task-id>",
  () => runFlow("pi", {}),
);
