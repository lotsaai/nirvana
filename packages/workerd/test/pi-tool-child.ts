import { writeFileSync } from "node:fs";
import { createPiBashTool } from "@nirvana/agents";

// Stands in for a session child running a Pi session: it runs the real Pi bash tool (as the adapter builds it) with a
// command that leaves a background `sleep` behind, then stays alive like an agent waiting for its next turn.
// usage: pi-tool-child.ts <workdir> <pidfile> <donefile>
const [cwd, pidFile, doneFile] = process.argv.slice(2) as [string, string, string];
const tool = createPiBashTool(cwd, {});
const r = await tool.execute(
  "call-1",
  { command: `sleep 600 > /dev/null 2>&1 & echo $! > ${pidFile}; echo started` } as never,
  undefined,
  undefined,
  undefined as never,
);
writeFileSync(doneFile, JSON.stringify(r.content));
await new Promise(() => {});
