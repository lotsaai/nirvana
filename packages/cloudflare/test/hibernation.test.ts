import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { branchName, commitId, createWirePeer, gitRef, idempotencyKey, repositoryUrl, type WorkerMethod } from "@nirvana/wire";
import { localRuntime } from "../src/local.ts";
import { adminAt } from "../src/smoke.ts";

const tags = { os: "linux", arch: "x64", agents: ["pi"], type: "host" } as const;
const claim = { tags, capacity: 1, slots: 1, execution_ids: [] };

test("hibernation preserves worker identity, notifications and unsubscription; R2 gates publication", async () => {
  const dir = await mkdtemp(join(tmpdir(), "nirvana-hibernate-"));
  const runtime = await localRuntime({ NIRVANA_LISTEN_ADDR: "127.0.0.1:0", NIRVANA_ADMIN_TOKEN: "admin", NIRVANA_DATA_DIR: dir });
  const origin = (await runtime.ready).origin;
  const admin = adminAt(origin, "admin");
  const evict = () => runtime.unsafeEvictDurableObject("nirvanad", "ControlObject", { name: "control", webSockets: "hibernate" });
  try {
    const worker = await admin.call("worker_add", { host: "one" });
    const socket = new WebSocket(`${origin.replace(/^http/u, "ws")}/rpc`, { headers: { Authorization: `Bearer ${worker.token}` } });
    const notification = Promise.withResolvers<string>();
    const connected = Promise.withResolvers<null>();
    const peer = createWirePeer<WorkerMethod>({
      send: (text) => void socket.send(text),
      onNotification: ({ subscription }) => notification.resolve(subscription),
    });
    socket.onopen = () => connected.resolve(null);
    socket.onmessage = ({ data }) => void peer.receive(String(data)).catch(peer.fail);
    socket.onclose = () => peer.fail(new Error("Lost worker during eviction"));
    socket.onerror = () => connected.reject(new Error("Worker upgrade failed"));
    await connected.promise;
    const id = await peer.call("worker_subscribe", { version: "1", tags, capacity: 1 });
    await evict();
    const created = await admin.call("job_create", {
      base_ref: gitRef("main"),
      repo: repositoryUrl("https://example.test/r"),
      title: "hi",
      prompt: "work",
    });
    expect(await notification.promise).toBe(id);
    const [grant] = (await peer.call("lease_acquire", claim)).leases;
    if (!grant) throw new Error("Missing lease after wake");
    expect(grant.job.id).toBe(created.job_id);
    const {
      execution_id,
      lease_id,
      checkpoint_upload: { url },
    } = grant;
    await peer.call("job_started", {
      execution_id,
      lease_id,
      key: idempotencyKey(crypto.randomUUID()),
      agent: "pi",
      agent_session_id: "one",
      workspace: {
        path: "/work",
        repoPath: "/bare",
        baseRef: gitRef("main"),
        baseSha: commitId("a".repeat(40)),
        driver: "worktree",
        branch: branchName("some-work"),
      },
    });
    const publishing = { execution_id, lease_id, key: idempotencyKey(crypto.randomUUID()) };
    await expect(peer.call("job_publishing", publishing)).rejects.toMatchObject({ refusal: { data: { reason: "bad_terminal" } } });
    const put = { method: "PUT", headers: { "Content-Type": "application/zstd" }, body: "content" };
    expect((await fetch(url)).status).toBe(403);
    expect((await fetch(url.replace(execution_id, worker.worker_id), put)).status).toBe(403);
    expect((await fetch(url, put)).status).toBe(200);
    await evict();
    await peer.call("job_publishing", publishing);
    expect((await admin.call("job_get", created)).job.status).toBe("publishing");
    expect(await peer.call("worker_unsubscribe", { subscription: id })).toBe(true);
    await evict();
    expect((await admin.call("worker_list", {})).items[0]?.active).toBe(false);
    await expect(peer.call("lease_renew", { lease_ids: [lease_id] })).rejects.toMatchObject({
      refusal: { data: { reason: "not_connected" } },
    });
    socket.close();
  } finally {
    await runtime.dispose();
    await rm(dir, { recursive: true, force: true });
  }
}, 15000);
