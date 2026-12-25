import { join } from "node:path";
import type { WorkspacedConfig } from "../../../packages/workspaced/src/lib/config.ts";
import { mock } from "bun:test";
import { appendFileSync } from "node:fs";

const config: WorkspacedConfig = JSON.parse(process.argv[2] ?? "");
const io = process.env.NIRVANA_PROBE_IO;
const logIO = (event: string) => appendFileSync(join(config.dataDir, "io"), `${event}\n`);
if (io === "missing" || io === "read") {
  const { readTranscript } = await import("../../../packages/agents/src/index.ts");
  let attempts = 0;
  mock.module("../../../packages/agents/src/index.ts", () => ({
    async readTranscript(...args: Parameters<typeof readTranscript>) {
      const files = await readTranscript(...args);
      if (files && ++attempts <= 4) {
        logIO(io);
        if (io === "missing") return null;
        throw new Error("temporary session read failure");
      }
      return files;
    },
  }));
} else if (io === "diff") {
  const { workspaceDiff } = await import("../../../packages/workspaced/src/features/workspaces");
  let attempts = 0;
  mock.module("../../../packages/workspaced/src/features/workspaces/diff.ts", () => ({
    async workspaceDiff(...args: Parameters<typeof workspaceDiff>) {
      const diff = await workspaceDiff(...args);
      if (diff.byteLength && ++attempts <= 4) {
        logIO(io);
        throw new Error("temporary git diff failure");
      }
      return diff;
    },
  }));
} else if (io === "driver") {
  const { createWorkspaceDriver } = await import("../../../packages/workspace/src/driver.ts");
  mock.module("../../../packages/workspace/src/driver.ts", () => ({
    createWorkspaceDriver(...args: Parameters<typeof createWorkspaceDriver>): ReturnType<typeof createWorkspaceDriver> {
      const driver = createWorkspaceDriver(...args);
      return {
        ...driver,
        async checkpoint(ws) {
          await driver.checkpoint(ws);
          logIO(`checkpoint ${ws.executionId}`);
        },
        destroy(ws, options) {
          logIO(`destroy ${ws.executionId}`);
          return driver.destroy(ws, options);
        },
      };
    },
  }));
}
const { startDaemon } = await import("../../../packages/workspaced/src/daemon.ts");
const timers = process.env.NIRVANA_WORKER_TIMERS;
if (timers) {
  // Transport peer: one time scale for every delay, including jittered retries.
  // Other daemon probes still interact with real request and process timeouts.
  const scale = Number(timers);
  const accelerated = new Map([
    [300_000, 600],
    [30_000, 120],
    [10_000, 50],
    [5000, 100],
  ]);
  const protocolDelay = (ms = 0) => {
    if (timers !== "true") return ms / scale;
    return accelerated.get(ms) ?? (ms >= 1000 && ms <= 4000 ? ms * 0.045 : ms);
  };
  globalThis.setTimeout = new Proxy(globalThis.setTimeout, {
    apply(target, receiver, args: Parameters<typeof setTimeout>) {
      args[1] = protocolDelay(args[1]);
      return Reflect.apply(target, receiver, args);
    },
  });
  globalThis.setInterval = new Proxy(globalThis.setInterval, {
    apply(target, receiver, args: Parameters<typeof setTimeout>) {
      args[1] = protocolDelay(args[1]);
      return Reflect.apply(target, receiver, args);
    },
  });
}
const daemon = startDaemon({
  config,
  credentials: {},
  log: console.log,
  testAgents: {
    job: join(import.meta.dir, "agent.ts"),
    publishing: join(import.meta.dir, "worker-publisher.ts"),
  },
});
process.once("SIGTERM", () => void daemon.stop().then(() => process.exit(0)));
