import { expect, test } from "bun:test";
import { join } from "node:path";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";

const command = [process.execPath, join(import.meta.dir, "../src/main.ts")];
const env = { PATH: process.env.PATH, NIRVANA_DATA_DIR: import.meta.dir, NIRVANA_LISTEN_ADDR: "127.0.0.1:0" };

test("nirvanad refuses to listen without an admin token", async () => {
  const child = Bun.spawn(command, { env, stderr: "pipe" });
  expect(await child.exited).not.toBe(0);
  expect(await new Response(child.stderr).text()).toContain("NIRVANA_ADMIN_TOKEN is not set");
});

test("nirvanad serves health and shuts down on SIGTERM", async () => {
  const dataDir = await mkdtemp(join(tmpdir(), "nirvanad-"));
  const child = Bun.spawn(command, {
    env: { ...env, NIRVANA_DATA_DIR: dataDir, NIRVANA_ADMIN_TOKEN: "admin" },
    stdout: "pipe",
    stderr: "inherit",
  });
  try {
    let output = "";
    for await (const chunk of child.stdout) {
      output += Buffer.from(chunk).toString();
      if (output.includes("\n")) break;
    }
    const origin = output.trim().split(" ").at(-1);
    if (!origin) throw new Error("no listening address");
    expect(await (await fetch(new URL("/healthz", origin))).json()).toEqual({ status: "ok" });
    child.kill("SIGTERM");
    expect(await child.exited).toBe(0);
    expect(child.signalCode).toBeNull();
  } finally {
    if (child.exitCode === null) child.kill("SIGKILL");
    await child.exited;
    await rm(dataDir, { recursive: true, force: true });
  }
}, 15000);
