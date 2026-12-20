import { mkdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { Database } from "bun:sqlite";
import type { Json } from "@nirvana/protocol";
import { must } from "../src/must.ts";
import { reapAndRemove } from "./daemon-utils.ts";
import { waitFor } from "./utils.ts";

// A whole nirvana on temp directories, as separate processes: nirvanad (`main.ts`), one daemon (`workspaced`)
// and the `nirvana` CLI, talking over loopback. Used by the end-to-end test and by `bun run demo`.

const ROOT = join(import.meta.dir, "../../..");
const CP_MAIN = join(ROOT, "packages/nirvanad/src/main.ts");
const CLI = join(ROOT, "packages/nirvanad/src/cli.ts");
const WORKSPACED = join(ROOT, "packages/workspaced/src/main.ts");
export const FAKE_ADAPTER_MODULE = `${join(import.meta.dir, "fake-adapter.ts")}#default`;
export const WORKER_NAME = "w1";

export type StackOptions = {
  /** Everything lives under this directory (control.db, the daemon's data); `stop` removes it. */
  dir: string;
  /** `NIRVANA_TEST_ADAPTER` for the daemon: the fake adapter. Omit to run the real Claude/Pi adapters. */
  testAdapter?: string;
  /** The `HOME` of every process (default: the caller's). */
  home?: string;
  /** Extra daemon environment, e.g. a credential; name it in `credentialEnv` so the session child gets it. */
  daemonEnv?: Record<string, string>;
  credentialEnv?: string[];
  runners?: ("claude" | "pi")[];
  /** How long the control plane may take to print its URL (default 20 s). */
  startupMs?: number;
  /** Tests only: run this script instead of the control plane's `main.ts`. */
  controlPlaneMain?: string;
};

export type Run = { code: number; stdout: string; stderr: string };
type Line = { [key: string]: Json | undefined };

async function exec(argv: string[], env: Record<string, string>): Promise<Run> {
  const proc = Bun.spawn(argv, { env, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
  const [stdout, stderr, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
  return { code, stdout, stderr };
}

/** Read the control plane's one `listening <url>` line; a stalled start hits the deadline (a real timer), an early exit is reported. */
async function controlPlaneUrl(
  stdout: ReadableStream<Uint8Array>,
  exited: Promise<number>,
  ms: number,
  stderr: () => string,
): Promise<string> {
  const reader = stdout.getReader();
  const deadline = Date.now() + ms;
  let seen = "";
  try {
    for (;;) {
      const url = /listening (ws:\/\/\S+)\n/u.exec(seen)?.[1];
      if (url) return url;
      const left = deadline - Date.now();
      let timer: ReturnType<typeof setTimeout> | undefined;
      const next = await Promise.race([
        reader.read(),
        exited.then(() => "exited" as const),
        new Promise<"timeout">((r) => (timer = setTimeout(() => r("timeout"), Math.max(left, 0)))),
      ]).finally(() => clearTimeout(timer));
      if (next === "timeout") throw new Error(`timed out after ${ms} ms waiting for the control plane to listen`);
      if (next === "exited") throw new Error(`the control plane exited early: ${stderr()}`);
      if (next.done) throw new Error(`the control plane closed its output early: ${stderr()}`);
      seen += new TextDecoder().decode(next.value);
    }
  } finally {
    reader.releaseLock();
  }
}

export async function startStack(o: StackOptions) {
  mkdirSync(o.dir, { recursive: true });
  const base = { PATH: must(process.env.PATH, "process.env.PATH"), HOME: o.home ?? must(process.env.HOME, "process.env.HOME") };
  const adminToken = crypto.randomUUID() + crypto.randomUUID();
  const dataDir = join(o.dir, "data");
  mkdirSync(dataDir, { recursive: true });
  // workspaced's state: $XDG_DATA_HOME/nirvana
  const xdgData = join(o.dir, "xdg");
  const workerData = join(xdgData, "nirvana");

  // the control plane: port 0, its URL is the one line it prints
  const cp = Bun.spawn([process.execPath, o.controlPlaneMain ?? CP_MAIN], {
    env: { ...base, NIRVANA_ADMIN_TOKEN: adminToken, NIRVANA_DATA_DIR: dataDir, NIRVANA_PORT: "0" },
    stdin: "ignore",
    stdout: "pipe",
    stderr: Bun.file(join(o.dir, "nirvanad.err")),
  });
  let daemon: ReturnType<typeof Bun.spawn> | undefined;
  const stop = async () => {
    for (const p of [daemon, cp]) {
      if (!p || p.exitCode !== null) continue;
      p.kill("SIGTERM");
      const t = setTimeout(() => p.kill("SIGKILL"), 5000);
      await p.exited;
      clearTimeout(t);
    }
    await reapAndRemove(workerData); // session children still running are killed with their groups
    rmSync(o.dir, { recursive: true, force: true });
  };
  try {
    const url = await controlPlaneUrl(cp.stdout, cp.exited, o.startupMs ?? 20_000, () => readFileSync(join(o.dir, "nirvanad.err"), "utf8"));

    const cli = (args: string[]) => exec([process.execPath, CLI, ...args], { ...base, NIRVANA_URL: url, NIRVANA_ADMIN_TOKEN: adminToken });
    const json = async (args: string[]): Promise<Line> => {
      const r = await cli(args);
      if (r.code !== 0) throw new Error(`nirvana ${args.join(" ")} exited ${r.code}: ${r.stdout}${r.stderr}`);
      return JSON.parse(must(r.stdout.trim().split("\n")[0], "a CLI output line"));
    };

    const runners = o.runners ?? ["claude"];
    const added = await json(["worker", "add", ...runners.flatMap((r) => ["--runner", r])]);
    const workerEnv = {
      ...base,
      NIRVANA_WORKER_NAME: WORKER_NAME,
      XDG_DATA_HOME: xdgData,
    };
    daemon = Bun.spawn([process.execPath, WORKSPACED], {
      env: {
        ...workerEnv,
        NIRVANA_WORKER_TOKEN: added.token as string,
        NIRVANA_CP_URL: url,
        NIRVANA_WORKER_RUNNERS: runners.join(","),
        ...(o.credentialEnv ? { NIRVANA_CREDENTIAL_ENV: o.credentialEnv.join(",") } : {}),
        ...(o.testAdapter ? { NIRVANA_TEST_ADAPTER: o.testAdapter } : {}),
        ...o.daemonEnv,
      },
      stdin: "ignore",
      stdout: Bun.file(join(o.dir, "daemon.out")),
      stderr: Bun.file(join(o.dir, "daemon.err")),
    });
    const daemonLog = () => {
      try {
        return readFileSync(join(o.dir, "daemon.err"), "utf8").slice(-2000);
      } catch {
        return "";
      }
    };

    const status = async (taskId: string) => ((await json(["task", "get", taskId])).task as { status: string }).status;
    return {
      dir: o.dir,
      dataDir,
      url,
      cli,
      /** `nirvana task create`: the new task's id. */
      async createTask(t: { title: string; prompt: string; repo: string; baseRef?: string; runner?: string }): Promise<string> {
        const r = await json([
          "task",
          "create",
          "--title",
          t.title,
          "--prompt",
          t.prompt,
          "--repo",
          t.repo,
          ...(t.baseRef ? ["--base-ref", t.baseRef] : []),
          ...(t.runner ? ["--runner", t.runner] : []),
        ]);
        return r.id as string;
      },
      status,
      /** Wait (observed state) until the task is `done` or `failed`; returns the final status. */
      async finished(taskId: string, ceilingMs: number): Promise<string> {
        let last = "";
        try {
          return await waitFor(
            async () => {
              last = await status(taskId);
              return last === "done" || last === "failed" || last === "cancelled" ? last : null;
            },
            "the task to finish",
            ceilingMs,
          );
        } catch (e) {
          throw new Error(`${(e as Error).message} (task is ${last}); daemon log tail:\n${daemonLog()}`);
        }
      },
      /** `nirvana transcript <task-id>`: every event of the task's session, in order. */
      async transcript(taskId: string): Promise<{ id: string; type: string; payload: Json }[]> {
        const r = await cli(["transcript", taskId]);
        if (r.code !== 0) throw new Error(`nirvana transcript exited ${r.code}: ${r.stdout}${r.stderr}`);
        return r.stdout
          .trim()
          .split("\n")
          .flatMap((l) => (JSON.parse(l) as { events: { id: string; type: string; payload: Json }[] }).events);
      },
      /** The daemon's local state of the task's session (read-only look at worker.db), or null before it exists. */
      sessionState(taskId: string): string | null {
        const db = new Database(join(workerData, `worker-${WORKER_NAME}`, "worker.db"), { readonly: true });
        try {
          return (db.query("select state from sessions where task_id = ?").get(taskId) as { state: string } | null)?.state ?? null;
        } finally {
          db.close();
        }
      },
      /** The daemon's bare mirrors (`agent/<task-id>` lives there) and per-task workspaces, under `$HOME/nirvana`. */
      checkoutsDir: join(base.HOME, "nirvana", "checkouts", WORKER_NAME),
      worktreesDir: join(base.HOME, "nirvana", "worktrees"),
      /** `workspaced cleanup <task-id>` against this daemon's data directory. */
      cleanup: (taskId: string): Promise<Run> => exec([process.execPath, WORKSPACED, "cleanup", taskId], workerEnv),
      daemonLog,
      stop,
    };
  } catch (e) {
    await stop();
    throw e;
  }
}
export type Stack = Awaited<ReturnType<typeof startStack>>;
