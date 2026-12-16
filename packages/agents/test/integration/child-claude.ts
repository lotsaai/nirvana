/** Child process for claude.integration.test.ts: one Claude adapter run, JSON lines on stdout. Not a test file. */
import { writeFile } from "node:fs/promises";
import type { Workspace } from "@nirvana/workspace";
import { createClaudeAdapter } from "../../src/claude.ts";
import type { ResumeHandle } from "../../src/types.ts";
import { must } from "../helpers.ts";
import { decodeArgs } from "./helpers.ts";

interface ChildArgs {
  mode: "start" | "resume";
  ws: Workspace;
  prompt: string;
  /** The sandbox HOME/TMPDIR/CLAUDE_CONFIG_DIR: reaches the CLI as the session env. */
  env: Record<string, string>;
  model: string;
  handle?: ResumeHandle;
  /** Written as soon as session_started arrives, so the parent can resume after a SIGKILL. */
  handleFile: string;
}

const args = decodeArgs<ChildArgs>(must(process.argv[2], "the encoded args argument"));
const adapter = createClaudeAdapter({
  model: args.model,
  stderr: (d) => {
    if (process.env.NIRVANA_IT_STDERR) process.stderr.write(`[claude stderr] ${d}`);
  },
});
const spec = { taskId: args.ws.taskId, prompt: args.prompt, env: args.env };
const r =
  args.mode === "resume"
    ? adapter.resume(must(args.handle, "a resume handle"), spec, args.ws, { prompt: args.prompt })
    : adapter.start(spec, args.ws);
for await (const e of r.events) {
  if (e.event.type === "session_started") await writeFile(args.handleFile, JSON.stringify(e.event.handle));
  console.log(JSON.stringify({ envelope: e }));
}
console.log(JSON.stringify({ result: await r.result() }));
process.exit(0);
