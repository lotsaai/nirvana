// `bun run demo`: nirvanad and a daemon (`workspaced`) on temp directories with the fake adapter; a task goes in through the
// `nirvana` CLI, the transcript and the resulting branch come out, then everything is stopped and removed.
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { mirrorPath } from "../src/index.ts";
import { prompt } from "./daemon-utils.ts";
import { git, isolateHome, makeUpstream, noGit } from "./helpers.ts";
import { FAKE_ADAPTER_MODULE, WORKER_NAME, startStack, type Stack } from "./stack.ts";

if (noGit) {
  console.error(`demo needs git: ${noGit}`);
  process.exit(1);
}
let home: Awaited<ReturnType<typeof isolateHome>> | undefined;
let stack: Stack | undefined;
let failed = false;
try {
  home = await isolateHome(); // the demo never reads or writes your git/jj configuration
  const upstream = await makeUpstream(home.dir);
  stack = await startStack({
    dir: mkdtempSync(join(tmpdir(), "nirvana-demo-")),
    testAdapter: FAKE_ADAPTER_MODULE,
    home: process.env.HOME,
  });
  console.log(`nirvanad ${stack.url}, worker ${WORKER_NAME} (fake adapter, temp dirs)`);
  const taskId = await stack.createTask({
    title: "demo",
    repo: upstream.bare,
    baseRef: "main",
    prompt: prompt({ events: 3, commit: "hello.txt" }),
  });
  console.log(`task ${taskId} created with \`nirvana task create\``);
  const status = await stack.finished(taskId, 30_000);
  console.log(`task ${status}; transcript (\`nirvana transcript\`):`);
  for (const [n, e] of (await stack.transcript(taskId)).entries()) {
    const text = typeof e.payload === "object" && e.payload && "text" in e.payload ? ` ${String(e.payload.text)}` : "";
    const summary = typeof e.payload === "object" && e.payload && "summary" in e.payload ? ` ${String(e.payload.summary)}` : "";
    console.log(`  ${String(n + 1).padStart(2)} ${e.type}${text}${summary}`);
  }
  const mirror = mirrorPath(join(stack.dataDir, `worker-${WORKER_NAME}`), upstream.bare);
  const branch = `agent/${taskId}`;
  console.log(`branch ${branch} in the daemon's mirror: ${(await git(mirror, "log", "-1", "--format=%h %s", branch)).trim()}`);
  console.log(`  hello.txt: ${(await git(mirror, "show", `${branch}:hello.txt`)).trim()}`);
  failed = status !== "done";
} catch (e) {
  console.error(`demo failed: ${(e as Error).message}`);
  failed = true;
} finally {
  await stack?.stop();
  await home?.restore();
}
console.log(failed ? "demo failed" : "stopped; temp directories removed");
process.exit(failed ? 1 : 0);
