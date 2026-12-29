#!/usr/bin/env bun
// Lives, and never reads what it is told.
import { parseAgentScript } from "../../src/agent-script.ts";
import { announce } from "../../src/process-watch.ts";

const { watch_port } = parseAgentScript(process.env.NIRVANA_AGENT_CONFIG ?? "");
if (watch_port === undefined) throw new Error("the script has no watch_port");
await announce(watch_port, "agent");
