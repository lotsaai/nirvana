import { spawn } from "node:child_process";
import { constants as osConstants } from "node:os";
import { getShellConfig, SHELL_COMMAND_ENV_VAR, type BashOperations } from "@earendil-works/pi-coding-agent";
import { killTree } from "@nirvana/juggler";

/**
 * Pi's own local shell spawns every command `detached: true`: a new process group per command. These operations run the
 * shell in the caller's group instead, which the daemon stops (docs/design/v0.md, "Stopping an agent").
 *
 * Timeout and abort cannot signal that group, so they kill the shell and what is below it. A process that already lost
 * its parent (a background job whose shell exited) cannot be found that way, and is left to the daemon.
 */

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
        let isStopping = false;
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
        const stop = async (reason: string) => {
          if (isStopping) return;
          isStopping = true;
          try {
            if (child.pid) await killTree(child.pid);
            finish(() => reject(new Error(reason)));
          } catch (error) {
            finish(() => reject(error));
          }
        };
        const onAbort = () => void stop("aborted");
        const exited = (code: number | null, sig: NodeJS.Signals | null) => {
          if (isStopping) return;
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
          // The shell may already be gone, with a background job that holds the pipes: this does not wait for them.
          timer = setTimeout(() => void stop(`timeout:${timeout}`), timeout * 1000);
        }
        signal?.addEventListener("abort", onAbort, { once: true });
      }),
  };
}
