#!/usr/bin/env bun
import { fileURLToPath } from "node:url";

// Miniflare owns its process's signal handlers. EOF lets it drain before the launcher exits, even after a crash.
const child = Bun.spawn([process.execPath, fileURLToPath(import.meta.resolve("@nirvana/cloudflare/local"))], {
  stdin: "pipe",
  stdout: "inherit",
  stderr: "inherit",
});
for (const signal of ["SIGTERM", "SIGINT"] as const) process.once(signal, () => child.stdin.end());
process.exitCode = await child.exited;
