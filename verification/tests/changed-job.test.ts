import { expect, test } from "bun:test";
import { branchName, commitId, gitRef, idempotencyKey, pullRequestUrl, repositoryUrl, timestamp } from "@nirvana/wire";
import type { Execution, Job, JobGetResult, JobId, WorkerTags, WorkspaceMeta } from "@nirvana/wire";
import { type Content, createWorker, runRef, snapshotRef } from "@nirvana/worker";
import { World } from "../src/changed-job-world.ts";
import { unpackCheckpoint } from "../src/checkpoint.ts";

const START = new Date("2026-03-04T05:06:07.000Z");
const later = (from: Date, seconds: number) => new Date(from.getTime() + seconds * 1000);
const stamp = (time: Date) => timestamp(time.toISOString());

const LEASE_TTL = 45;
const URL_TTL = 600;
const NOTIFY_INTERVAL = 7;
const CAPACITY = 3;
const VERSION = "7.8.9-scenario";
const WORKER_TOKEN = "worker-token-of-the-scenario";
const TAGS: WorkerTags = { os: "linux", arch: "arm64", agents: ["claude", "pi"], type: "sandbox", gpu: "none", role: "neutral" };

const REPO = repositoryUrl("https://example.test/team/project.git");
const JOB = {
  key: idempotencyKey("aaaaaaaa-0000-4000-8000-00000000000a"),
  title: "Preserve labels on export",
  prompt: "Keep every label when a board is exported, also the empty ones.",
  repo: REPO,
  base_ref: gitRef("development"),
  target_branch: branchName("release"),
  required_tags: { agents: ["pi"], os: ["linux", "macos"] },
  model: "pi-large-2",
  thinking_effort: "high",
  priority: 70,
  weight: 2,
  idle_timeout: 1800,
};

const BASE = commitId("b".repeat(40));
const HEAD = commitId("4e".repeat(20));
const PR = pullRequestUrl("https://example.test/team/project/pulls/4711");
const UPLOAD = { url: "https://storage.test/opaque?ticket=scenario", expires_at: stamp(later(START, 98_765)) };

const LAST_MESSAGE = "Labels are kept now. I left the importer alone.";
const JOB_SUMMARY = "Execution agent completed";
const PUBLISHER_SUMMARY = "Publishing agent completed";
const USAGE = { input_tokens: 1234, output_tokens: 567, cost_usd: 0.25 };
const FINAL_MESSAGE =
  "Export boards with their labels\n\nEvery label is written.\n\n---\n\nChecked with the export suite. Nothing is open.";

const JOB_RUN = runRef("run-of-the-job-agent");
const PUBLISHING_RUN = runRef("run-of-the-publisher");
const BASELINE = snapshotRef("snapshot-before-the-publisher");
const REMOVED = "src/legacy-export.ts";
const ADDED = "src/label-writer.ts";
const SNAPSHOT_FACTS = {
  differsFromBase: true,
  deletedFromBase: [REMOVED],
  uncommittedPaths: [REMOVED, "src/export.ts"],
  untrackedPaths: [ADDED],
  conflictedPaths: [],
  branchTip: BASE,
  head: { commit: BASE, message: "The base", isDescendantOfBase: true },
};

const content = (...chunks: readonly Uint8Array[]): Content => ({
  async *open() {
    for (const chunk of chunks) yield chunk.slice();
  },
});
async function read(source: Content): Promise<Uint8Array> {
  return new Uint8Array(Buffer.concat(await Array.fromAsync(source.open())));
}

/** None of it is UTF-8. */
const WORK_CHUNKS = [
  new Uint8Array([0xff, 0xfe, 0x00, 0x80]),
  new Uint8Array([0xc3, 0x28, 0x0a]),
  new Uint8Array([0xf0, 0x9f, 0xff, 0x01, 0x02]),
];
const WORK_BYTES = new Uint8Array([0xff, 0xfe, 0x00, 0x80, 0xc3, 0x28, 0x0a, 0xf0, 0x9f, 0xff, 0x01, 0x02]);
const SESSION = new Map([
  ["session.jsonl", new Uint8Array([0x7b, 0x7d, 0x0a])],
  ["tools/output/1.bin", new Uint8Array([0x00, 0xff, 0x10, 0x80])],
]);

test("a changed job goes from its submission to its completion", async () => {
  const world = new World({
    start: START,
    adminToken: "admin-token-of-the-scenario",
    workerToken: WORKER_TOKEN,
    origin: "https://control.test",
    upload: UPLOAD,
    leaseTtl: LEASE_TTL,
    checkpointUrlTtl: URL_TTL,
    notifyInterval: NOTIFY_INTERVAL,
  });
  const jobNow = (job: JobId) => world.admin("job_get", { job_id: job });
  const workersNow = async () => (await world.admin("worker_list", {})).items;

  // Wave 1: the worker registers, and claims from an empty queue.
  const added = await world.admin("worker_add", { host: "builder.test" });
  expect(added).toEqual({ worker_id: added.worker_id, host: "builder.test", token: WORKER_TOKEN });
  expect<string[]>(world.identities.made.workers).toEqual([added.worker_id]);

  const worker = createWorker(
    {
      token: added.token,
      version: VERSION,
      tags: TAGS,
      agents: TAGS.agents,
      capacity: CAPACITY,
      retry: { timeout: 2000, delay: 1000 },
      claimInterval: 300_000,
    },
    world.effects(),
  );
  worker.start();
  await world.settle();

  expect(world.tokens).toEqual([WORKER_TOKEN]);
  expect(world.sent("worker_subscribe")).toEqual([{ version: VERSION, tags: TAGS, capacity: CAPACITY }]);
  const claim = { tags: TAGS, capacity: CAPACITY, slots: CAPACITY, execution_ids: [] };
  expect(world.sent("lease_acquire")).toEqual([claim]);
  expect(world.replyTo("lease_acquire")).toEqual({ lease_ttl: LEASE_TTL, notify_interval: NOTIFY_INTERVAL, leases: [] });
  const idle = {
    id: added.worker_id,
    host: "builder.test",
    active: true,
    version: VERSION,
    tags: TAGS,
    capacity: CAPACITY,
    jobs: [],
  };
  expect(await workersNow()).toEqual([idle]);
  world.requireNone("before any job was created");

  // Wave 2: the job is submitted, announced and claimed.
  const { job_id: job } = await world.admin("job_create", JOB);
  expect<string[]>(world.identities.made.jobs).toEqual([job]);
  const { key: _key, ...submitted } = JOB;
  const queued: Job = { ...submitted, id: job, target_pr: null, reply_id: null, status: "queued", created_at: stamp(START) };
  expect(await jobNow(job)).toEqual({ job: queued, executions: [] });

  await world.settle();
  const notified = world.notifications.map(({ at, text }) => ({ at, frame: JSON.parse(text) }));
  const announcement = {
    jsonrpc: "2.0",
    method: "worker_notification",
    params: { subscription: world.replyTo("worker_subscribe"), result: { type: "job_available" } },
  };
  expect<object[]>(notified).toEqual([{ at: START, frame: announcement }]);
  await world.advanceTo(later(START, 6.999));
  expect(world.sent("lease_acquire")).toHaveLength(1);
  const claimed = world.holdReply("lease_acquire");
  const claimedAt = later(START, NOTIFY_INTERVAL);
  await world.advanceTo(claimedAt);
  expect(world.sent("lease_acquire")).toEqual([claim, claim]);

  const { leases } = claimed.result();
  const [execution, lease] = [leases[0]?.execution_id, leases[0]?.lease_id];
  if (!execution || !lease) throw world.failure("nothing was granted");
  expect<string[]>(world.identities.made.executions).toEqual([execution]);
  expect<string[]>(world.identities.made.leases).toEqual([lease]);
  const leaseEnd = stamp(later(claimedAt, LEASE_TTL));
  expect<object>(leases).toEqual([
    {
      lease_id: lease,
      execution_id: execution,
      expires_at: leaseEnd,
      checkpoint_upload: UPLOAD,
      job: { ...queued, status: "leased" },
    },
  ]);
  expect(world.grantedUploads).toEqual([{ execution, expiresAt: stamp(later(claimedAt, URL_TTL)), origin: "https://control.test" }]);

  const created: Execution = {
    id: execution,
    job_id: job,
    worker_id: added.worker_id,
    lease_id: lease,
    agent: null,
    agent_session_id: null,
    last_activity_at: stamp(claimedAt),
    workspace: null,
    publishing_at: null,
    branch: null,
    commit: null,
    pr: null,
    result: null,
    created_at: stamp(claimedAt),
  };
  expect(await jobNow(job)).toEqual({ job: { ...queued, status: "leased" }, executions: [created] });
  expect(await workersNow()).toEqual([{ ...idle, jobs: [job] }]);
  await world.nothingElse("the claim reply");
  claimed.deliver();

  // Wave 3: the worker prepares and runs the job agent.
  const granted = await world.nextSave("the grant", () => true);
  expect(granted.args).toMatchObject({ grant: leases[0], jobRun: null, publishingRun: null, settlement: null });
  await world.nothingElse("the save of the grant");
  granted.complete(null);

  const resolving = await world.next(world.resolve);
  expect(resolving.args).toEqual({ repo: REPO, ref: gitRef("development") });
  resolving.complete({ commit: BASE, isBranch: true, defaultBranch: branchName("main") });

  const preparing = await world.next(world.prepare);
  const { branch } = preparing.args;
  expect(preparing.args).toEqual({ execution, repo: REPO, base: BASE, baseRef: gitRef("development"), branch });
  expect<string[]>(["development", "main", "release", ""]).not.toContain(branch);
  const workspace: WorkspaceMeta = {
    driver: "worktree",
    path: "/isolated/workspace",
    branch,
    repoPath: "/isolated/mirror",
    baseSha: BASE,
    baseRef: gitRef("development"),
  };
  preparing.complete(workspace);

  const reservingJob = await world.next(world.reserve);
  expect(reservingJob.args).toStrictEqual({
    role: "job",
    execution,
    agent: "pi",
    prompt: JOB.prompt,
    model: JOB.model,
    thinkingEffort: JOB.thinking_effort,
  });
  reservingJob.complete(JOB_RUN);
  const reservedJob = await world.nextSave("the reserved job run", ({ jobRun }) => jobRun !== null);
  expect(reservedJob.args.jobRun).toEqual({ ref: JOB_RUN, stopReason: null });
  const begun = () => world.trace.flatMap((entry) => (entry.kind === "began" ? [entry.run] : []));
  await world.nothingElse("the save of the reserved job run");
  expect(begun()).toEqual([]);
  reservedJob.complete(null);
  await world.settle();
  expect(begun()).toEqual([JOB_RUN]);

  const started = world.holdReply("job_started");
  world.eventsOf(JOB_RUN).push({ type: "status", status: "session_started", session_id: "job-session" });
  const startPending = await world.nextSave("a pending job_started", ({ unanswered }) => unanswered?.method === "job_started");
  const startReport = startPending.args.unanswered?.params;
  expect(startReport).toEqual({
    key: expect.any(String),
    execution_id: execution,
    lease_id: lease,
    agent: "pi",
    agent_session_id: "job-session",
    workspace,
  });
  await world.nothingElse("the save of the pending job_started", "job_started");
  const startedAt = later(claimedAt, 1);
  await world.advanceTo(startedAt);
  startPending.complete(null);
  await world.settle();
  expect(world.sent("job_started")).toEqual([startReport ?? {}]);
  expect(started.result()).toEqual({ status: "ok" });
  const running: Execution = { ...created, last_activity_at: stamp(startedAt), agent: "pi", agent_session_id: "job-session", workspace };
  expect(await jobNow(job)).toEqual({ job: { ...queued, status: "running" }, executions: [running] });

  // The reply to job_started is held from here until the worker can do nothing more without it.
  const events = world.eventsOf(JOB_RUN);
  events.push({ type: "message", text: LAST_MESSAGE });
  events.push({ type: "usage", ...USAGE });
  events.push({ type: "result", outcome: "completed", summary: JOB_SUMMARY });
  world.releaseWhenBlocked(started);
  const isStartDelivered = () => world.trace.some((entry) => entry.kind === "delivered" && entry.method === "job_started");

  const outcome = await world.nextSave("the outcome of the job agent", (record) => record.job.end !== null);
  const jobOutcome = {
    sessionId: "job-session",
    usage: USAGE,
    lastMessage: LAST_MESSAGE,
    end: { kind: "completed", summary: JOB_SUMMARY },
  } as const;
  expect(outcome.args).toMatchObject({ agent: "pi", job: jobOutcome, jobRun: { ref: JOB_RUN, stopReason: "outcome" }, settlement: null });
  await world.nothingElse("the save of the outcome");
  outcome.complete(null);

  const stoppingJob = await world.next(world.stop);
  expect(stoppingJob.args).toBe(JOB_RUN);
  await world.nothingElse("the stop of the job run");
  stoppingJob.complete(null);
  const jobCleared = await world.nextSave("anything after the stop of the job run", () => true);
  expect(jobCleared.args.jobRun).toBeNull();
  expect(jobCleared.args).toMatchObject({ job: jobOutcome, jobRun: null, publishingRun: null, baseline: null });
  await world.nothingElse("the save that clears the job run");
  jobCleared.complete(null);

  await world.settle();
  expect(world.sent("job_publishing")).toEqual([]);
  expect(isStartDelivered()).toBe(false);

  const snapshotting = await world.next(world.snapshot);
  expect(snapshotting.args).toBe(execution);
  snapshotting.complete({ ref: BASELINE, facts: SNAPSHOT_FACTS });
  const based = await world.nextSave("the baseline", ({ baseline }) => baseline !== null);
  expect(based.args).toMatchObject({ baseline: { ref: BASELINE, facts: SNAPSHOT_FACTS }, job: jobOutcome, publishingRun: null });
  await world.nothingElse("the save of the baseline");
  based.complete(null);

  // Wave 4: the publisher commits the work, which is stored as a checkpoint.
  const reservingPublisher = await world.next(world.reserve);
  const { prompt } = reservingPublisher.args;
  expect(reservingPublisher.args).toStrictEqual({ role: "publishing", execution, agent: "pi", prompt, workExecution: execution, branch });
  for (const part of [LAST_MESSAGE, branch, `Nirvana-Execution: ${execution}`]) expect(prompt).toContain(part);
  reservingPublisher.complete(PUBLISHING_RUN);
  const reservedPublisher = await world.nextSave("the reserved publishing run", ({ publishingRun }) => publishingRun !== null);
  expect(reservedPublisher.args).toMatchObject({ jobRun: null, publishingRun: { ref: PUBLISHING_RUN, stopReason: null } });
  await world.nothingElse("the save of the reserved publishing run");
  expect(begun()).toEqual([JOB_RUN]);
  reservedPublisher.complete(null);
  await world.settle();
  expect(begun()).toEqual([JOB_RUN, PUBLISHING_RUN]);

  const publisher = world.eventsOf(PUBLISHING_RUN);
  publisher.push({ type: "status", status: "session_started", session_id: "publisher-session" });
  publisher.push({ type: "result", outcome: "completed", summary: PUBLISHER_SUMMARY });
  const stoppingPublisher = await world.next(world.stop);
  expect(stoppingPublisher.args).toBe(PUBLISHING_RUN);
  await world.nothingElse("the stop of the publishing run");
  stoppingPublisher.complete(null);
  const publisherCleared = await world.nextSave("anything after the stop of the publishing run", () => true);
  expect(publisherCleared.args.publishingRun).toBeNull();
  expect(publisherCleared.args).toMatchObject({ job: jobOutcome, jobRun: null, publishingRun: null, baseline: { ref: BASELINE } });
  await world.nothingElse("the save that clears the publishing run");
  publisherCleared.complete(null);

  const inspecting = await world.next(world.inspect);
  expect(inspecting.args).toEqual({ execution, baseline: BASELINE });
  inspecting.complete({
    differsFromBase: true,
    deletedFromBase: [REMOVED],
    deletedSinceSnapshot: [],
    uncommittedPaths: [],
    untrackedPaths: [],
    conflictedPaths: [],
    branchTip: HEAD,
    head: { commit: HEAD, message: `${FINAL_MESSAGE}\n\nNirvana-Execution: ${execution}\n`, isDescendantOfBase: true },
  });

  world.exportWork.answerOnce(() => content(...WORK_CHUNKS));
  world.transcript.answerOnce(() => [...SESSION].map(([path, bytes]) => ({ path, content: content(bytes) })));
  const uploading = await world.next(world.upload);
  expect(world.exportWork.requests).toEqual([{ execution, base: BASE, head: HEAD }]);
  expect(world.transcript.requests).toEqual([{ execution, session: "job-session" }]);
  expect(uploading.args.destination).toEqual(UPLOAD);
  const checkpoint = await unpackCheckpoint(await read(uploading.args.archive));
  expect(checkpoint.base).toBe(BASE);
  expect(checkpoint.transcript).toEqual(SESSION);
  expect(checkpoint.result).toEqual({
    agent: "pi",
    agent_session_id: "job-session",
    end: { kind: "completed", summary: JOB_SUMMARY, usage: USAGE },
  });
  expect(checkpoint.bundle).toEqual({ kind: "present", bytes: WORK_BYTES });
  await world.nothingElse("the upload", "job_publishing");
  expect((await jobNow(job)).job.status).toBe("running");
  uploading.complete(200);

  const publishing = world.holdReply("job_publishing");
  const publishPending = await world.nextSave("a pending job_publishing", ({ unanswered }) => unanswered?.method === "job_publishing");
  const publishReport = publishPending.args.unanswered?.params;
  expect(publishReport).toEqual({ key: expect.any(String), execution_id: execution, lease_id: lease });
  expect(publishReport?.key).not.toBe(startReport?.key);
  await world.nothingElse("the save of the pending job_publishing", "job_publishing");
  const publishedAt = later(startedAt, 1);
  await world.advanceTo(publishedAt);
  publishPending.complete(null);

  const looking = await world.next(world.exists);
  expect(world.sent("job_publishing")).toEqual([publishReport ?? {}]);
  const publishingSent = world.positionOf("job_publishing was sent", (entry) => entry.kind === "sent" && entry.method === "job_publishing");
  const startDelivered = world.positionOf(
    "the reply to job_started was delivered before job_publishing was sent",
    (entry) => entry.kind === "delivered" && entry.method === "job_started",
  );
  expect(startDelivered).toBeLessThan(publishingSent);
  // Only here, so that a worker which takes the start for answered is seen by what it does then.
  expect<object | null>(jobCleared.args.unanswered).toEqual({ method: "job_started", params: startReport });
  expect(looking.args).toBe(execution);
  // The journal does not wait for the control plane, so a write that comes too early is judged below, by what follows it.
  const savesDuringLookup = await world.heldSaves("the lookup of the checkpoint");
  const undecided = await jobNow(job);
  expect(undecided.job.status).toBe("running");
  expect(undecided.executions[0]?.publishing_at).toBeNull();
  expect(world.trace.some((entry) => entry.kind === "generated" && entry.method === "job_publishing")).toBe(false);
  looking.complete(true);

  await world.settle();
  expect(publishing.result()).toEqual({});
  const published: Execution = { ...running, last_activity_at: stamp(publishedAt), publishing_at: stamp(publishedAt) };
  expect(await jobNow(job)).toEqual({ job: { ...queued, status: "publishing" }, executions: [published] });
  const savesBeforeReply = await world.finishSaves();
  expect(world.push.requests).toEqual([]);
  expect({ savesDuringLookup, savesBeforeReply }).toEqual({ savesDuringLookup: 0, savesBeforeReply: 0 });
  expect(world.violations).toEqual([]);
  await world.nothingElse("the reply to job_publishing");

  // Wave 5: the work is pushed, the pull request made, and the job settled.
  publishing.deliver();
  const pushing = await world.next(world.push);
  const { work, ...pushed } = pushing.args;
  expect(pushed).toEqual({ repo: REPO, branch, commit: HEAD });
  if (!work) throw world.failure("the push has no work");
  expect(work.base).toBe(BASE);
  expect(await read(work.content)).toEqual(WORK_BYTES);
  expect(await read(work.content)).toEqual(WORK_BYTES);
  await world.nothingElse("the push");
  pushing.complete("pushed");

  const creating = await world.next(world.create);
  expect(creating.args).toStrictEqual({
    repo: REPO,
    branch,
    base: branchName("release"),
    title: "Preserve labels on export",
    body: FINAL_MESSAGE,
    draft: false,
  });
  await world.nothingElse("the creation of the pull request", "job_finished");
  creating.complete({
    kind: "created",
    pr: {
      url: PR,
      open: true,
      draft: false,
      is_from_fork: false,
      branch,
      base: branchName("release"),
      commit: HEAD,
      body: FINAL_MESSAGE,
    },
  });

  const destroying = await world.next(world.destroy);
  expect(destroying.args).toBe(execution);
  await world.nothingElse("the destruction of the workspace", "job_finished");
  destroying.complete(null);
  const settled = await world.nextSave("anything after the destruction of the workspace", () => true);
  const finishReport = settled.args.settlement;
  expect(finishReport).toEqual({
    key: expect.any(String),
    execution_id: execution,
    lease_id: lease,
    result: { reason: "completed", summary: FINAL_MESSAGE, usage: USAGE, commit: HEAD, pr: PR },
  });
  expect(new Set([startReport?.key, publishReport?.key, finishReport?.key]).size).toBe(3);
  expect(settled.args).toMatchObject({ job: jobOutcome, jobRun: null, publishingRun: null, unanswered: null });
  await world.nothingElse("the save of the settlement", "job_finished");
  const finished = world.holdReply("job_finished");
  const finishedAt = later(publishedAt, 1);
  await world.advanceTo(finishedAt);
  settled.complete(null);

  await world.settle();
  expect(world.sent("job_finished")).toEqual([finishReport ?? {}]);
  expect(finished.result()).toEqual({});
  const completed: JobGetResult = {
    job: { ...queued, status: "completed" },
    executions: [
      {
        ...published,
        last_activity_at: stamp(finishedAt),
        branch,
        commit: HEAD,
        pr: PR,
        result: {
          agent: "pi",
          job,
          reason: "completed",
          summary: FINAL_MESSAGE,
          usage: USAGE,
          agent_session_id: "job-session",
          pr: PR,
          commit: HEAD,
        },
      },
    ],
  };
  expect(await jobNow(job)).toEqual(completed);
  expect(await workersNow()).toEqual([idle]);
  await world.nothingElse("the reply to job_finished");
  expect(world.sent("lease_acquire")).toHaveLength(2);

  finished.deliver();
  const removing = await world.next(world.remove);
  expect(removing.args).toBe(execution);
  removing.complete(null);
  await world.settle();
  expect(world.sent("lease_acquire")).toEqual([claim, claim, claim]);
  expect(world.replyTo("lease_acquire").leases).toEqual([]);

  let isStopped = false;
  const stopped = worker.stop().then(() => {
    isStopped = true;
  });
  await world.settle();
  if (!isStopped) throw world.failure("the worker has not stopped");
  await stopped;

  world.requireNone("after the worker has stopped");
  expect(world.time.scheduled).toBe(0);
  expect(world.messages.entries.filter(({ level }) => level !== "info")).toEqual([]);
  expect(world.violations).toEqual([]);
  expect(world.notifications).toHaveLength(1);
  expect(await jobNow(job)).toEqual(completed);
  expect(await workersNow()).toEqual([{ ...idle, active: false }]);
  const requests = {
    resolve: world.resolve,
    prepare: world.prepare,
    snapshot: world.snapshot,
    inspect: world.inspect,
    exportWork: world.exportWork,
    transcript: world.transcript,
    upload: world.upload,
    exists: world.exists,
    push: world.push,
    create: world.create,
    destroy: world.destroy,
    remove: world.remove,
  };
  for (const [name, { requests: made, unusedAnswers }] of Object.entries(requests)) {
    expect([name, made.length, unusedAnswers]).toEqual([name, 1, 0]);
  }
  expect(world.reserve.requests).toHaveLength(2);
  expect(world.stop.requests).toEqual([JOB_RUN, PUBLISHING_RUN]);
  expect(begun()).toEqual([JOB_RUN, PUBLISHING_RUN]);
  for (const method of ["worker_subscribe", "job_started", "job_publishing", "job_finished"] as const) {
    expect(world.sent(method)).toHaveLength(1);
  }
  expect(world.sent("lease_renew")).toEqual([]);
});
