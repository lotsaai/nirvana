/** Child process for pi.integration.test.ts: one Pi adapter run, JSON lines on stdout. Not a test file. */
import { PiAdapter } from "../../src/pi.ts";
import type { ResumeHandle, ResumeInput, SessionSpec } from "../../src/types.ts";
import type { Workspace } from "@nirvana/workspace";
import { must } from "../helpers.ts";
import { decodeArgs } from "./helpers.ts";

interface ChildArgs {
  mode: "start" | "resume";
  spec: SessionSpec;
  ws: Workspace;
  sessionDir: string;
  handle?: ResumeHandle;
  input?: ResumeInput;
}

const args = decodeArgs<ChildArgs>(must(process.argv[2], "the encoded args argument"));
// Report what the session process can see, so the parent can assert on the real environment.
console.log(JSON.stringify({ env: { hasClaudeToken: "CLAUDE_CODE_OAUTH_TOKEN" in process.env } }));
const adapter = new PiAdapter({ sessionDir: args.sessionDir });
const r =
  args.mode === "start"
    ? adapter.start(args.spec, args.ws)
    : adapter.resume(must(args.handle, "a resume handle"), args.spec, args.ws, args.input);
for await (const e of r.events) console.log(JSON.stringify({ envelope: e }));
console.log(JSON.stringify({ result: await r.result() }));
