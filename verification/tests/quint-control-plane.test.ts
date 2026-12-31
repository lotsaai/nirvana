import { expect } from "bun:test";
import { branchName, pullRequestUrl, type CommentId, type JobId, type LeaseGrant } from "@nirvana/wire";
import { z } from "zod";
import { ASKING, CANCELLED, COMMIT, COMPLETED, FAILED, JOB, REPO, TAGS, refused, startPlane } from "../src/plane.ts";
import { get, suite, tag } from "../src/quint-connect.ts";

const model = z.object({
  queue: z.map(tag, z.object({ status: tag, lease: tag, grant: tag, started: z.set(tag), work: tag })),
  issued: z.map(tag, z.object({ owner: tag, resume: tag, recover: tag })),
  checkpoints: z.set(tag),
  sockets: z.set(tag),
});
const pr = pullRequestUrl("https://forge.test/pr/1");
const branch = { ...JOB, target_branch: branchName("feature"), required_tags: { agents: ["claude"] } };
suite("control_plane", model, async (steps, name) => {
  const p = await startPlane({ leaseTtlSeconds: 1 });
  const { admin, join, create, time, storage } = p;
  const peers = new Map([
    ["A", await join()],
    ["B", await join()],
  ]);
  const jobs = new Map<string, JobId>();
  const grants = new Map<string, LeaseGrant>();
  const keys = { First: p.newKey(), Second: p.newKey() };
  const started = p.newKey(),
    published = p.newKey(),
    finished = p.newKey();
  let reply: CommentId | undefined;
  const target = { title: "Target", prompt: "Work", repo: REPO, target_pr: pr, key: keys.Second };
  for (const [i, { action, state, failed }] of steps.entries()) {
    const [op, arg = "", who = ""] = action.split(/[(), ]+/u);
    const a = get(peers, "A");
    const slot = arg === "Second" ? "Second" : "First";
    if (op === "begin") {
      if (arg === "Resume") {
        const archived = await create(branch);
        const original = await a.claimAndPublish("question");
        grants.set("G1", original);
        await a.finish(original, who === "true" ? { ...ASKING, pr, commit: COMMIT } : ASKING);
        const answer = await admin.call("question_reply", { job_id: archived, text: "yes", key: keys.First });
        reply = answer.reply_id;
        jobs.set("First", answer.job_id);
      } else jobs.set("First", await create({ ...branch, key: keys.First }));
    } else if (op === "socket") {
      const peer = get(peers, arg);
      if (peer.socket.closed || !(await p.summaryOf(peer)).active) peers.set(arg, await join(TAGS, peer));
      else peer.socket.close();
    } else if (op === "acquire") {
      const peer = get(peers, who);
      if (failed) expect(await peer.claim()).toEqual([]);
      else {
        await time.advance(1);
        const grant = await peer.claimOne({ slots: 1 });
        expect(grant.job.id).toBe(get(jobs, slot));
        const g = get(state.queue, slot).grant;
        const allocation = get(state.issued, g);
        expect(allocation.owner).toBe(who);
        expect(grant.publishing?.work_execution_id).toBe(grants.get(allocation.recover)?.execution_id);
        expect(grant.resume?.execution_id).toBe(grants.get(allocation.resume)?.execution_id);
        grants.set(g, grant);
        if (name === "takeoverCannotRestartTest" && grant.publishing) {
          await refused(peer.start(grant), -32004);
          await refused(peer.publish(grant), -32004);
        }
      }
    } else if (op === "expireFirst" || (op === "update" && who === "expire")) {
      const last = (await p.executionsOf(get(jobs, slot))).at(-1);
      if (!last) throw new Error(action);
      await p.reach(Date.parse(last.last_activity_at) + 1000);
    } else if (op === "cancelFirst" || (op === "update" && who === "cancel")) {
      const result = await admin.call("job_cancel", { job_id: get(jobs, slot) });
      if (failed) expect(result.status).toBe("publishing");
    } else if (op === "delete") {
      const remove = admin.call("job_delete", { job_id: get(jobs, slot) });
      if (failed) await refused(remove, -32011);
      else {
        await remove;
        jobs.delete(slot);
      }
    } else if (op === "create") {
      if (arg === "NewBranch") jobs.set("First", await create({ ...branch, key: keys.First }));
      else if (arg === "TargetPr") jobs.set("Second", await create(target));
      else if (arg === "Reply") {
        const answer = admin.call("question_reply", { job_id: get(jobs, "First"), text: "yes", key: keys.Second });
        if (failed) await refused(answer, -32009);
        else {
          const result = await answer;
          reply = result.reply_id;
          jobs.set("Second", result.job_id);
        }
      } else if (arg === "Resume") {
        if (!reply) throw new Error("cannot resume without an answer");
        const next = jobs.has("First") ? "Second" : "First";
        const { job_id } = await admin.call("reply_resume", { reply_id: reply, key: keys[next] });
        jobs.set(next, job_id);
      } else throw new Error(action);
    } else if (op === "upload") {
      expect(await p.upload(get(grants, arg).checkpoint_upload)).toBe(200);
    } else if (op === "renew") {
      const ids = action.match(/G\d+/gu) ?? [];
      const lease_ids = ids.map((g) => get(grants, g).lease_id);
      const call = get(peers, arg).socket.call("lease_renew", { lease_ids });
      if (failed) await refused(call, -32005);
      else
        expect((await call).leases.map((l) => l.status)).toEqual(
          ids.map((g) => {
            const job = [...state.queue.values()].find((j) => j.grant === g);
            return job ? (job.status === "Cancelling" ? "cancelling" : "active") : "stale";
          }),
        );
    } else if (op === "deliver") {
      const g = action.match(/G\d+/u)?.[0] ?? "G1";
      const grant = get(grants, g),
        peer = get(peers, action.match(/request\(([AB])/u)?.[1] ?? "A");
      const extra = action.includes("withPr") ? { pr, commit: COMMIT } : action.includes("hasPr") ? { pr } : {};
      const call = action.match(/Start|Publish|ConfirmCancel|Finish|Fail|Ask/u)?.[0];
      if (call === "Start") {
        const result = await peer.start(grant, started);
        expect(result.status).toBe(get(state.queue, "First").status === "Cancelling" ? "cancelling" : "ok");
      } else if (call === "Publish") await peer.publish(grant, published);
      else if (call === "Finish" || call === "Ask")
        await peer.finish(grant, { ...(call === "Ask" ? ASKING : COMPLETED), ...extra }, finished);
      else if (call === "Fail" || call === "ConfirmCancel") await peer.finish(grant, call === "Fail" ? FAILED : CANCELLED, finished);
      else throw new Error(action);
    } else throw new Error(action);
    for (const [w, peer] of peers) expect((await p.summaryOf(peer)).active, action).toBe(state.sockets.has(w));
    for (const [id, j] of state.queue) {
      if (j.status === "Unissued") {
        expect(jobs.has(id)).toBe(false);
        continue;
      }
      const job_id = get(jobs, id);
      const { job, executions } = await admin.call("job_get", { job_id });
      expect<string>(job.status, `${i} ${action} ${id}`).toBe(j.status === "InputRequired" ? "input_required" : j.status.toLowerCase());
      expect(executions.at(-1)?.id).toBe(grants.get(j.grant)?.execution_id);
      if (j.grant !== "NoneYet") {
        const worker = get(peers, get(state.issued, j.grant).owner);
        expect((await p.summaryOf(worker)).jobs.includes(job_id), action).toBe(j.lease === "Active");
        const grant = get(grants, j.grant);
        if (name === "startReplayDuringCancelTest" && j.started.has(j.grant) && j.lease === "Active") {
          expect((await worker.start(grant, started)).status).toBe(j.status === "Cancelling" ? "cancelling" : "ok");
          await refused(worker.start(grant), -32602);
        }
        if (j.work !== "NoneYet") expect(executions.find((e) => e.id === get(grants, j.work).execution_id)?.publishing_at).toBeString();
      }
    }
    for (const [g, grant] of grants) expect(storage.objects.has(grant.execution_id)).toBe(state.checkpoints.has(g));
    const first = grants.get("G1");
    if (!first) continue;
    if (name === "settlementReplayTest" && op === "deliver" && action.includes("Finish")) {
      await a.finish(first, FAILED, finished);
      await refused(a.finish(first, COMPLETED), -32602);
    }
    if (name === "failureContentTest" && op === "cancelFirst")
      for (const result of [FAILED, CANCELLED]) {
        await refused(a.finish(first, { ...result, pr }), -32602);
        await refused(a.finish(first, { ...result, commit: COMMIT }), -32602);
      }
    if (name === "settlementContentTest" && action.includes("Publish"))
      for (const result of [ASKING, COMPLETED]) await refused(a.finish(first, { ...result, commit: COMMIT }), -32602);
    if (name === "prConflictTest" && op === "create")
      for (const result of [ASKING, COMPLETED]) await refused(a.finish(first, { ...result, pr, commit: COMMIT }), -32602);
    if (name === "renewalOnRefusalTest" && op === "acquire") {
      await refused(a.socket.call("job_started", { ...p.startOf(first), agent: "pi" }), -32602);
      for (const result of [ASKING, COMPLETED, CANCELLED]) await refused(a.finish(first, result), -32004);
    }
    if (name === "validationPrecedenceTest" && op === "socket") {
      const client = state.sockets.has("A") ? get(peers, "A").socket : await p.connect(a.token);
      await refused(
        client.call("job_started", { ...p.startOf(first), execution_id: p.newExecutionId() }),
        state.sockets.has("A") ? -32005 : -32003,
      );
      await refused(get(peers, "B").publish(first), -32005);
    }
    if (name === "checkpointGateTest" && action.includes("Start")) await refused(a.publish(first), -32004);
  }
});
