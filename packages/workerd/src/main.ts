import { cleanupTask } from "./cleanup.ts";
import { workerDir, loadConfig } from "./config.ts";
import { acquireDataLock, createDaemon } from "./daemon.ts";

// The worker daemon process. Configuration is environment only (see `loadConfig`), plus for tests:
//   NIRVANA_TEST_ADAPTER  `<module path>#<export>`: run that fake adapter in every session child instead of Claude or Pi.
//   workerd cleanup <task-id>  remove one finished task's workspace (the agent/<task-id> branch stays); needs only
//                              NIRVANA_WORKER_NAME and NIRVANA_DATA_DIR. Exit 0 done, 1 refused, 2 bad usage.
// Children keep running when this process stops: a restart reattaches to them through their logs.

const [command, ...rest] = process.argv.slice(2);
if (command === "cleanup") {
  const [taskId] = rest;
  if (!taskId || rest.length > 1) {
    console.error("usage: workerd cleanup <task-id>");
    process.exit(2);
  }
  try {
    // the token is not used here: a placeholder lets `loadConfig` check the rest
    const cfg = loadConfig({ ...process.env, NIRVANA_WORKER_TOKEN: process.env.NIRVANA_WORKER_TOKEN || "unused" });
    const removed = await cleanupTask(cfg, taskId);
    console.log(removed ? `removed workspace ${removed} (branch agent/${taskId} kept)` : `task ${taskId} has no workspace`);
    process.exit(0);
  } catch (e) {
    console.error((e as Error).message);
    process.exit(1);
  }
} else if (command !== undefined) {
  console.error("usage: workerd [cleanup <task-id>]");
  process.exit(2);
}

let config;
try {
  config = loadConfig();
} catch (e) {
  console.error((e as Error).message);
  process.exit(1);
}
const fake = process.env.NIRVANA_TEST_ADAPTER;
const [fakeModule, fakeExport] = fake?.split("#") ?? [];
const adapter = fakeModule ? { module: fakeModule, export: fakeExport || "default" } : undefined;
if (adapter) console.error("NIRVANA_TEST_ADAPTER is set: sessions run a test adapter, not Claude or Pi");

let release: () => void;
try {
  release = acquireDataLock(workerDir(config));
} catch (e) {
  console.error((e as Error).message);
  process.exit(1);
}
const daemon = createDaemon({ config, ...(adapter ? { adapter } : {}) });
await daemon.start();
console.error(`workerd ${config.name} started (${config.cpUrl})`);

let stopping = false;
const stop = async () => {
  if (stopping) return;
  stopping = true;
  await daemon.stop();
  release();
  process.exit(0);
};
process.on("SIGINT", stop);
process.on("SIGTERM", stop);
