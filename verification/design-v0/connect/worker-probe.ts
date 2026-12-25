import { equal, ok } from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Database } from "bun:sqlite";
import { treaty } from "@elysiajs/eden";
import type { App } from "../../../packages/nirvanad/src/worker.ts";
import { parseId, type ExecutionId, type JobId, type JobStatus } from "../../../packages/nirvanad/src/features/contract";
import { git, makeUpstream, until } from "./helpers.ts";
import { executionDir, type WorkspacedConfig, workerDbPath, workerDir } from "../../../packages/workspaced/src/lib/config.ts";
import { stopProcesses } from "../../../packages/workspaced/src/features/processes";
import { REQUEST_BODY_LIMIT } from "./worker-limit.ts";
import { storedCheckpoint } from "./checkpoint.ts";
import type { Call, Fault } from "./worker-entry.ts";

export type Mutant = "resume-limit" | "missing-sweep" | "finish-before-checkpoint" | "allow-reused-pid" | "ignore-checkpoint";
const adminHeaders = { authorization: "Bearer replay" };
export const workerEntry = join(import.meta.dir, "worker-entry.ts");

export type Worker = {
  home: string;
  config: WorkspacedConfig;
  start(): void;
  stop(signal?: "SIGTERM" | "SIGKILL"): Promise<void>;
  dispose(): Promise<void>;
  starts(): string[];
  db(readonly?: boolean): Database;
  workspace(id: ExecutionId): string;
  execution(id: ExecutionId): string;
};

export const fault = (url: string, w: Worker, rule: Omit<Fault, "worker">) => command(url, "fault", { ...rule, worker: w.config.name });

export async function command(url: string, name: string, body?: Fault) {
  const r = await fetch(`${url}/${name}`, { method: "POST", body: JSON.stringify(body) });
  equal(r.status, 200, name);
  return r;
}

export async function fixture(url: string, dir: string) {
  const upstream = await makeUpstream(dir, "up", "agent/old");
  await git(upstream.bare, "update-ref", "refs/heads/origin-main", "refs/heads/main");
  const admin = treaty<App>(url, { headers: adminHeaders, parseDate: false });
  const calls = async (): Promise<Call[]> => (await fetch(`${url}/events`)).json();
  const tick = async (seconds: number) => {
    for (let i = 0; i < seconds; i++) await command(url, "tick");
  };
  async function submit(
    prompt: string,
    options: {
      weight?: number;
      priority?: number;
      repo?: string;
      target_branch?: string;
      target_pr?: string;
      required_tags?: { agents: string[] };
    } = {},
  ) {
    const response = await admin.jobs.post({
      title: prompt,
      prompt,
      repo: upstream.bare,
      base_ref: "main",
      ...options,
      idle_timeout: prompt === "hang" ? 1 : 30,
    });
    ok(response.data, JSON.stringify(response.error));
    return response.data.id;
  }
  async function job(id: JobId) {
    const response = await admin.jobs({ id }).get();
    ok(response.data, JSON.stringify(response.error));
    return response.data;
  }
  const state = (id: JobId, status: JobStatus, failureStage: "agent" | "publishing" = "agent") =>
    until(
      async () => {
        const data = await job(id);
        if (data.job.status === status) {
          if (status === "completed" || status === "input_required" || status === "failed" || status === "cancelled") {
            const results = data.executions.filter((execution) => execution.result !== null);
            equal(results.length, 1, "expected exactly one stored execution result");
            const [winner] = results;
            ok(winner && winner.result?.reason === status && winner.lease.release_reason === "finished");
            const reports = (await calls()).filter((c) => c.method === "PUT" && c.path.startsWith(`/executions/${winner.id}/`));
            equal(reports.at(-1)?.path, `/executions/${winner.id}/result`);
            if (status === "failed" && failureStage === "publishing") {
              equal(winner.publication, "publishing", "failed push was never announced or incorrectly confirmed");
              ok(reports.some((c) => c.path.endsWith("/publishing") && c.status === 200));
              ok(!reports.some((c) => c.path.endsWith("/branch-pushed") || c.path.endsWith("/published")));
            } else if (status === "failed" || status === "cancelled") {
              ok(
                !reports.some((c) => c.path.endsWith("/publishing") || c.path.endsWith("/published") || c.path.endsWith("/branch-pushed")),
              );
            }
            if (winner.agent_session_id) await storedCheckpoint(url, winner.id);
          }
          return data;
        }
        if (["completed", "failed", "cancelled", "input_required"].includes(data.job.status))
          throw new Error(`expected ${status}, got ${JSON.stringify(data.executions.at(-1)?.result)}`);
        return undefined;
      },
      `${id} ${status}`,
      16000,
    );
  const heads = async () => (await git(upstream.bare, "for-each-ref", "--format=%(refname:strip=2)", "refs/heads")).split("\n");
  const initial = new Set(await heads());
  // Single-publication fixtures also need to observe pushes before a PR or a report exists.
  async function branch() {
    const created = (await heads()).filter((name) => !initial.has(name));
    ok(created.length <= 1, `unexpected branches: ${created.join(", ")}`);
    return created[0];
  }
  async function tip() {
    const name = await branch();
    return name ? git(upstream.bare, "rev-parse", `refs/heads/${name}`) : "";
  }
  const forgeState = join(dir, "forge.json");
  const prs = (): { url: string; head: string; draft: boolean; body: string; base: string }[] =>
    existsSync(forgeState) ? JSON.parse(readFileSync(forgeState, "utf8")) : [];

  async function worker(
    name: string,
    options: {
      mutant?: Mutant;
      sentinelPid?: number;
      fallback?: boolean;
      timers?: true | number;
      endpoint?: string;
      capacity?: number;
      io?: "diff" | "missing" | "read" | "driver";
    } = {},
  ): Promise<Worker> {
    const home = join(dir, name);
    mkdirSync(home);
    writeFileSync(join(home, ".gitconfig"), "[user]\nname = worker\nemail = worker@example.invalid\n");
    writeFileSync(join(home, ".jjconfig.toml"), '[user]\nname = "worker"\nemail = "worker@example.invalid"\n');
    const path = options.fallback ? home : `${home}:${process.env.PATH}`;
    if (options.fallback)
      for (const tool of ["bun", "git", "setsid", "sleep", "sh", "ssh"]) {
        const from = Bun.which(tool);
        if (from) symlinkSync(from, join(home, tool));
      }
    const forge = join(home, "gt");
    writeFileSync(forge, `#!${process.execPath}\nimport ${JSON.stringify(join(import.meta.dir, "worker-forge.ts"))};\n`);
    chmodSync(forge, 0o700);
    symlinkSync(forgeState, join(home, "prs.json"));
    const response = await admin.workers.post({ host: name });
    ok(response.data, JSON.stringify(response.error));
    const config: WorkspacedConfig & { requestBodyLimit: number } = {
      requestBodyLimit: REQUEST_BODY_LIMIT,
      name,
      token: response.data.token,
      url: options.endpoint ?? url,
      dataDir: home,
      checkoutsDir: join(home, "checkouts"),
      worktreesDir: join(home, "worktrees"),
      capacity: options.capacity ?? 1,
      tags: { os: "linux", arch: "x86_64", agents: ["pi"], type: "host" },
      retry: { retries: 2, retryDelay: 1 },
      credentialEnv: [],
      version: name,
    };
    let child: ReturnType<typeof startChild> | undefined;
    const startChild = () =>
      Bun.spawn(
        [
          process.execPath,
          ...(options.mutant ? ["--preload", join(import.meta.dir, "worker-mutant.ts")] : []),
          join(import.meta.dir, "boot.ts"),
          JSON.stringify(config),
        ],
        {
          env: {
            HOME: home,
            PATH: path,
            ...(options.mutant ? { NIRVANA_WORKER_MUTANT: options.mutant } : {}),
            ...(options.io ? { NIRVANA_PROBE_IO: options.io } : {}),
            ...(options.sentinelPid ? { NIRVANA_SENTINEL_PID: String(options.sentinelPid) } : {}),
            ...(options.timers ? { NIRVANA_WORKER_TIMERS: String(options.timers) } : {}),
          },
          stdin: "ignore",
          stdout: "inherit",
          stderr: "inherit",
        },
      );
    async function stop(signal: "SIGTERM" | "SIGKILL" = "SIGTERM") {
      if (!child) return;
      const timeout = setTimeout(() => child?.kill("SIGKILL"), 1500);
      try {
        if (child.exitCode === null && child.signalCode === null) child.kill(signal);
        await child.exited;
      } finally {
        clearTimeout(timeout);
        child = undefined;
      }
    }
    return {
      home,
      config,
      start() {
        ok(!child);
        child = startChild();
      },
      stop,
      async dispose() {
        await stop();
        const executions = join(workerDir(config), "executions");
        if (existsSync(executions))
          for (const name of readdirSync(executions)) {
            const executionId = parseId<ExecutionId>(name);
            if (executionId) await stopProcesses({ pgid: null, executionId });
          }
      },
      starts: () => (existsSync(join(home, "harness")) ? readFileSync(join(home, "harness"), "utf8").trimEnd().split("\n") : []),
      db: (readonly = true) => new Database(workerDbPath(config), { readonly }),
      workspace: (id: ExecutionId) => join(config.worktreesDir, id),
      execution: (id: ExecutionId) => executionDir(config, id),
    };
  }
  return { url, upstream, admin, calls, tick, submit, state, job, branch, tip, prs, worker };
}
