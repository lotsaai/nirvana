// Runs one program inside the process boundary set up by launch.ts and guard.ts.
import { readProcessIdentity } from "@openclaw/proc-safe/identity";
import type { Launch } from "./launch.ts";

const { command, cwd, path, grace }: Launch = JSON.parse(Buffer.from(process.argv[2] ?? "", "base64url").toString());

let env: NodeJS.ProcessEnv;
if (process.platform === "win32") {
  // The guard admits this runner to its Job Object before allowing any consumer to start.
  const start = Promise.withResolvers<null>();
  process.once("message", () => start.resolve(null));
  process.once("disconnect", () => process.exit(1));
  const identity = readProcessIdentity(process.pid);
  if (!identity) throw new Error("the Windows job runner could not identify itself");
  process.send?.(identity.startTimeMicros);
  await start.promise;
  const { NODE_CHANNEL_FD: _fd, NODE_CHANNEL_SERIALIZATION_MODE: _mode, ...programEnv } = process.env;
  env = programEnv;
} else {
  // The program gets the signal too. This must end by itself: a SIGKILL to Bun would leave the others.
  for (const signal of ["SIGTERM", "SIGINT"] as const) process.on(signal, () => setTimeout(() => process.exit(1), grace));
  // Who has started this has gone, and its successor must not find anything at work.
  process.on("SIGHUP", () => process.exit(1));

  // What `bun run` has added is not for the program.
  env = Object.fromEntries(
    Object.entries(process.env).filter(([name]) => !/^(?:npm_|BUN_INTERNAL_|BUN_FEATURE_FLAG_NO_ORPHANS$)/u.test(name)),
  );
}
const program = Bun.spawn([...command], { cwd, env: { ...env, PATH: path }, stdio: ["inherit", "inherit", "inherit"] });
await program.exited;
process.exit(program.exitCode ?? 1);
