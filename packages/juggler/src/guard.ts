// Stands between who launches a program and `bun run --no-orphans`. On Linux, Bun can be killed along with its parent
// before it has ended the processes it answers for. This parent outlives the one that launches, and tells Bun to end them.
import { dlopen } from "bun:ffi";

// On Linux --no-orphans can return after signalling a detached child but before it exits.
// Adopt those children here, not in the daemon, so we can wait for this launch alone.
function adoptChildren() {
  const { symbols } = dlopen("libc.so.6", {
    prctl: { args: ["i32", "u64", "u64", "u64", "u64"], returns: "i32" },
    wait: { args: ["ptr"], returns: "i32" },
  });
  const PR_SET_CHILD_SUBREAPER = 36;
  if (symbols.prctl(PR_SET_CHILD_SUBREAPER, 1, 0, 0, 0) !== 0) throw new Error("Cannot adopt orphaned tools");
  return symbols;
}

const [command = "", ...args] = process.argv.slice(2);
// The channel is not for the program.
const { NODE_CHANNEL_FD: _fd, NODE_CHANNEL_SERIALIZATION_MODE: _mode, ...env } = process.env;
let runner: Bun.Subprocess | null = null;

// Nothing is started before this process is on record, and is told so.
process.once("message", async () => {
  const reaper = process.platform === "linux" ? adoptChildren() : null;
  runner = Bun.spawn([command, ...args], { env, stdio: ["inherit", "inherit", "inherit"] });
  await runner.exited;
  if (reaper) {
    while (reaper.wait(null) > 0) {
      // Each blocking wait reaps one child.
    }
  }
  process.exit(runner.exitCode ?? 1);
});
process.on("SIGTERM", () => (runner ? runner.kill("SIGTERM") : process.exit(1)));
// Who has launched this has gone.
process.on("disconnect", () => (runner ? runner.kill("SIGHUP") : process.exit(1)));
