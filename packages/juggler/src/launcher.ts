// Runs one program under `bun run --no-orphans`, which ends all that the program has started when this ends. See launch.ts.
import type { Launch } from "./launch.ts";

const { command, cwd, path, grace }: Launch = JSON.parse(Buffer.from(process.argv[2] ?? "", "base64url").toString());

// The program gets the signal too. This must end by itself: a SIGKILL to Bun would leave the others.
for (const signal of ["SIGTERM", "SIGINT"] as const) process.on(signal, () => setTimeout(() => process.exit(1), grace));
// Who has started this has gone, and its successor must not find anything at work.
process.on("SIGHUP", () => process.exit(1));

// What `bun run` has added is not for the program.
const env = Object.fromEntries(
  Object.entries(process.env).filter(([name]) => !/^(?:npm_|BUN_INTERNAL_|BUN_FEATURE_FLAG_NO_ORPHANS$)/u.test(name)),
);
const program = Bun.spawn([...command], { cwd, env: { ...env, PATH: path }, stdio: ["inherit", "inherit", "inherit"] });
await program.exited;
process.exit(program.exitCode ?? 1);
