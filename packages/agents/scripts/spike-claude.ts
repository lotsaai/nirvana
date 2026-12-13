/**
 * Real-model spike for the Claude adapter (costs a few cents). Run from the repo root:
 *   bun packages/agents/scripts/spike-claude.ts
 * Uses CLAUDE_CODE_OAUTH_TOKEN if set (never printed), else the machine's own Claude login.
 * Model: SPIKE_MODEL (default claude-haiku-4-5).
 *
 * (a) small task; (b) SIGKILL a child mid-run, look for an orphaned `claude`, resume in a new process;
 * (c) question round trip through the adapter (streaming input); (d) total usage.
 */
import { mkdtemp, readdir, readFile, readlink, rm, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createWorktreeDriver, run as sh, safeEnv, type Workspace } from "@nirvana/workspace";
import { createClaudeAdapter } from "../src/claude.ts";
import type { AgentEventEnvelope, AgentRun, ResultEnvelope, ResumeHandle } from "../src/types.ts";

const MODEL = process.env.SPIKE_MODEL ?? "claude-haiku-4-5";
const adapter = createClaudeAdapter({ model: MODEL, stderr: (d) => { if (process.env.SPIKE_STDERR) process.stderr.write(`[claude stderr] ${d}`); } });

const short = (v: unknown, n = 160) => { const s = typeof v === "string" ? v : JSON.stringify(v); return s.length > n ? s.slice(0, n) + "…" : s; };
function show(tag: string, e: AgentEventEnvelope) {
  console.log(`  [${tag}] #${e.seq} ${e.event.type} ${short(e.event.type === "session_started" ? { sessionId: e.event.handle.sessionId, model: e.event.model } : { ...e.event, type: undefined })}`);
}

// ---- child mode: `bun spike-claude.ts child <start|resume> <ws.json> <handle.json> <prompt>`
async function child() {
  const [, , , mode, wsFile, handleFile, prompt] = process.argv as string[];
  const ws: Workspace = JSON.parse(await readFile(wsFile!, "utf8"));
  const spec = { taskId: ws.taskId, prompt: prompt! };
  const handle: ResumeHandle | undefined = mode === "resume" ? JSON.parse(await readFile(handleFile!, "utf8")) : undefined;
  const r = handle ? adapter.resume(handle, spec, ws, { prompt: prompt! }) : adapter.start(spec, ws);
  for await (const e of r.events) {
    if (e.event.type === "session_started") await writeFile(handleFile!, JSON.stringify(e.event.handle));
    console.log("EV " + JSON.stringify(e)); // parent reads these lines
  }
  const res = await r.result();
  console.log("RESULT " + JSON.stringify(res));
  process.exit(0);
}
if (process.argv[2] === "child") { await child(); process.exit(0); }

// ---- helpers
const totals = { inputTokens: 0, outputTokens: 0, costUsd: 0 };
function addUsage(r: ResultEnvelope) {
  totals.inputTokens += r.usage.inputTokens; totals.outputTokens += r.usage.outputTokens; totals.costUsd += r.usage.costUsd ?? 0;
}
async function drive(tag: string, r: AgentRun) {
  for await (const e of r.events) show(tag, e);
  const res = await r.result();
  addUsage(res);
  console.log(`  [${tag}] RESULT status=${res.status} summary=${short(res.summary)} usage=${JSON.stringify(res.usage)}`);
  return res;
}
const check = (label: string, ok: boolean) => { console.log(`  ${ok ? "PASS" : "FAIL"}: ${label}`); if (!ok) process.exitCode = 1; };

/** Pids (other than ours) that are alive and either have their cwd inside `dir` or are in `known` (the killed child and its descendants). */
async function liveProcs(dir: string, known: Set<number>) {
  const found: { pid: number; cmd: string }[] = [];
  for (const p of await readdir("/proc")) {
    if (!/^\d+$/.test(p) || +p === process.pid) continue;
    try {
      let inside = known.has(+p);
      if (!inside) {
        const cwd = await readlink(`/proc/${p}/cwd`);
        inside = cwd === dir || cwd.startsWith(dir + "/");
      }
      if (!inside) continue;
      const stat = await readFile(`/proc/${p}/stat`, "utf8");
      if (stat.slice(stat.lastIndexOf(")") + 2, stat.lastIndexOf(")") + 3) === "Z") continue; // zombie: already dead
      const cmd = (await readFile(`/proc/${p}/cmdline`, "utf8")).replace(/\0/g, " ").trim();
      found.push({ pid: +p, cmd: cmd.slice(0, 100) });
    } catch { /* gone or not ours */ }
  }
  return found;
}

/** `root` and all its descendants right now (call before killing root: afterwards orphans are reparented). */
async function descendantsOf(root: number): Promise<Set<number>> {
  const parent = new Map<number, number>();
  for (const p of await readdir("/proc")) {
    if (!/^\d+$/.test(p)) continue;
    try {
      const stat = await readFile(`/proc/${p}/stat`, "utf8");
      parent.set(+p, +stat.slice(stat.lastIndexOf(")") + 2).split(" ")[1]!);
    } catch { /* gone */ }
  }
  const out = new Set([root]);
  for (let grew = true; grew; ) {
    grew = false;
    for (const [pid, ppid] of parent) if (out.has(ppid) && !out.has(pid)) { out.add(pid); grew = true; }
  }
  return out;
}

/**
 * Prove the killed run is really gone before resuming: kill everything left (cwd in the worktree, or descended
 * from the killed child), re-scan, and return the survivors. `orphaned` says whether anything was left to kill.
 */
async function reapAndVerify(dir: string, known: Set<number>) {
  await Bun.sleep(1500);
  const left = await liveProcs(dir, known);
  for (const o of left) { try { process.kill(o.pid, "SIGKILL"); } catch { /* gone */ } }
  if (left.length) await Bun.sleep(500);
  const survivors = await liveProcs(dir, known);
  return { orphaned: left.length > 0, left, survivors };
}

// ---- setup
const root = await mkdtemp(join(tmpdir(), "spike-claude-"));
const repo = join(root, "repo");
const gitEnv = safeEnv({ GIT_AUTHOR_NAME: "spike", GIT_AUTHOR_EMAIL: "s@x", GIT_COMMITTER_NAME: "spike", GIT_COMMITTER_EMAIL: "s@x" });
await sh(["git", "init", "-q", "-b", "main", repo], root, gitEnv);
await writeFile(join(repo, "README.md"), "spike\n");
await sh(["git", "add", "."], repo, gitEnv);
await sh(["git", "commit", "-qm", "init"], repo, gitEnv);
const driver = createWorktreeDriver({ root: join(root, "wt") });
const mk = (taskId: string) => driver.create({ taskId, repoPath: repo, baseRef: "main" });
console.log(`model=${MODEL} token_in_env=${!!process.env.CLAUDE_CODE_OAUTH_TOKEN} root=${root}`);

try {
  // (a)
  console.log("\n== (a) small task");
  const wsA = await mk("spike-a");
  const a = await drive("a", adapter.start({ taskId: "spike-a", prompt: "Create hello.ts that prints hi, then run it with `bun hello.ts`. Be brief." }, wsA));
  check("completed", a.status === "completed");
  check("hello.ts exists", existsSync(join(wsA.path, "hello.ts")));
  if (a.status !== "completed") throw new Error(`(a) did not complete (${a.summary}); not running the later stages`);

  // (b)
  console.log("\n== (b) kill and resume");
  const wsB = await mk("spike-b");
  const wsFile = join(root, "wsB.json"), handleFile = join(root, "handleB.json");
  await writeFile(wsFile, JSON.stringify(wsB));
  const task = "First run `sleep 25` with the Bash tool. After it finishes, create done.txt containing exactly: ok";
  const proc = Bun.spawn(["bun", import.meta.path, "child", "start", wsFile, handleFile, task], { stdout: "pipe", stderr: "inherit", env: process.env });
  const decoder = new TextDecoder();
  // Keep reading the child's output until its pipe closes, even after the kill: a settled event or a RESULT line
  // arriving late would show the run was not actually interrupted.
  let killedTree = new Set<number>();
  let buf = "", sawCall = false, killed = false, childSettled = false, childResult = false;
  const doneFile = join(wsB.path, "done.txt");
  const reader = (async () => {
    for await (const chunk of proc.stdout) {
      buf += decoder.decode(chunk, { stream: true });
      let nl: number;
      while ((nl = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, nl); buf = buf.slice(nl + 1);
        if (line.startsWith("RESULT ")) childResult = true;
        if (!line.startsWith("EV ")) continue;
        const e: AgentEventEnvelope = JSON.parse(line.slice(3));
        show("b-child", e);
        if (e.event.type === "settled") childSettled = true;
        if (e.event.type === "tool_call" && !sawCall) {
          sawCall = true;
          void (async () => {
            await Bun.sleep(1500); // let the tool actually start
            console.log(`  processes with cwd in worktree before kill: ${JSON.stringify(await liveProcs(wsB.path, new Set()))}`);
            killedTree = await descendantsOf(proc.pid);
            console.log(`  >>> SIGKILL child ${proc.pid}`);
            killed = true;
            proc.kill("SIGKILL");
          })();
        }
      }
    }
  })();
  await reader;
  await proc.exited;
  check("saw a tool_call before kill", sawCall);
  check("child was killed by SIGKILL (OS-reported) and never settled", killed && proc.signalCode === "SIGKILL" && !childSettled && !childResult);
  check("done.txt absent after the kill, before resume", !existsSync(doneFile));
  const reaped = await reapAndVerify(wsB.path, killedTree);
  console.log(`  orphaned: ${reaped.orphaned ? "YES" : "NO"}${reaped.orphaned ? ` ${JSON.stringify(reaped.left)}` : ""}`);
  check("no process of the killed run survives (cwd in worktree or descended from the child)", reaped.survivors.length === 0);
  if (reaped.survivors.length) throw new Error(`survivors of the killed run, not resuming: ${JSON.stringify(reaped.survivors)}`);
  check("done.txt still absent after cleanup, before resume", !existsSync(doneFile));

  const handle: ResumeHandle = JSON.parse(await readFile(handleFile, "utf8"));
  console.log(`  saved handle: ${JSON.stringify(handle)}`);
  const proc2 = Bun.spawn(["bun", import.meta.path, "child", "resume", wsFile, handleFile, "You were interrupted. Continue the task; skip the sleep if already done."], { stdout: "pipe", stderr: "inherit", env: process.env });
  let resB: ResultEnvelope | undefined;
  let buf2 = "";
  for await (const chunk of proc2.stdout) buf2 += decoder.decode(chunk);
  for (const line of buf2.split("\n")) {
    if (line.startsWith("EV ")) show("b-resume", JSON.parse(line.slice(3)));
    else if (line.startsWith("RESULT ")) resB = JSON.parse(line.slice(7));
  }
  await proc2.exited;
  if (resB) { addUsage(resB); console.log(`  [b-resume] RESULT status=${resB.status} summary=${short(resB.summary)} usage=${JSON.stringify(resB.usage)}`); }
  check("resume completed", resB?.status === "completed");
  check("same session id", resB?.handle.sessionId === handle.sessionId);
  const doneText = existsSync(doneFile) ? await readFile(doneFile, "utf8") : undefined;
  check("done.txt has exactly the expected content after resume (\"ok\", one trailing newline allowed)", doneText === "ok" || doneText === "ok\n");

  // (c)
  console.log("\n== (c) question round trip");
  const wsC = await mk("spike-c");
  const c1 = await drive("c1", adapter.start({
    taskId: "spike-c",
    prompt: "Before doing anything else, use the AskUserQuestion tool (as your only tool call) to ask me which color to use, with options Red and Blue. Then create color.txt containing the chosen color.",
  }, wsC));
  check("waiting with a question", c1.status === "waiting" && !!c1.question);
  if (c1.question) {
    const c2 = await drive("c2", adapter.resume(c1.handle, { taskId: "spike-c", prompt: "" }, wsC, { answer: { questionId: c1.question.questionId, text: "Blue" } }));
    check("completed after answer", c2.status === "completed");
    const f = join(wsC.path, "color.txt");
    const content = existsSync(f) ? (await readFile(f, "utf8")).trim() : "";
    console.log(`  color.txt = ${JSON.stringify(content)}`);
    check("answer took effect (Blue)", /blue/i.test(content));
  }

  // (d)
  console.log("\n== (d) usage (sum of settled results; the killed run's usage is not reported)");
  console.log(`  inputTokens=${totals.inputTokens} outputTokens=${totals.outputTokens} costUsd=${totals.costUsd.toFixed(4)}`);
} finally {
  if (!process.env.SPIKE_KEEP) await rm(root, { recursive: true, force: true });
  else console.log(`kept ${root}`);
}
