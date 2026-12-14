import { spawn } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";
import { constants as osConstants } from "node:os";
import { getShellConfig, SHELL_COMMAND_ENV_VAR, type BashOperations } from "@earendil-works/pi-coding-agent";

/**
 * Pi's own local shell spawns every command `detached: true`: a new process group per command. A session's process
 * group is what the daemon kills before it queues a result (docs/design/v0.md, "one process group per session"), so a
 * tool process in another group would survive that and could still write to the workspace. These operations run the
 * shell in the caller's group instead.
 *
 * Timeout and abort cannot signal a group now (it is the session's own), so they kill the shell's descendants, found
 * through /proc (Linux only, like the rest of the daemon), and the shell. A process that already lost its parent (a
 * background job whose shell exited) cannot be found that way; it stays in the session's group, and the session's
 * quiesce kills it.
 */

/** Pids of every process below `root` (children, grandchildren, ...), not including it. */
export function descendantsOf(root: number): number[] {
  const parent = new Map<number, number[]>();
  for (const e of readdirSync("/proc")) {
    if (!/^\d+$/u.test(e)) continue;
    let stat: string;
    try {
      stat = readFileSync(`/proc/${e}/stat`, "utf8");
    } catch {
      continue;
    }
    const ppid = Number(stat.slice(stat.lastIndexOf(")") + 2).split(" ")[1]);
    const list = parent.get(ppid) ?? [];
    list.push(Number(e));
    parent.set(ppid, list);
  }
  const out: number[] = [];
  const todo = [root];
  for (let next = todo.pop(); next !== undefined; next = todo.pop()) {
    for (const c of parent.get(next) ?? []) {
      out.push(c);
      todo.push(c);
    }
  }
  return out;
}

/** SIGKILL `pid` and everything below it. Never a process group. Repeats once: a fork may land between scan and kill. */
export function killTree(pid: number): void {
  if (!Number.isInteger(pid) || pid <= 1) return;
  for (let round = 0; round < 2; round++) {
    const victims = [...descendantsOf(pid), pid];
    for (const v of victims) {
      try {
        process.kill(v, "SIGKILL");
      } catch {}
    }
  }
}

const IDLE_MS = 100;

export function createGroupBoundBashOperations(shellPath?: string): BashOperations {
  return {
    exec: (command, cwd, { onData, signal, timeout, env }) =>
      new Promise((resolve, reject) => {
        if (signal?.aborted) return reject(new Error("aborted"));
        if (timeout !== undefined && (!Number.isFinite(timeout) || timeout <= 0)) {
          return reject(new Error("Invalid timeout: must be a finite number of seconds"));
        }
        const cfg = getShellConfig(shellPath);
        const transport = cfg.commandTransport ?? "argv";
        const shellEnv = { ...(env ?? process.env) };
        const child = spawn(cfg.shell, transport === "argv" ? [...cfg.args, command] : cfg.args, {
          cwd,
          env: transport === "env" ? { ...shellEnv, [SHELL_COMMAND_ENV_VAR]: command } : shellEnv,
          stdio: [transport === "stdin" ? "pipe" : "ignore", "pipe", "pipe"],
          // detached stays false: the shell and what it starts remain in the session's process group
        });
        if (transport === "stdin") {
          child.stdin?.on("error", () => {});
          child.stdin?.end(command);
        }
        let done = false;
        let timedOut = false;
        let idle: ReturnType<typeof setTimeout> | undefined;
        let timer: ReturnType<typeof setTimeout> | undefined;
        const finish = (fn: () => void) => {
          if (done) return;
          done = true;
          clearTimeout(idle);
          clearTimeout(timer);
          signal?.removeEventListener("abort", onAbort);
          child.stdout?.destroy();
          child.stderr?.destroy();
          fn();
        };
        const stop = () => child.pid && killTree(child.pid);
        const onAbort = () => {
          stop();
          finish(() => reject(new Error("aborted")));
        };
        const exited = (code: number | null, sig: NodeJS.Signals | null) => {
          if (timedOut) return finish(() => reject(new Error(`timeout:${timeout}`)));
          if (signal?.aborted) return onAbort();
          finish(() => resolve({ exitCode: code ?? (sig ? 128 + (osConstants.signals[sig] ?? 0) : 1) }));
        };
        // After the shell exits, a background job may keep the pipes open: wait until they have been quiet for a moment.
        let exitInfo: [number | null, NodeJS.Signals | null] | null = null;
        const armIdle = () => {
          if (!exitInfo) return;
          const [code, sig] = exitInfo;
          clearTimeout(idle);
          idle = setTimeout(() => exited(code, sig), IDLE_MS);
        };
        const data = (d: Buffer) => {
          onData(d);
          armIdle();
        };
        child.stdout?.on("data", data);
        child.stderr?.on("data", data);
        child.once("error", (e) => finish(() => reject(e)));
        child.once("exit", (code, sig) => {
          exitInfo = [code, sig];
          armIdle();
        });
        child.once("close", (code, sig) => exited(code, sig));
        if (timeout !== undefined) {
          timer = setTimeout(() => {
            timedOut = true;
            stop();
            // the shell may already be gone with a background job holding the pipes: do not wait for them
            exited(exitInfo?.[0] ?? null, exitInfo?.[1] ?? null);
          }, timeout * 1000);
        }
        signal?.addEventListener("abort", onAbort, { once: true });
      }),
  };
}
