import { join } from "node:path";
import { startDaemon } from "../src/daemon.ts";
import type { WorkspacedConfig } from "../src/lib/config.ts";

// The daemon of daemon.test.ts: `daemon-process.ts <configuration as JSON>`, with the agents of the tests.

const config = JSON.parse(process.argv[2] ?? "") as WorkspacedConfig;
const testAgents = { job: join(import.meta.dir, "job-agent.ts"), publishing: join(import.meta.dir, "publishing-agent.ts") };
const daemon = startDaemon({ config, credentials: {}, testAgents, log: (message) => console.log(message) });
process.once("SIGTERM", () => void daemon.stop().then(() => process.exit(0)));
