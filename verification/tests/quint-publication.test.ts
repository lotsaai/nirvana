import { expect } from "bun:test";
import { branchName, gitRef, type BranchName, type ExecutionId, type PullRequest } from "@nirvana/wire";
import { z } from "zod";
import { suite, tag } from "../src/quint-connect.ts";
import { gate, FOREVER, useWorlds, branchIn, type Worker } from "../src/world.ts";
import {
  session,
  jobRuns,
  publisherRuns,
  asks,
  done,
  writes,
  commits,
  PUBLISH,
  MAIN,
  MESSAGE,
  fails,
  hang,
  type AgentRun,
  type AgentStep,
} from "../src/script.ts";
const startWorld = useWorlds();
const model = z.object({
  job: z.object({
    lease: tag,
    grant: tag,
    work: tag,
    stored: z.object({ bundle: tag }),
    result: z.object({ commit: tag, pr: z.object({ status: tag }) }),
  }),
  locals: z.map(tag, z.object({ phase: tag })),
  forge: z.object({ tip: tag, pr: z.object({ status: tag }) }),
});
suite("publication", model, async (steps) => {
  const events = steps.map((s) => s.action);
  const end = steps.at(-1)?.state;
  if (!end) throw new Error("empty publication trace");
  const world = await startWorld({ leaseTtlSeconds: 2 });
  const { startWorker, admin, create, settled, until, remote, forge, storage, executionOf } = world;
  const draft = events[0]?.includes("Draft") === true;
  const question = events[0]?.includes("true");
  const asker = await startWorker({
    script: [jobRuns({ steps: draft ? [session(), writes("draft", "draft")] : [session()], end: asks }), publisherRuns(PUBLISH)],
  });
  const asked = await settled(await create());
  expect(asked.job.status).toBe("input_required");
  expect(asked.last.pr !== null).toBe(draft);
  await asker.daemon.stop();
  const { job_id: job, reply_id } = await admin.call("question_reply", { job_id: asked.job.id, text: "yes" });
  const change = events.includes("resumeWork(A, Changes)");
  const failed = end.job.lease === "Failed";
  const expires = events.indexOf("expire");
  const claims = events.filter((s) => s.startsWith("claim("));
  const beforePublish = expires !== -1 && expires < events.indexOf("send(A)");
  const firstPush = events.indexOf("push(A, PushAck)");
  const external = events.indexOf("externalPush");
  const replacementMerge = claims.length > 0 && external > expires;
  const race = replacementMerge || (firstPush > expires && firstPush < events.indexOf("push(B, PushAck)"));
  const beforePush = gate(),
    secondPush = gate(),
    publish = gate(),
    prGate = gate(),
    secondPr = gate();
  const mergeMessage = `${MESSAGE}\n\nMerged`;
  const script: AgentRun[] = [];
  const merges: AgentRun[] = [];
  const faults = events.filter((s) => s.startsWith("pr(") && s.includes("Bad"));
  const jobScript = jobRuns({
    steps: change ? [writes("answer", "yes"), { kind: "delete_file", path: "old.txt" }] : [],
    end: question ? asks : done(),
  });
  const compose = (code: string, merging: boolean, branch?: BranchName, replacement?: ExecutionId): AgentRun => {
    const input: AgentStep[] = [session("publisher")];
    if (merging) {
      if (!branch) throw new Error("missing branch");
      input.push({
        kind: "merge",
        theirs: gitRef(`refs/remotes/origin/${branch}`),
        commit: { message: code === "BadMessage" ? "" : mergeMessage, resolutions: {} },
      });
      if (code === "BadTrailer") {
        if (!replacement) throw new Error("missing replacement execution");
        input.push(writes("trailer", "wrong"), {
          kind: "commit",
          trailer: false,
          message: `${mergeMessage}\n\nNirvana-Execution: ${replacement}`,
        });
      }
    }
    if (code === "ExtraDeleted") input.push({ kind: "delete_file", path: "a.txt" });
    if (code === "Dirty") input.push(writes("dirty", "dirty"));
    else if (!merging || code === "ExtraDeleted") input.push(commits());
    return { steps: input, end: code === "ToolError" || code === "ResumeLimit" ? fails(code) : done() };
  };
  for (const [i, s] of steps.entries())
    if (s.action.startsWith("compose(A,") && (external < 0 || i < external))
      script.push(compose(s.action.split(", ")[1]?.slice(0, -1) ?? "", false));
  if (failed && script.length === 2) while (script.length < 4) script.push(getLast(script));
  const bad: Record<string, Partial<PullRequest>> = {
    BadOpen: { open: false },
    BadHead: { commit: world.base },
    BadBranch: { branch: branchName("wrong") },
    BadBase: { base: branchName("wrong") },
    BadBody: { body: "wrong" },
    BadDraft: { draft: true },
  };
  if (faults.length) {
    for (let i = 0; i < 4; i++) {
      const code = faults[Math.min(i, faults.length - 1)]?.split(", ")[1]?.slice(0, -1);
      if (!code || !bad[code]) throw new Error("unexpected PR fault");
      forge.alterNext(i === 0 ? "forge_create_pr" : "forge_find_pr", bad[code]);
      if (i > 0) forge.alterNext("forge_update_pr", bad[code]);
    }
  }
  const inspect = events.filter((s) => s.startsWith("inspect(B, TransferExhausted")).length;
  const a = await startWorker({
    script: [jobScript, { role: "publishing", execution: "any", runs: script }],
    retryDelayMs: 50,
    httpTimeoutMs: 10000,
    faults: ({ network, machine }) => {
      if (events.includes("resumeDownloadFailed(A)")) machine.failTransfers("GET", 400);
      if (events.includes("upload(A, StorageError)")) machine.failTransfers("PUT", 400, 400);
      if (events.includes("upload(A, TransferExhausted)")) machine.failTransfers("PUT", ...Array.from({ length: 15 }, () => 503 as const));
      if (events.includes("upload(A, StoreReplyLost)")) machine.failNext("transfer.upload", { loseResponse: true });
      if (events.includes("control(A, false)")) network.failNext("job_publishing", { kind: "drop_connection" });
      if (beforePublish || !events.includes("send(A)")) network.failNext("job_publishing", { kind: "hold_call", until: publish.promise });
      if (events.includes("push(A, PushError)"))
        for (let i = 0; i < 3; i++) machine.failNext("repository.push", { error: new Error("push failed") });
      if (events.includes("push(A, PushReplyLost)")) machine.failNext("repository.push", { loseResponse: true });
      else if (change) machine.failNext("repository.push", { until: beforePush.promise });
      else if (claims.length) network.failNext("job_publishing", { kind: "hold_response", until: FOREVER });
      if (events.includes("pr(A, PrReplyLost)")) machine.failNext("forge.create", { loseResponse: true });
      if (race) machine.failNext("forge.create", { until: prGate.promise });
      if (faults.length && end.job.lease === "Active") network.failNext("job_finished", { kind: "hold_call", until: FOREVER });
    },
  });
  const work = await executionOf(job);
  const effect = async (w: Worker, e: string, n = 1) => until(e, () => (w.machine.countOf(e) >= n ? true : null));
  try {
    if (!events.includes("resumeDownloadFailed(A)")) {
      await until("resumed question", () => a.machine.jobRunsOf(work.id)[0] ?? null);
      expect(a.machine.jobRunsOf(work.id)[0]).toMatchObject({ session: "session-1", reply: { reply_id, text: "yes" } });
    }
    let holder = a;
    let originalPr: PullRequest | null = null;
    if (beforePublish || (end.job.lease === "Active" && end.job.work === "Unassigned")) {
      await world.callOf(a, "job_publishing");
      expect(storage.objects.has(work.id)).toBe(true);
      if (beforePublish) {
        a.network.goOffline();
        await world.expireLease(job);
        expect((await world.jobOf(job)).status).toBe("queued");
        if (!claims.length) {
          a.network.goOnline();
          publish.resolve(null);
          await world.statusIs(job, "publishing");
        }
      }
    }
    if (
      change &&
      events.includes("send(A)") &&
      script.length === 1 &&
      !beforePublish &&
      !events.includes("upload(A, StorageError)") &&
      !events.includes("upload(A, TransferExhausted)")
    ) {
      if (events.includes("push(A, PushReplyLost)")) await effect(a, "repository.push");
      else await effect(a, "repository.push", events.includes("push(A, PushError)") ? 4 : 1);
      const branch = branchIn(await executionOf(job));
      expect((await world.jobOf(job)).status).toBe("publishing");
      if (external !== -1 && (!race || external < expires)) remote.pushCommit(branch, { message: "external", files: { external: "kept" } });
      if (!claims.length && external !== -1) {
        for (const event of events.slice(external))
          if (event.startsWith("compose(")) merges.push(compose(event.split(", ")[1]?.slice(0, -1) ?? "", true, branch));
        if (failed && merges.length) while (merges.length < 4) merges.push(getLast(merges));
        script.push(...merges);
      }
      if (draft && events.includes("closePr")) {
        if (!asked.last.pr) throw new Error("missing target PR");
        forge.close(asked.last.pr);
      }
      if ((!claims.length && end.job.lease !== "Active") || faults.length || events.includes("pr(A, PrReplyLost)"))
        beforePush.resolve(null);
      if (events.includes("pr(A, PrReplyLost)")) {
        await effect(a, "forge.create");
        originalPr = await forge.provider.find({ repo: remote.url, branch }, new AbortController().signal);
        if (!originalPr) throw new Error("missing PR after lost create reply");
      }
      if (events.includes("control(A, false)")) expect(a.network.callsOf("job_publishing")).toHaveLength(2);
      if (events.includes("upload(A, StoreReplyLost)")) expect(a.machine.countOf("transfer.upload")).toBeGreaterThan(1);
    }
    if (claims.length) {
      if (!beforePublish) {
        await world.statusIs(job, "publishing");
        if (race) {
          a.machine.suspendedMs = 2000;
          world.time.suspendClients(2000);
        } else {
          a.network.goOffline();
          await world.expireLease(job);
        }
      }
      const branch = branchIn(await executionOf(job));
      if (originalPr && events.includes("closePr")) forge.close(originalPr.url);
      if (events.includes("inspect(B, Stored, false)") && end.forge.tip === "NoCommit" && change) remote.seed({ new: "unrelated" });
      if (claims[0] === "claim(B, false)") {
        const peer = await world.joinByHand();
        expect((await peer.claimOne()).publishing?.work_execution_id).toBe(work.id);
        await world.expireLease(job);
      } else {
        if (end.locals.get("B")?.phase === "ResolveConflict") merges.push({ steps: [session()], end: hang });
        holder = await startWorker({
          script: beforePublish ? [jobScript, publisherRuns(PUBLISH)] : [{ role: "publishing", execution: "any", runs: merges }],
          faults: ({ machine }) => {
            if (inspect) machine.failTransfers("GET", ...Array.from({ length: inspect === 1 ? 3 : 12 }, () => 503 as const));
            if (events.includes("inspect(B, StorageError, true)")) machine.failTransfers("GET", 400);
            if (race || claims.length === 2 || beforePublish) machine.failNext("repository.push", { until: secondPush.promise });
            if (race) machine.failNext("forge.create", { until: secondPr.promise });
            if (race && claims.length === 2) machine.failNext("forge.find", { until: FOREVER });
          },
        });
        const next = await executionOf(job, 2);
        expect(next.worker_id).toBe(holder.id);
        for (const event of events)
          if (event.startsWith("compose(B,") && !beforePublish)
            merges.push(compose(event.split(", ")[1]?.slice(0, -1) ?? "", true, branch, next.id));
        if (beforePublish) {
          await effect(holder, "repository.push");
          expect(holder.machine.jobRunsOf(next.id)[0]?.session).toBe("session-1");
        } else expect(holder.machine.jobRunsOf(next.id)).toEqual([]);
        if (race) {
          await effect(holder, "repository.push");
          if (replacementMerge) {
            remote.pushCommit(branch, { message: "external", files: { external: "kept" } });
            secondPush.resolve(null);
            await effect(holder, end.job.lease === "Active" ? "forge.create" : "forge.find");
          }
          if (events.includes("pr(A, PrAck)")) {
            beforePush.resolve(null);
            await effect(a, "forge.create");
            if (!replacementMerge) {
              secondPush.resolve(null);
              await effect(holder, "forge.create");
            }
            prGate.resolve(null);
            await world.callOf(a, "job_finished");
            if (!replacementMerge) secondPr.resolve(null);
          }
        }
        if (claims.length === 2) {
          if (race) {
            remote.pushCommit(branch, { message: "later", files: { later: "kept" } });
          } else await effect(holder, "repository.push");
          holder.daemon.kill();
          await world.expireLease(job);
        }
      }
      if (claims[1] === "claim(A, true)") {
        holder = a;
        if (end.locals.get("A")?.phase === "InspectState") a.machine.failNext("transfer.download", { until: FOREVER });
        if (!race) a.network.goOnline();
        expect((await executionOf(job, 3)).worker_id).toBe(a.id);
      }
      if (end.locals.get("B")?.phase === "ResolveConflict")
        await until("merge requested", () => holder.machine.publishingRunsOf(work.id)[0] ?? null);
      if (end.locals.get("A")?.phase === "InspectState") await effect(holder, "transfer.download", 2);
    }
    if (end.job.lease === "Active") {
      if (faults.length) {
        const call = await world.callOf(holder, "job_finished");
        expect(call.params.result.reason).toBe("failed");
      }
      const observed = await world.get(job);
      expect(observed.job.status).toBe(end.job.work === "Unassigned" ? "running" : "publishing");
      expect(observed.executions).toHaveLength(Number(end.job.grant.slice(1)));
      if (end.forge.tip === "NoCommit") expect(remote.branches()).toEqual([MAIN]);
      if (end.forge.tip === "M2") {
        const tip = remote.history(branchIn(observed.executions[0] ?? work))[0];
        expect(tip?.parents).toHaveLength(2);
        expect(tip?.executions).toEqual([work.id]);
        expect(holder.machine.publishingRunsOf(work.id)).toHaveLength(merges.length);
      }
      if (race && end.forge.pr.status === "Missing") expect(forge.calls.some((call) => call.method === "forge_create_pr")).toBe(false);
    } else {
      const { last, job: actual, executions } = await settled(job, 60000);
      expect<string>(actual.status).toBe(end.job.lease === "InputRequired" ? "input_required" : end.job.lease.toLowerCase());
      expect(executions).toHaveLength(Number(end.job.grant.slice(1)));
      expect(last.worker_id).toBe(holder.id);
      if (originalPr) {
        expect(last.pr === originalPr.url).toBe(!events.includes("closePr"));
        expect(forge.pullRequest(originalPr.url).open).toBe(!events.includes("closePr"));
      }
      if (draft && events.includes("closePr") && asked.last.pr) expect(forge.pullRequest(asked.last.pr).open).toBe(false);
      expect(last.commit !== null).toBe(end.job.result.commit !== "NoCommit");
      if (last.commit) {
        const branch = branchIn(await executionOf(job));
        expect(remote.newestCommitOf(branch, work.id)?.id).toBe(last.commit);
        expect(remote.readFile(last.commit, "old.txt")).toBeNull();
        expect(remote.readFile(last.commit, "answer")).toBe("yes");
        if (end.job.result.commit.startsWith("M")) expect(remote.commits.get(last.commit).parents).toHaveLength(2);
        if (end.forge.tip === "LaterExternal" && last.pr) {
          expect(remote.history(branch)[0]?.parents).toEqual([last.commit]);
          expect(forge.pullRequest(last.pr)).toMatchObject({ body: mergeMessage, commit: remote.tip(branch) });
        }
      }
      if (!failed) {
        expect(last.pr !== null).toBe(end.job.result.pr.status !== "Missing");
        if (last.pr) {
          const receipt = forge.pullRequest(last.pr);
          expect(receipt.open).toBe(true);
          expect(receipt.draft).toBe(end.job.result.pr.status === "DraftPr");
          if (draft) expect(asked.last.pr).toBe(last.pr);
        }
      }
      if (end.job.work !== "Unassigned") expect(storage.objects.has(work.id)).toBe(true);
    }
  } finally {
    for (const g of [beforePush, secondPush, publish]) g.resolve(null);
  }
});
function getLast(runs: AgentRun[]) {
  const last = runs.at(-1);
  if (!last) throw new Error("missing retry input");
  return last;
}
