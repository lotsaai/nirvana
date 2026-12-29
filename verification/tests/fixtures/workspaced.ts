#!/usr/bin/env bun
// Records its environment. With an agent config, it leaves a process of the execution behind that the config names.
import { writeFileSync } from "node:fs";
import { join } from "node:path";

const { NIRVANA_DATA_DIR = "", NIRVANA_AGENT_CONFIG, NIRVANA_AGENT_BIN: mode } = process.env;
if (mode === "stubborn") process.on("SIGTERM", () => {});
if (NIRVANA_AGENT_CONFIG !== undefined) {
  const { execution, port }: { readonly execution: string; readonly port: number } = JSON.parse(NIRVANA_AGENT_CONFIG);
  const env = { PATH: process.env.PATH, NIRVANA_EXECUTION_ID: execution };
  const program = join(import.meta.dir, "../../src/left-behind.ts");
  Bun.spawn([process.execPath, program, String(port)], { env, detached: true, stdio: ["ignore", "ignore", "ignore"] }).unref();
}
writeFileSync(join(NIRVANA_DATA_DIR, "env.json"), JSON.stringify(process.env));
console.log("ready");
setInterval(() => {}, 60_000);
