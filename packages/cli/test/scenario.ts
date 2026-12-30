import { branchName, commitId, createWirePeer, gitRef, idempotencyKey, type WorkerMethod, type WorkerTags } from "@nirvana/wire";

export const QUESTION = 'Choose a destination. <img src=x onerror="document.title=unsafe">';

export async function askQuestion(origin: string, workerToken: string) {
  const url = new URL("/rpc", origin);
  url.protocol = "ws:";
  const socket = new WebSocket(url, { headers: { authorization: `Bearer ${workerToken}` } });
  const peer = createWirePeer<WorkerMethod>({ send: (text) => void socket.send(text), onNotification: () => undefined });
  socket.addEventListener("message", ({ data }) => {
    if (typeof data === "string") void peer.receive(data).catch((error: Error) => peer.fail(error));
  });
  socket.addEventListener("close", () => peer.fail(new Error("Worker socket closed")));
  const { promise, resolve, reject } = Promise.withResolvers<undefined>();
  socket.addEventListener("open", () => resolve(undefined), { once: true });
  socket.addEventListener("error", () => reject(new Error("Worker connection failed")), { once: true });
  try {
    await promise;
    const tags: WorkerTags = { os: "linux", arch: "x64", agents: ["claude"], type: "host" };
    await peer.call("worker_subscribe", { version: "admin-scenario", capacity: 1, tags });
    const { leases } = await peer.call("lease_acquire", { tags, capacity: 1, slots: 1, execution_ids: [] });
    const grant = leases[0];
    if (!grant) throw new Error("Worker did not acquire the question job");
    const { execution_id, lease_id } = grant;
    const key = () => idempotencyKey(crypto.randomUUID());
    const commit = commitId("a".repeat(40));
    const session = "question-session";
    await peer.call("job_started", {
      key: key(),
      execution_id,
      lease_id,
      agent: "claude",
      agent_session_id: session,
      workspace: {
        driver: "jj",
        path: "/work",
        repoPath: "/mirror",
        baseSha: commit,
        baseRef: gitRef("main"),
        branch: branchName("work/ask"),
      },
    });
    const usage = { input_tokens: 1, output_tokens: 2 };
    const question = { id: "destination", text: QUESTION };
    const archive = new Bun.Archive({
      base: commit,
      "workspace.bundle": new Uint8Array(),
      "transcript/session.jsonl": `${JSON.stringify({ session })}\n`,
      "result.json": JSON.stringify({ agent: "claude", agent_session_id: session, end: { kind: "question", ...question, usage } }),
    });
    const uploaded = await fetch(grant.checkpoint_upload.url, {
      method: "PUT",
      headers: { "content-type": "application/zstd" },
      body: Bun.zstdCompressSync(await archive.bytes()),
    });
    if (!uploaded.ok) throw new Error(`Checkpoint upload failed: HTTP ${uploaded.status}`);
    await peer.call("job_publishing", { key: key(), execution_id, lease_id });
    await peer.call("job_finished", {
      key: key(),
      execution_id,
      lease_id,
      result: { reason: "input_required", summary: QUESTION, usage, question },
    });
    return execution_id;
  } finally {
    socket.close();
  }
}
