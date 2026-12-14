import { workerDir, loadConfig } from "./config.ts";
import { acquireDataLock, createDaemon } from "./daemon.ts";

// The worker daemon process. Configuration is environment only (see `loadConfig`), plus for tests:
//   NIRVANA_TEST_ADAPTER  `<module path>#<export>`: run that fake adapter in every session child instead of Claude or Pi.
// Children keep running when this process stops: a restart reattaches to them through their logs.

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
