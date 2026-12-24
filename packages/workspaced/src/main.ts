import { startDaemon } from "./daemon.ts";
import { loadConfig, workerDir } from "./lib/config.ts";
import { acquireDataLock } from "./lib/lock.ts";

// The worker daemon. Its configuration is the environment (see `loadConfig`). Agents keep running when it stops.

try {
  const config = loadConfig();
  acquireDataLock(workerDir(config));
  const credentials = Object.fromEntries(config.credentialEnv.flatMap((name) => (process.env[name] ? [[name, process.env[name]]] : [])));
  const daemon = startDaemon({ config, credentials, log: (message) => console.error(message) });
  console.error(`workspaced ${config.name} started (${config.url})`);
  const stop = () => void daemon.stop().then(() => process.exit(0));
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
} catch (e) {
  console.error(e instanceof Error ? e.message : String(e));
  process.exit(1);
}
