import { expect, test } from "bun:test";
import { join } from "node:path";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { startNirvanad } from "./daemon.ts";

const command = [process.execPath, join(import.meta.dir, "../src/main.ts")];
const env = { PATH: process.env.PATH, NIRVANA_DATA_DIR: import.meta.dir, NIRVANA_LISTEN_ADDR: "127.0.0.1:0" };

test("nirvanad refuses to listen without an admin token", async () => {
  const child = Bun.spawn(command, { env, stderr: "pipe" });
  expect(await child.exited).not.toBe(0);
  expect(await new Response(child.stderr).text()).toContain("NIRVANA_ADMIN_TOKEN is not set");
});

const windows = process.platform === "win32";

test(`nirvanad serves health and drains after ${windows ? "Windows process termination" : "SIGTERM"}`, async () => {
  const dataDir = await mkdtemp(join(tmpdir(), "nirvanad-"));
  try {
    const daemon = await startNirvanad(dataDir, "admin");
    const health = new URL("/healthz", daemon.origin);
    try {
      expect(await (await fetch(health)).json()).toEqual({ status: "ok" });
    } finally {
      await daemon.stop();
    }
    await expect(fetch(health)).rejects.toThrow();
  } finally {
    await rm(dataDir, { recursive: true, force: true });
  }
}, 15000);
