import { existsSync, mkdirSync, readdirSync, rmSync } from "node:fs";
import { basename, join } from "node:path";
import type { Workspace } from "@nirvana/workspace";
import {
  createDaemon,
  leaderStatus,
  quiesceSession,
  readChildIdentity,
  type DaemonOptions,
  type SupervisorOptions,
  type WorkspacedConfig,
} from "../src/index.ts";
import type { FakeConfig } from "./fake-adapter.ts";
import { FAST, testConfig } from "./utils.ts";
import type { Timing } from "../src/index.ts";

export const FAKE_ADAPTER = { module: join(import.meta.dir, "fake-adapter.ts"), export: "default" };
/** The fake adapter's behaviour is the task prompt. */
export const prompt = (c: FakeConfig) => JSON.stringify(c);

export type FakeWorkspaces = ReturnType<typeof fakeWorkspaces>;
/** A workspace manager that makes a plain directory and records its calls: for tests that are not about git. */
export function fakeWorkspaces(root: string) {
  const calls: string[] = [];
  const impl = {
    calls,
    failCreate: 0,
    checkpointError: null as string | null,
    /** When set, `create` makes its directory only after this promise resolves (the test decides when). */
    gate: null as Promise<void> | null,
    async create(i: { taskId: string; repo: string; baseRef: string; recover?: boolean }) {
      calls.push(`create${i.recover ? "+recover" : ""}:${i.taskId}`);
      if (impl.gate) await impl.gate;
      if (impl.failCreate > 0) {
        impl.failCreate--;
        throw new Error("create failed on purpose");
      }
      const path = join(root, "ws", i.taskId);
      mkdirSync(path, { recursive: true });
      const workspace: Workspace = {
        driver: "worktree",
        taskId: i.taskId,
        path,
        branch: `agent/${i.taskId}`,
        repoPath: i.repo,
        baseSha: "a".repeat(40),
      };
      return { workspace, base: { commit: "a".repeat(40), ref: i.baseRef } };
    },
    async checkpoint(ws: Workspace) {
      calls.push(`checkpoint:${ws.taskId}`);
      if (impl.checkpointError) throw new Error(impl.checkpointError);
    },
  };
  return impl;
}

export type BootOptions = {
  cpUrl: string;
  dir: string;
  config?: Partial<WorkspacedConfig>;
  env?: Record<string, string>;
  workspaces?: DaemonOptions["workspaces"];
  faults?: SupervisorOptions["faults"];
  quiesce?: SupervisorOptions["quiesce"];
  supervisorTiming?: SupervisorOptions["timing"];
  transportTiming?: Partial<Timing>;
  tail?: DaemonOptions["tail"];
  logs?: string[];
};

/** A whole daemon (supervisor and transport included) on `dir`, running the fake adapter. `crash()` abandons it as a SIGKILL would. */
export function boot(o: BootOptions) {
  const config = testConfig({ dataDir: o.dir, cpUrl: o.cpUrl, ...o.config });
  const logs = o.logs ?? [];
  const daemon = createDaemon({
    config,
    env: o.env ?? {},
    adapter: FAKE_ADAPTER,
    ...(o.tail ? { tail: o.tail } : {}),
    ...(o.workspaces ? { workspaces: o.workspaces } : {}),
    supervisor: {
      timing: { pollMs: 5, retryMs: 20, ...o.supervisorTiming },
      ...(o.faults ? { faults: o.faults } : {}),
      ...(o.quiesce ? { quiesce: o.quiesce } : {}),
    },
    transport: { timing: { ...FAST, ...o.transportTiming } },
    log: (m) => void logs.push(m),
  });
  return {
    ...daemon,
    logs,
    /** Stop everything in this process without any cleanup of the sessions (children keep running, drivers stay frozen). */
    async crash() {
      await daemon.transport.stop();
      await daemon.supervisor.stop();
      daemon.sqlite.close();
    },
  };
}
export type Booted = ReturnType<typeof boot>;

export const sessionDirs = (dir: string, name = "w1") => {
  const root = join(dir, `worker-${name}`, "sessions");
  return existsSync(root) ? readdirSync(root).map((id) => join(root, id)) : [];
};

/**
 * End every session under `dir`, then remove the directory: the child's group (identity checked first, a reused pid is
 * left alone) and every process carrying the session marker, which reaches detached tool commands outside the group.
 */
export async function reapAndRemove(dir: string): Promise<void> {
  for (const s of sessionDirs(dir)) {
    const id = readChildIdentity(s);
    const group = id && leaderStatus({ pid: id.pid, pidStart: id.pid_start }) !== "reused" ? id.pgid : null;
    await quiesceSession({ pgid: group, sessionId: basename(s) }).catch(() => {});
  }
  rmSync(dir, { recursive: true, force: true });
}
