import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

// The control plane in Cloudflare's local runtime, on a free port and a state directory of its own.

export const ADMIN = "admin-token";

const freePort = () =>
  new Promise<number>((resolve, reject) => {
    const s = createServer();
    s.once("error", reject);
    s.listen(0, "127.0.0.1", () => {
      const a = s.address();
      s.close(() => (a && typeof a === "object" ? resolve(a.port) : reject(new Error("no port"))));
    });
  });

/** Without `admin` the secret is not set, as in a deployment that was never given one. */
export async function startServer({ admin = true } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "nirvanad-"));
  const port = await freePort();
  const url = `http://127.0.0.1:${port}`;
  const options = ["--port", String(port), "--inspector-port", "0", "--persist-to", dir];
  const proc = Bun.spawn(
    ["bunx", "wrangler", "dev", ...options, "--var", "LEASE_TTL:2", ...(admin ? ["--var", `ADMIN_TOKEN:${ADMIN}`] : [])],
    {
      cwd: join(import.meta.dir, ".."),
      stdin: "ignore",
      stdout: "ignore",
      stderr: "inherit",
      env: { ...process.env, WRANGLER_SEND_METRICS: "false", WRANGLER_LOG: "error" },
    },
  );
  const stop = async () => {
    proc.kill();
    await proc.exited;
    rmSync(dir, { recursive: true, force: true });
  };
  for (const end = Date.now() + 40_000; ; await Bun.sleep(100)) {
    const up = await fetch(url).then(
      (r) => r.ok,
      () => false,
    );
    if (up) return { url, stop };
    if (Date.now() > end || proc.exitCode !== null) {
      await stop();
      throw new Error("wrangler dev did not start");
    }
  }
}
