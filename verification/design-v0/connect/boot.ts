import { join } from "node:path";
import type { WorkspacedConfig } from "../../../packages/workspaced/src/lib/config.ts";
import { startDaemon } from "../../../packages/workspaced/src/daemon.ts";

const config: WorkspacedConfig = JSON.parse(process.argv[2] ?? "");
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
