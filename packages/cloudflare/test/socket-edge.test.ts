import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { fileURLToPath } from "node:url";
import {
  type AdminMethod,
  createWirePeer,
  gitRef,
  type MethodName,
  repositoryUrl,
  type WorkerMethod,
  type WorkerNotification,
} from "@nirvana/wire";
import { build } from "esbuild";
import { convertV4MiniflareOptions, Miniflare } from "miniflare";
import config from "../wrangler.json" with { type: "json" };
import { adminAt } from "../src/smoke.ts";

const ADMIN = "admin-before-eviction";
const ROTATED = "admin-after-eviction";
const LOCAL_R2_PATH = "/cdn-cgi/local/r2/s3/bucket/key";
const { outputFiles } = await build({
  entryPoints: [fileURLToPath(new URL("./socket-object.ts", import.meta.url))],
  bundle: true,
  format: "esm",
  platform: "node",
  loader: { ".sql": "text" },
  write: false,
  banner: { js: 'import { createRequire } from "node:module"; const require = createRequire("file:///worker.js");' },
});
const script = outputFiles[0]?.text;
if (script === undefined) throw new Error("missing bundled socket test worker");
const options = convertV4MiniflareOptions({
  name: "socket-test",
  script,
  modules: true,
  compatibilityDate: config.compatibility_date,
  compatibilityFlags: config.compatibility_flags,
  durableObjects: { CONTROL: { className: "SocketTestObject", useSQLite: true } },
  r2Buckets: ["CHECKPOINTS"],
  bindings: {
    NIRVANA_ADMIN_TOKEN: ADMIN,
    R2_BUCKET: "checkpoints",
    R2_ACCOUNT_ID: "test-account",
    R2_ACCESS_KEY_ID: "test-access",
    R2_SECRET_ACCESS_KEY: "test-secret",
  },
});

async function openRpc<M extends MethodName>(
  origin: string,
  token: string,
  onNotification: (notice: WorkerNotification) => void = () => {},
) {
  const socket = new WebSocket(`${origin.replace(/^http/u, "ws")}/rpc`, { headers: { Authorization: `bEaReR  ${token}` } });
  const connected = Promise.withResolvers<null>();
  const closed = Promise.withResolvers<CloseEvent>();
  const peer = createWirePeer<M>({ send: (text) => void socket.send(text), onNotification });
  socket.onopen = () => connected.resolve(null);
  socket.onmessage = ({ data }) => void peer.receive(String(data)).catch(peer.fail);
  socket.onclose = (event) => {
    closed.resolve(event);
    peer.fail(new Error(`WebSocket closed with status ${event.code}`));
  };
  socket.onerror = () => connected.reject(new Error("WebSocket upgrade failed"));
  await connected.promise;
  return { peer, closed: closed.promise };
}

test("edge rejects the root and unknown routes without reaching CONTROL", async () => {
  const runtime = new Miniflare(options);
  try {
    const origin = (await runtime.ready).origin;
    const headers = { "test-no-control": "1" };
    for (const [method, path] of [
      ["GET", "/"],
      ["POST", "/"],
      ["GET", "/missing"],
      ["GET", "/rpc/path"],
      ["GET", "/healthz/path"],
      ["PUT", LOCAL_R2_PATH],
    ] as const) {
      expect((await fetch(`${origin}${path}`, { method, headers })).status).toBe(404);
    }
    const local = { "test-local-r2": "1" };
    expect((await fetch(`${origin}${LOCAL_R2_PATH}`, { method: "PUT", headers: local })).status).toBe(204);
    expect((await fetch(`${origin}/cdn-cgi/local/r2/s3-extra/bucket/key`, { headers: { ...headers, ...local } })).status).toBe(404);
    expect((await fetch(`${origin}/healthz`)).status).toBe(200);
    expect((await fetch(`${origin}/rpc`)).status).toBe(401);
  } finally {
    await runtime.dispose();
  }
});

test("eviction closes sockets with missing or incompatible attachments without breaking the object", async () => {
  const runtime = new Miniflare(options);
  try {
    const origin = (await runtime.ready).origin;
    const worker = { worker: "01940000-0000-7000-8000-000000000001", subscription: null };
    const attachments = [
      null,
      { origin },
      { origin, worker: { ...worker, worker: "invalid" } },
      { origin, worker: { ...worker, subscription: 1 } },
      { origin: "invalid", worker },
      { origin, worker: null },
      { origin, worker, adminTokenHash: "unexpected" },
    ];
    const clients = await Promise.all(attachments.map(() => openRpc<AdminMethod>(origin, ADMIN)));
    const replaced = await fetch(`${origin}/test/attachments`, { method: "POST", body: JSON.stringify(attachments) });
    expect(replaced.status).toBe(204);
    await runtime.unsafeEvictDurableObject("socket-test", "SocketTestObject", { name: "control", webSockets: "hibernate" });
    expect(await (await fetch(`${origin}/test/attachments`)).json()).toEqual([]);
    for (const client of clients) expect(await client.closed).toMatchObject({ code: 1008 });
  } finally {
    await runtime.dispose();
  }
}, 15000);

test("eviction restores matching admins and workers, but closes an admin after token rotation", async () => {
  const runtime = new Miniflare(options);
  const evict = () => runtime.unsafeEvictDurableObject("socket-test", "SocketTestObject", { name: "control", webSockets: "hibernate" });
  try {
    const origin = (await runtime.ready).origin;
    const admin = await openRpc<AdminMethod>(origin, ADMIN);
    const host = await admin.peer.call("worker_add", { host: "worker" });
    const notification = Promise.withResolvers<WorkerNotification>();
    const worker = await openRpc<WorkerMethod>(origin, host.token, notification.resolve);
    const tags = { os: "linux", arch: "x64", type: "host", agents: ["pi"] } as const;
    const subscription = await worker.peer.call("worker_subscribe", { version: "1", tags, capacity: 1 });
    const attachments = await (await fetch(`${origin}/test/attachments`)).json();
    expect(attachments).toEqual(
      expect.arrayContaining([
        { origin, worker: null, adminTokenHash: createHash("sha256").update(ADMIN).digest("hex") },
        { origin, worker: { worker: host.worker_id, subscription } },
      ]),
    );
    await evict();
    const created = await admin.peer.call("job_create", {
      title: "wake",
      prompt: "work",
      repo: repositoryUrl("https://example.test/r"),
      base_ref: gitRef("main"),
    });
    expect(await notification.promise).toEqual({ subscription, result: { type: "job_available" } });

    expect((await fetch(`${origin}/test/rotate`, { method: "POST", body: ROTATED })).status).toBe(204);
    await evict();
    await expect(adminAt(origin, ADMIN).call("worker_list", {})).rejects.toMatchObject({ refusal: { code: -32000 } });
    expect(await admin.closed).toMatchObject({ code: 1008, reason: "unauthorized" });
    const rotated = await openRpc<AdminMethod>(origin, ROTATED);
    expect((await rotated.peer.call("worker_list", {})).items).toMatchObject([{ id: host.worker_id, active: true }]);
    const { leases } = await worker.peer.call("lease_acquire", { tags, capacity: 1, slots: 1, execution_ids: [] });
    expect(leases[0]?.job.id).toBe(created.job_id);
  } finally {
    await runtime.dispose();
  }
}, 15000);
