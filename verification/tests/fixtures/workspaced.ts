#!/usr/bin/env bun
// Records its environment. With an agent config, which is an execution id here, it leaves a process of that execution behind.
import { writeFileSync } from "node:fs";
import { join } from "node:path";

const { NIRVANA_DATA_DIR = "", NIRVANA_AGENT_CONFIG: execution, NIRVANA_AGENT_BIN: mode } = process.env;
if (mode === "stubborn") process.on("SIGTERM", () => {});
if (execution !== undefined) {
  // Without the directories of the run, only the id tells whose process it is.
  const env = { PATH: process.env.PATH, NIRVANA_EXECUTION_ID: execution, ...(mode === "bare" ? {} : { HOME: process.env.HOME }) };
  const child = Bun.spawn(["sleep", "60"], { env, detached: true, stdio: ["ignore", "inherit", "inherit"] });
  child.unref();
  writeFileSync(join(NIRVANA_DATA_DIR, "orphan"), String(child.pid));
}
writeFileSync(join(NIRVANA_DATA_DIR, "env.json"), JSON.stringify(process.env));
console.log("ready");
setInterval(() => {}, 60_000);
