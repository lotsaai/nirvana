import { expect, test } from "bun:test";
import {
  createControlPlane,
  createEndpoint,
  createMemoryCheckpoints,
  createMemoryState,
  DEFAULT_LEASES,
  type EndpointPeer,
  type EndpointSocket,
} from "@nirvana/control-plane";
import { type AdminMethod, createWireClient, gitRef, repositoryUrl } from "@nirvana/wire";
import { Clock, identities } from "../../control-plane/test/helpers.ts";

const ORIGIN = "https://socket.test/rpc";
const ADMIN = "admin";
const SUBSCRIBE = JSON.stringify({
  jsonrpc: "2.0",
  id: 1,
  method: "worker_subscribe",
  params: { version: "1", tags: { os: "linux", arch: "x64", type: "host", agents: ["pi"] }, capacity: 1 },
});

test("a throwing predecessor cannot reject a committed subscribe and a failed send cannot stop fan-out", async () => {
  const time = new Clock();
  const log = () => {};
  const checkpoints = createMemoryCheckpoints({ secret: new Uint8Array(32), time });
  const control = createControlPlane(
    { adminToken: ADMIN, leases: DEFAULT_LEASES },
    { state: createMemoryState(), checkpoints, identities, time, log },
  );
  const endpoint = createEndpoint({ control, log });
  const admin = createWireClient<AdminMethod>(async (body) => {
    const response = await endpoint.fetch(
      new Request(ORIGIN, { method: "POST", headers: { Authorization: `Bearer ${ADMIN}` }, body }),
      () => false,
    );
    if (!response) throw new Error("Expected an HTTP response");
    return response.text();
  });

  async function open(token: string, socket: EndpointSocket): Promise<EndpointPeer> {
    const opened: { peer?: EndpointPeer } = {};
    await endpoint.fetch(new Request(ORIGIN, { headers: { Authorization: `Bearer ${token}` } }), (peer) => {
      opened.peer = peer;
      return true;
    });
    if (!opened.peer) throw new Error("Expected an accepted socket");
    opened.peer.opened(socket);
    return opened.peer;
  }

  const broken = await admin.call("worker_add", { host: "broken-send" });
  let failedSends = 0;
  let breakSend = false;
  const brokenPeer = await open(broken.token, {
    send() {
      if (breakSend) {
        failedSends++;
        throw new Error("socket already gone");
      }
    },
    close() {},
  });
  await brokenPeer.received(SUBSCRIBE);
  breakSend = true;

  const worker = await admin.call("worker_add", { host: "replacement" });
  const closeAttempts: [number, string | undefined][] = [];
  const previous = await open(worker.token, {
    send() {},
    close(code, reason) {
      closeAttempts.push([code, reason]);
      throw new Error("socket already gone");
    },
  });
  await previous.received(SUBSCRIBE);
  const frames: string[] = [];
  const replacement = await open(worker.token, { send: (text) => void frames.push(text), close() {} });
  await Promise.all([
    replacement.received(SUBSCRIBE),
    admin.call("job_create", { title: "queued", prompt: "work", repo: repositoryUrl("https://example.test/r"), base_ref: gitRef("main") }),
  ]);
  expect(closeAttempts).toEqual([[4001, "superseded"]]);
  time.pass(0);
  const [reply, notification] = frames.map((text) => JSON.parse(text));
  expect(reply).toMatchObject({ jsonrpc: "2.0", id: 1, result: expect.any(String) });
  expect(notification).toMatchObject({
    method: "worker_notification",
    params: { subscription: reply.result, result: { type: "job_available" } },
  });
  expect(failedSends).toBe(1);
  expect(frames).toHaveLength(2);
});
