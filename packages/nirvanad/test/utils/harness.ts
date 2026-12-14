import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openControlDb } from "@nirvana/db";
import type { Json } from "@nirvana/protocol";
import { AdminClient } from "../../src/client.ts";
import { createControlServer, type ServerOptions } from "../../src/server.ts";
import { FakeWorker, type FakeWorkerOptions } from "./fake-worker.ts";

export const randomToken = () => crypto.randomUUID() + crypto.randomUUID();

/** nirvanad (the control plane) on a free loopback port with a temp control.db, an admin client, and helpers to add workers. */
export async function startHarness(o: Partial<Omit<ServerOptions, "db">> & { dbPath?: string } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "nirvana-srv-"));
  const { sqlite, db } = openControlDb(o.dbPath ?? join(dir, "control.db"), { migrate: true });
  const adminToken = o.adminToken ?? randomToken();
  const server = createControlServer({ sweepIntervalMs: 0, ...o, db, adminToken });
  const clients: { close(): void }[] = [];
  const admin = await AdminClient.connect(server.url, adminToken);
  clients.push(admin);
  return {
    dir,
    db,
    sqlite,
    server,
    admin,
    adminToken,
    url: server.url,
    /** Register a worker through the admin path and connect it. */
    async addWorker(w: Partial<Omit<FakeWorkerOptions, "token">> & { tags?: string[] } = {}) {
      const r = await admin.request({
        t: "worker.add",
        tags: w.tags ?? [],
        runners: w.runners ?? ["claude"],
        capacity: { slots: w.slots ?? 1 },
      });
      if (!r.ok) throw new Error(`worker.add failed: ${r.reason}`);
      const worker_id = r.worker_id as string;
      const token = r.token as string;
      const fw = await FakeWorker.connect(server.url, { tags: [], ...w, token });
      clients.push(fw);
      return { worker: fw, worker_id, token };
    },
    track<T extends { close(): void }>(c: T): T {
      clients.push(c);
      return c;
    },
    async createTask(extra: { [k: string]: Json | undefined } = {}) {
      const r = await admin.request({ t: "task.create", title: "t", prompt: "do it", repo: "/repo", ...extra });
      if (!r.ok) throw new Error(`task.create failed: ${r.reason} ${r.detail}`);
      return r.id as string;
    },
    async stop() {
      for (const c of clients) c.close();
      await server.stop();
      sqlite.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}
export type Harness = Awaited<ReturnType<typeof startHarness>>;
