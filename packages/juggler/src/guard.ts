// Stands between who launches a program and `bun run --no-orphans`. On Linux, Bun can be killed along with its parent
// before it has ended the processes it answers for. This parent outlives the one that launches, and tells Bun to end them.
const [command = "", ...args] = process.argv.slice(2);
// The channel is not for the program.
const { NODE_CHANNEL_FD: _fd, NODE_CHANNEL_SERIALIZATION_MODE: _mode, ...env } = process.env;
let runner: Bun.Subprocess | null = null;

// Nothing is started before this process is on record, and is told so.
process.once("message", async () => {
  runner = Bun.spawn([command, ...args], { env, stdio: ["inherit", "inherit", "inherit"] });
  await runner.exited;
  process.exit(runner.exitCode ?? 1);
});
process.on("SIGTERM", () => (runner ? runner.kill("SIGTERM") : process.exit(1)));
// Who has launched this has gone.
process.on("disconnect", () => (runner ? runner.kill("SIGHUP") : process.exit(1)));

export {};
