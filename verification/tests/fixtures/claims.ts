#!/usr/bin/env bun
// Claims runs of one execution as fast as it can, once it is told to begin, and prints what each of them has to do.
import { parseAgentCommand } from "@nirvana/wire";
import { beginRun, parseAgentScript } from "../../src/agent-script.ts";

const script = parseAgentScript(process.env.NIRVANA_AGENT_CONFIG ?? "");
console.log("ready");
const command = parseAgentCommand(await Bun.stdin.text());
if (command.type !== "run") throw new Error("not a run command");
const claimed = Array.from({ length: Number(process.env.CLAIMS) }, () => beginRun(script, command));
console.log(JSON.stringify(claimed.map(({ end }) => (end.kind === "exit" ? end.code : null))));
