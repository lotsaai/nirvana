import { expect, test } from "bun:test";
import { unpackCheckpoint } from "../src/checkpoint.ts";
import { ASKING, COMMIT, COMPLETED, FAILED, refused, startPlane } from "../src/plane.ts";

test("job_publishing needs the checkpoint of its own execution", async () => {
  const { create, join, jobOf, storage, upload } = await startPlane();
  const worker = await join();
  await create();
  const job = await create();
  const [neighbour, grant] = await worker.claim();
  if (!neighbour || !grant) throw new Error("expected two leases");
  await upload(neighbour.checkpoint_upload);
  await worker.start(grant);
  await refused(worker.publish(grant), -32004);
  expect(storage.lookups).toEqual([grant.execution_id]);
  expect((await jobOf(job)).status).toBe("running");
  expect(await upload(grant.checkpoint_upload)).toBe(200);
  expect(await worker.publish(grant)).toEqual({});
  expect((await jobOf(job)).status).toBe("publishing");
});

test("a replacement is given the checkpoint as it was stored", async () => {
  const { create, join, storage, expiry } = await startPlane({ leaseTtlSeconds: 1 });
  const worker = await join();
  await create();
  await expiry(await worker.claimAndPublish());
  const { publishing } = await worker.claimOne();
  const stored = storage.get(publishing?.checkpoint_download.url ?? "");
  if (typeof stored === "number") throw new Error(`HTTP ${stored}`);
  expect(await unpackCheckpoint(stored)).toMatchObject({ base: COMMIT, bundle: { kind: "empty" } });
});

test("each URL is asked for one operation on one execution, for the configured time and the origin of the worker", async () => {
  const { create, join, storage } = await startPlane({ checkpointUrlTtlSeconds: 77 });
  const worker = await join();
  await create();
  await create();
  const grants = await worker.claim();
  const expiresAt = "2026-03-04T05:07:24.000Z";
  const origin = "https://control.test";
  expect<object[]>([...storage.grants.values()]).toEqual(
    grants.map(({ execution_id }) => ({ operation: "upload", execution: execution_id, expiresAt, origin })),
  );
  for (const { checkpoint_upload } of grants) expect<string>(checkpoint_upload.expires_at).toBe(expiresAt);
});

test("a renewal gives a fresh upload URL", async () => {
  const { create, join, upload, expiry } = await startPlane({ checkpointUrlTtlSeconds: 1 });
  const worker = await join();
  await create();
  const grant = await worker.claimOne();
  await expiry(grant.checkpoint_upload);
  expect(await upload(grant.checkpoint_upload)).toBe(403);
  const { checkpoint_upload: fresh } = await worker.renew(grant);
  expect(await upload(fresh ?? grant.checkpoint_upload)).toBe(200);
});

test("a renewal gives a fresh download URL", async () => {
  const { admin, create, join, storage, expiry, expectCheckpoint } = await startPlane({ checkpointUrlTtlSeconds: 1 });
  const worker = await join();
  const job = await create();
  const asking = await worker.claimAndPublish("question");
  await worker.finish(asking, ASKING);
  await admin.call("question_reply", { job_id: job, text: "The first" });
  const continued = await worker.claimOne();
  const download = continued.resume?.checkpoint_download;
  if (!download) throw new Error("expected a download");
  await expiry(download);
  expect(storage.get(download.url)).toBe(403);
  const { checkpoint_download: fresh } = await worker.renew(continued);
  expectCheckpoint(fresh, worker.archives.get(asking.execution_id));
});

test("a checkpoint can be stored for a job that fails", async () => {
  const { create, join, upload, jobOf } = await startPlane();
  const worker = await join();
  const job = await create();
  const grant = await worker.claimOne();
  expect(await upload(grant.checkpoint_upload)).toBe(200);
  await worker.finish(grant, FAILED);
  expect((await jobOf(job)).status).toBe("failed");
});

test("storage is only asked when everything else allows the publication", async () => {
  const { create, join, connect, storage, expiry, newKey, idsOf } = await startPlane({ leaseTtlSeconds: 1 });
  const worker = await join();
  const stranger = await join();
  await create();
  const grant = await worker.claimOne();
  const key = newKey();
  // An outage would otherwise hide each of these.
  storage.lookupFailure = new Error("the storage is down");
  await refused(worker.publish(grant), -32004);
  await worker.start(grant);
  await refused(stranger.publish(grant), -32005);
  await refused((await connect(worker.token)).call("job_publishing", idsOf(grant)), -32003);
  expect(storage.lookups).toEqual([]);
  await refused(worker.publish(grant, key), -32603);
  expect(storage.lookups).toEqual([grant.execution_id]);
  await expiry(grant);
  await refused(worker.publish(grant, key), -32002);
  expect(await worker.renew(grant)).toMatchObject({ status: "active" });

  storage.lookupFailure = null;
  const { checkpoint_upload: fresh } = await worker.renew(grant);
  storage.put(fresh?.url ?? "", new Uint8Array([1]));
  await worker.publish(grant, key);
  storage.lookupFailure = new Error("the storage is down");
  // What was decided before needs no storage any more.
  expect(await worker.publish(grant, key)).toEqual({});
  await worker.finish(grant, COMPLETED);
  await refused(worker.publish(grant, key), -32001);
  expect(storage.lookups).toHaveLength(2);
});

test.each([true, false])("everything is checked again after the lookup, whatever it finds (%p)", async (isStored) => {
  const { create, join, jobOf, storage, upload, time, expiry } = await startPlane({ leaseTtlSeconds: 2 });
  const worker = await join();
  const other = await join();
  const job = await create();
  const grant = await worker.claimOne();
  await worker.start(grant);
  if (isStored) await upload(grant.checkpoint_upload);

  const gate = Promise.withResolvers<null>();
  storage.lookupGate = gate.promise;
  const answered = { is: false };
  const publishing = refused(worker.publish(grant), -32001).finally(() => {
    answered.is = true;
  });
  await time.settle();
  // It has come as far as the lookup, and waits there.
  expect([storage.lookups, answered.is]).toEqual([[grant.execution_id], false]);
  // An independent request is answered meanwhile, and the lookup has renewed nothing.
  expect((await jobOf(job)).status).toBe("running");
  await expiry(grant);
  const taken = await other.claimOne();
  expect(taken.job.id).toBe(job);
  await time.settle();
  expect(answered.is).toBe(false);
  gate.resolve(null);
  await publishing;
  expect((await jobOf(job)).status).toBe("leased");
  await other.finish(taken, FAILED);
});

test("a publication without its checkpoint is refused, and still renews the lease", async () => {
  const leaseTtlSeconds = 2;
  const { create, join, jobOf, reach, now } = await startPlane({ leaseTtlSeconds });
  const worker = await join();
  const job = await create();
  const grant = await worker.claimOne();
  await worker.start(grant);
  await reach(Date.parse(grant.expires_at) - 1);
  await refused(worker.publish(grant), -32004);
  const renewedUntil = now() + leaseTtlSeconds * 1000;
  await reach(renewedUntil - 1);
  expect((await jobOf(job)).status).toBe("running");
  await reach(renewedUntil);
  expect((await jobOf(job)).status).toBe("queued");
});
