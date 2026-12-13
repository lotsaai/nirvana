/**
 * M1 spike for the Pi adapter, against the real model (openai-codex/gpt-6.2-sol, credentials from ~/.pi/agent/auth.json).
 *
 *   bun scripts/spike-pi.ts
 *
 * (a) a small real task in a git worktree; (b) SIGKILL the session process mid-run, then resume from the handle in a
 * new process; (c) an ask_owner round trip across two processes. The session always runs in a child `bun` process
 * whose environment is safeEnv() only, so the parent's secrets (CLAUDE_CODE_OAUTH_TOKEN etc.) are absent from it.
 */
import { mkdtempSync, existsSync, readFileSync, rmSync } from "node:fs";
import { readdir, readFile, readlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createWorktreeDriver, run, runChecked, safeEnv, type Workspace } from "../packages/workspace/src/index.ts";
import { PiAdapter } from "../packages/agents/src/pi.ts";
import type { AgentEventEnvelope, ResultEnvelope, ResumeHandle, ResumeInput, SessionSpec } from "../packages/agents/src/types.ts";

interface ChildArgs {
  mode: "start" | "resume";
  spec: SessionSpec;
  ws: Workspace;
  sessionDir: string;
  handle?: ResumeHandle;
  input?: ResumeInput;
}

// ---------------------------------------------------------------- child: one adapter run, JSON lines on stdout
async function child(raw: string) {
  const args = JSON.parse(Buffer.from(raw, "base64").toString("utf8")) as ChildArgs;
  const adapter = new PiAdapter({ sessionDir: args.sessionDir });
  const r =
    args.mode === "start"
      ? adapter.start(args.spec, args.ws)
      : adapter.resume(args.handle!, args.spec, args.ws, args.input);
  for await (const e of r.events) console.log(JSON.stringify({ envelope: e }));
  console.log(JSON.stringify({ result: await r.result() }));
}

// ---------------------------------------------------------------- parent
const TAG = (s: string) => `\n===== ${s} =====`;
const short = (s: string, n = 140) => (s.length > n ? s.slice(0, n) + "…" : s).replace(/\n/g, "⏎");

function show(e: AgentEventEnvelope) {
  const ev = e.event;
  let detail = "";
  switch (ev.type) {
    case "session_started": detail = `${ev.model} session=${ev.handle.sessionId}`; break;
    case "assistant_text": detail = short(ev.text); break;
    case "tool_call": detail = `${ev.name} ${short(JSON.stringify(ev.input))}`; break;
    case "tool_result": detail = `${ev.isError ? "ERR " : ""}${short(ev.output)}`; break;
    case "question": detail = `${ev.questionId} ${short(ev.text)} ${JSON.stringify(ev.options ?? [])}`; break;
    case "usage": detail = `in=${ev.inputTokens} out=${ev.outputTokens} cost=${ev.costUsd ?? "?"}`; break;
    case "error": detail = ev.message; break;
    case "settled": detail = `${ev.status} ${short(ev.summary ?? "")}`; break;
  }
  console.log(`  #${String(e.seq).padStart(2)} ${ev.type.padEnd(15)} ${detail}`);
}

interface ChildOutcome {
  events: AgentEventEnvelope[];
  result?: ResultEnvelope;
  /** True once SIGKILL has actually been sent. */
  killSent: boolean;
  /** The child and its descendants at the moment of the kill. */
  killedTree: Set<number>;
  exitCode: number | null;
  /** The signal that terminated the child, from the OS ("SIGKILL" if our kill is what ended it). */
  exitSignal: string | null;
}

async function runChild(args: ChildArgs, opts: { killAfterToolCallMs?: number } = {}): Promise<ChildOutcome> {
  const env = safeEnv(); // HOME is in the allowlist, so ~/.pi/agent/auth.json is found; nothing else leaks in
  if ("CLAUDE_CODE_OAUTH_TOKEN" in env) throw new Error("spike child env must not carry CLAUDE_CODE_OAUTH_TOKEN");
  const proc = Bun.spawn([process.execPath, import.meta.path, "child", Buffer.from(JSON.stringify(args)).toString("base64")], {
    env, stdout: "pipe", stderr: "inherit", stdin: "ignore",
  });
  const out: ChildOutcome = { events: [], killSent: false, killedTree: new Set(), exitCode: null, exitSignal: null };
  let killScheduled = false;
  const decoder = new TextDecoder();
  let buf = "";
  const handleLine = (line: string) => {
    if (!line.trim()) return;
    let msg: any;
    try { msg = JSON.parse(line); } catch { console.log("  [child stdout]", line); return; }
    if (msg.envelope) {
      out.events.push(msg.envelope);
      show(msg.envelope);
      if (opts.killAfterToolCallMs !== undefined && !killScheduled && msg.envelope.event.type === "tool_call") {
        killScheduled = true;
        setTimeout(async () => {
          out.killedTree = await descendantsOf(proc.pid);
          console.log("  >>> SIGKILL child");
          out.killSent = true;
          proc.kill("SIGKILL");
        }, opts.killAfterToolCallMs);
      }
    } else if (msg.result) out.result = msg.result;
  };
  for await (const chunk of proc.stdout) {
    buf += decoder.decode(chunk, { stream: true });
    let i: number;
    while ((i = buf.indexOf("\n")) >= 0) { handleLine(buf.slice(0, i)); buf = buf.slice(i + 1); }
  }
  handleLine(buf);
  // Reading above continues until the pipe closes, i.e. until the child is gone: output after the kill is not lost.
  out.exitCode = await proc.exited;
  out.exitSignal = proc.signalCode;
  return out;
}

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

const checks: Array<[string, boolean]> = [];
function check(name: string, ok: boolean) {
  checks.push([name, ok]);
  console.log(`  ${ok ? "PASS" : "FAIL"}: ${name}`);
}

async function parent() {
  const tmp = mkdtempSync(join(tmpdir(), "spike-pi-"));
  const repo = join(tmp, "repo");
  const sessionDir = join(tmp, "sessions");
  const driver = createWorktreeDriver({ root: join(tmp, "worktrees") });
  try {
    await runChecked(["git", "init", "-q", "-b", "main", repo], tmp);
    await runChecked(["git", "-C", repo, "config", "user.email", "spike@example.invalid"], tmp);
    await runChecked(["git", "-C", repo, "config", "user.name", "spike"], tmp);
    await Bun.write(join(repo, "README.md"), "# spike\n");
    await runChecked(["git", "-C", repo, "add", "."], tmp);
    await runChecked(["git", "-C", repo, "commit", "-q", "-m", "init"], tmp);
    const mk = (taskId: string) => driver.create({ taskId, repoPath: repo, baseRef: "main" });

    // (a) ------------------------------------------------------------------------------------------
    console.log(TAG("(a) small real task"));
    const wsA = await mk("spike-a");
    const specA: SessionSpec = {
      taskId: "spike-a",
      prompt: "Create hello.ts in the current directory that prints the word hi (console.log). Run it with `bun hello.ts` to confirm. Keep it brief.",
    };
    const a = await runChild({ mode: "start", spec: specA, ws: wsA, sessionDir });
    check("(a) settled completed", a.result?.status === "completed");
    check("(a) hello.ts exists", existsSync(join(wsA.path, "hello.ts")));
    const ran = await run(["bun", "hello.ts"], wsA.path, safeEnv());
    check("(a) bun hello.ts prints hi", ran.stdout.trim() === "hi");
    check("(a) seq strictly increasing 1..n, settled last", a.events.every((e, i) => e.seq === i + 1) && a.events.at(-1)?.event.type === "settled");
    console.log("  usage:", JSON.stringify(a.result?.usage));

    // (b) ------------------------------------------------------------------------------------------
    console.log(TAG("(b) SIGKILL mid-run, resume in a new process"));
    const wsB = await mk("spike-b");
    const specB: SessionSpec = {
      taskId: "spike-b",
      prompt: "First run `sleep 8 && echo warmed` with the bash tool. After it finishes, create a file named done.txt containing exactly the text ok. Then reply with the word finished.",
    };
    const b1 = await runChild({ mode: "start", spec: specB, ws: wsB, sessionDir }, { killAfterToolCallMs: 1500 });
    check("(b) child was killed by SIGKILL (OS-reported) and never settled", b1.killSent && b1.exitSignal === "SIGKILL" && b1.result === undefined && !b1.events.some((e) => e.event.type === "settled"));
    const started = b1.events.find((e) => e.event.type === "session_started")?.event;
    const handle = started && started.type === "session_started" ? started.handle : undefined;
    check("(b) handle captured and session file on disk", !!handle && existsSync(String(handle.sessionFile)));
    const doneB = join(wsB.path, "done.txt");
    check("(b) done.txt absent after the kill, before resume", !existsSync(doneB));
    const reaped = await reapAndVerify(wsB.path, b1.killedTree);
    console.log(`  orphaned: ${reaped.orphaned ? "YES" : "NO"}${reaped.orphaned ? ` ${JSON.stringify(reaped.left)}` : ""}`);
    check("(b) no process of the killed run survives (cwd in worktree or descended from the child)", reaped.survivors.length === 0);
    check("(b) done.txt still absent after cleanup, before resume", !existsSync(doneB));
    if (handle && reaped.survivors.length === 0) {
      console.log("  --- resuming from handle", JSON.stringify(handle));
      const b2 = await runChild({ mode: "resume", spec: specB, ws: wsB, sessionDir, handle });
      check("(b) resumed run completed", b2.result?.status === "completed");
      check("(b) same session id/file", b2.result?.handle.sessionId === handle.sessionId && b2.result?.handle.sessionFile === handle.sessionFile);
      // exact content "ok", allowing a single trailing newline
      const doneText = existsSync(doneB) ? readFileSync(doneB, "utf8") : undefined;
      check("(b) done.txt has exactly the expected content after resume", doneText === "ok" || doneText === "ok\n");
    }

    // (c) ------------------------------------------------------------------------------------------
    console.log(TAG("(c) ask_owner round trip"));
    const wsC = await mk("spike-c");
    const specC: SessionSpec = {
      taskId: "spike-c",
      prompt: "Before doing anything else you MUST call the ask_owner tool to ask which greeting word to use, offering options hi and hello. After the owner answers, write exactly that word into greeting.txt, then reply done.",
    };
    const c1 = await runChild({ mode: "start", spec: specC, ws: wsC, sessionDir });
    check("(c) settled waiting with a question", c1.result?.status === "waiting" && !!c1.result.question);
    const q = c1.result?.question;
    if (q && c1.result) {
      console.log("  --- answering:", q.questionId);
      const c2 = await runChild({
        mode: "resume", spec: specC, ws: wsC, sessionDir, handle: c1.result.handle,
        input: { answer: { questionId: q.questionId, text: "hello" } },
      });
      check("(c) resumed run completed", c2.result?.status === "completed");
      check("(c) greeting.txt contains the answer", existsSync(join(wsC.path, "greeting.txt")) && readFileSync(join(wsC.path, "greeting.txt"), "utf8").trim() === "hello");
    }
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }

  const failed = checks.filter(([, ok]) => !ok);
  console.log(TAG(`${checks.length - failed.length}/${checks.length} checks passed`));
  process.exit(failed.length ? 1 : 0);
}

if (process.argv[2] === "child") await child(process.argv[3]!);
else await parent();
