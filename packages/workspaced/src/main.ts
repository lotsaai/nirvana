import { readConfig } from "./config.ts";
import { runWorker } from "./worker.ts";

const config = readConfig(process.env);
// Agents and other commands inherit the environment, and have no use for the token.
delete process.env.NIRVANA_WORKER_TOKEN;
await runWorker(config);
