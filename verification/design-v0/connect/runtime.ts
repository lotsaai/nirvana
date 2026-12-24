import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ok } from "node:assert/strict";

export function idSequence() {
  let last = "";
  return (id: string) => {
    ok(/^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u.test(id), `not UUID v7: ${id}`);
    ok(id > last, `non-increasing UUID v7: ${last} then ${id}`);
    last = id;
  };
}

export async function withControl(
  exercise: (url: string, dir: string, connections: WebSocket[]) => Promise<void>,
  entry = join(import.meta.dir, "clock.ts"),
) {
  const dir = mkdtempSync(join(tmpdir(), "nirvana-application-"));
  const connections: WebSocket[] = [];
  const listener = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data() {} } });
  const port = listener.port;
  listener.stop();
  const url = `http://127.0.0.1:${port}`;
  const proc = Bun.spawn(
    [
      "bunx",
      "wrangler",
      "dev",
      entry,
      "--config",
      "wrangler.jsonc",
      "--port",
      String(port),
      "--inspector-port",
      "0",
      "--persist-to",
      dir,
      "--var",
      "LEASE_TTL:2",
      "--var",
      "ADMIN_TOKEN:replay",
    ],
    { cwd: join(import.meta.dir, "../../../packages/nirvanad"), stdout: "ignore", stderr: "inherit" },
  );
  try {
    for (const end = Date.now() + 40_000; ; await Bun.sleep(100)) {
      if (
        await fetch(url).then(
          (r) => r.ok,
          () => false,
        )
      )
        break;
      if (Date.now() > end || proc.exitCode !== null) throw new Error("wrangler dev did not start");
    }
    await exercise(url, dir, connections);
  } finally {
    for (const socket of connections) socket.close();
    proc.kill();
    await proc.exited;
    rmSync(dir, { recursive: true, force: true });
  }
}
