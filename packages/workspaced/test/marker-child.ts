import { must } from "../src/lib/must.ts";
import { readFileSync, writeFileSync } from "node:fs";
import { waitForEscaped } from "./escapees.ts";

// Stands in for a session child whose agent started processes that left its process group: one in a new session
// (as Claude Code's Bash tool does), one double-forked orphan in a new session. Both inherit the environment marker.
// usage: marker-child.ts <pidfile-prefix>
const prefix = must(process.argv[2], "process.argv[2]");
const sess = Bun.spawn(["setsid", "sleep", "301"], { stdin: "ignore", stdout: "ignore", stderr: "ignore" });
sess.unref();
// setsid execs sleep in place when it is not a group leader, so this pid is the sleeper
waitForEscaped(sess.pid, "sleep");
writeFileSync(`${prefix}.setsid`, String(sess.pid));
Bun.spawnSync(["bash", "-c", `(setsid sleep 302 > /dev/null 2>&1 & echo $! > ${prefix}.orphan)`]);
waitForEscaped(Number(readFileSync(`${prefix}.orphan`, "utf8")), "sleep");
writeFileSync(`${prefix}.ready`, "1");
await new Promise(() => {});
