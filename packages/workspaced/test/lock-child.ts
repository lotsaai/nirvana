import { must } from "../src/lib/must.ts";
import { acquireDataLock } from "../src/lib/lock.ts";

// usage: lock-child.ts <dir> [--spawn-child]. Prints WON (and stays alive) or LOST (and exits).
const dir = must(process.argv[2], "process.argv[2]");
try {
  acquireDataLock(dir);
} catch {
  console.log("LOST");
  process.exit(0);
}
if (process.argv[3] === "--spawn-child") {
  // a long-lived detached child, like a session child: it must not inherit the lock
  const c = Bun.spawn(["sleep", "300"], { stdin: "ignore", stdout: "ignore", stderr: "ignore", detached: true });
  c.unref();
  console.log(`CHILD ${c.pid}`);
}
console.log("WON");
await new Promise(() => {});
