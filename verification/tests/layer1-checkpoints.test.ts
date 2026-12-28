import { expect, test } from "bun:test";
import { connect as connectTcp } from "node:net";
import { unpackCheckpoint } from "../src/index.ts";
import { COMMIT, useCleanup } from "./helpers.ts";
import { ASKING, checkpoint, expectCheckpoint, expiry, FAILED, refused, startPlane, upload } from "./layer1-helpers.ts";

const defer = useCleanup();
const GIB = 1024 ** 3;

test("job_publishing needs the checkpoint of its own execution, whole", async () => {
  const { url, create, join, jobOf } = await startPlane(defer);
  const worker = await join();
  await create();
  const job = await create();
  const [neighbour, grant] = await worker.claim();
  if (!neighbour || !grant) throw new Error("expected two leases");
  await upload(neighbour.checkpoint_upload);
  await worker.start(grant);
  await refused(worker.publish(grant), -32004);

  // Uploads that end before their last byte leave nothing behind.
  const { pathname, search } = new URL(grant.checkpoint_upload.url);
  for (const head of ["Content-Length: 100\r\n\r\nabc", "Transfer-Encoding: chunked\r\n\r\n3\r\nabc\r\n"]) {
    const socket = connectTcp(Number(new URL(url).port), "127.0.0.1");
    socket.write(`PUT ${pathname}${search} HTTP/1.1\r\nHost: x\r\nContent-Type: application/zstd\r\n${head}`);
    await Bun.sleep(100);
    socket.destroy();
    await Bun.sleep(100);
    await refused(worker.publish(grant), -32004);
  }
  expect((await jobOf(job)).status).toBe("running");
  expect(await upload(grant.checkpoint_upload)).toBe(200);
  expect(await worker.publish(grant)).toEqual({});
});

test("a checkpoint comes back as it was stored", async () => {
  const { create, join } = await startPlane(defer, { leaseTtlSeconds: 1 });
  const worker = await join();
  await create();
  await worker.claimAndPublish();
  await Bun.sleep(1010);
  const { publishing } = await worker.claimOne();
  const response = await fetch(publishing?.checkpoint_download.url ?? "");
  expect([response.status, response.headers.get("content-type")]).toEqual([200, "application/zstd"]);
  expect(await unpackCheckpoint(await response.bytes())).toMatchObject({ base: COMMIT, bundle: { kind: "empty" } });
});

test("a signed URL is good for its method, its execution and its time only", async () => {
  const { create, join } = await startPlane(defer);
  const worker = await join();
  await create();
  await create();
  const [one, two] = await worker.claim();
  if (!one || !two) throw new Error("expected two leases");
  const { url } = one.checkpoint_upload;
  const status = async (target: string, method = "PUT") => {
    const init = { method, headers: { "Content-Type": "application/zstd" }, ...(method === "GET" ? {} : { body: "x" }) };
    return (await fetch(target, init)).status;
  };
  const changed = (change: (url: URL) => void) => {
    const copy = new URL(url);
    change(copy);
    return copy.href;
  };
  expect(await status(url, "GET")).toBe(403);
  expect(await status(url, "DELETE")).toBe(403);
  expect(await status(changed((copy) => (copy.search = "")))).toBe(403);
  expect(await status(changed((copy) => (copy.pathname = new URL(two.checkpoint_upload.url).pathname)))).toBe(403);
  for (const [name] of new URL(url).searchParams) {
    for (const value of ["", "nonsense", "2999-02-30T00:00:00.000Z"]) {
      expect(await status(changed((copy) => copy.searchParams.set(name, value))), `${name}=${value}`).toBe(403);
    }
  }
  const wrongType = await fetch(url, { method: "PUT", headers: { "Content-Type": "text/plain" }, body: "x" });
  expect(wrongType.status).toBe(400);
  await worker.start(one);
  await refused(worker.publish(one), -32004);
  expect(await status(url)).toBe(200);
  expect(await worker.publish(one)).toEqual({});
});

test("an expired upload URL is refused, and a renewal gives a fresh one", async () => {
  const { create, join } = await startPlane(defer, { checkpointUrlTtlSeconds: 1 });
  const worker = await join();
  await create();
  const grant = await worker.claimOne();
  await expiry(grant.checkpoint_upload);
  expect(await upload(grant.checkpoint_upload)).toBe(403);
  const { checkpoint_upload: fresh } = await worker.renew(grant);
  expect(await upload(fresh ?? grant.checkpoint_upload)).toBe(200);
});

test("an expired download URL is refused, and a renewal gives a fresh one", async () => {
  const { admin, create, join } = await startPlane(defer, { checkpointUrlTtlSeconds: 1 });
  const worker = await join();
  const job = await create();
  const asking = await worker.claimAndPublish("question");
  await worker.finish(asking, ASKING);
  await admin.call("question_reply", { job_id: job, text: "The first" });
  const continued = await worker.claimOne();
  const download = continued.resume?.checkpoint_download;
  if (!download) throw new Error("expected a download");
  await expiry(download);
  expect((await fetch(download.url)).status).toBe(403);
  const { checkpoint_download: fresh } = await worker.renew(continued);
  await expectCheckpoint(fresh, worker.archives.get(asking.execution_id));
});

test("an upload beyond 4.995 GiB, or of a length that is no number, is refused before its body is read", async () => {
  const { url, create, join } = await startPlane(defer);
  const worker = await join();
  await create();
  const grant = await worker.claimOne();
  await worker.start(grant);
  const { pathname, search } = new URL(grant.checkpoint_upload.url);
  /** Sends three bytes of the declared length. Gives what is answered in the first 300 ms, and then closes. */
  const earlyAnswer = async (length: number | string) => {
    const socket = connectTcp(Number(new URL(url).port), "127.0.0.1");
    const received: Buffer[] = [];
    socket.on("data", (chunk: Buffer) => received.push(chunk));
    socket.on("error", () => {});
    socket.write(`PUT ${pathname}${search} HTTP/1.1\r\nHost: x\r\nContent-Type: application/zstd\r\nContent-Length: ${length}\r\n\r\nabc`);
    await Bun.sleep(300);
    socket.destroy();
    return Buffer.concat(received).toString();
  };
  const limit = 5 * GIB - 5 * 1024 ** 2;
  expect(await earlyAnswer(limit + 1)).toStartWith("HTTP/1.1 413");
  for (const length of ["abc", "-1", "3x"]) expect(await earlyAnswer(length)).toStartWith("HTTP/1.1 400");
  // The limit itself is not refused by its length. This does not show that such an upload succeeds: it is cut off here,
  // and leaves nothing behind.
  expect(await earlyAnswer(limit)).not.toContain("413");
  await Bun.sleep(100);
  await refused(worker.publish(grant), -32004);
});

test("a checkpoint may be larger than any request, and can be stored for a job that fails", async () => {
  const { create, join } = await startPlane(defer);
  const worker = await join();
  await create();
  const grant = await worker.claimOne();
  expect(await upload(grant.checkpoint_upload, Buffer.concat([await checkpoint(), Buffer.alloc(150 * 1024 ** 2)]))).toBe(200);
  await worker.finish(grant, FAILED);
});
