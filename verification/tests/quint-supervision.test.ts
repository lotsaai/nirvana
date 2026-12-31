import { expect } from "bun:test";
import { toolInput } from "@nirvana/wire";
import { z } from "zod";
import { get, suite, tag } from "../src/quint-connect.ts";
import { gate, useWorlds, FOREVER } from "../src/world.ts";
import {
  session,
  jobRuns,
  hang,
  crash,
  done,
  fails,
  emit,
  say,
  writes,
  publisherRuns,
  PUBLISH,
  type AgentRun,
  type AgentStep,
} from "../src/script.ts";
const startWorld = useWorlds();
const model = z.object({
  authority: z.object({ lease: tag, settlement: tag, publishing: z.boolean(), grant: tag }),
  local: z.map(tag, z.object({ phase: tag, child: tag, session: z.boolean(), checkpoint: tag, resumes: z.bigint(), link: tag })),
});
suite("supervision", model, async (steps) => {
  const world = await startWorld({ leaseTtlSeconds: 15 });
  const { until, admin, time, startWorker, settled } = world;
  const actions = steps.filter((s) => !s.failed).map((s) => s.action);
  const end = steps.at(-1);
  if (!end) throw new Error("empty supervision trace");
  const final = get(end.state.local, "A");
  const result = gate(),
    stop = gate(),
    renew = gate();
  const hasSession = actions.includes("sessionStarted(A)");
  const cancel = actions.includes("cancel");
  const usable = actions.includes("outcome(A, Usable)");
  const published = actions.some((s) => s.startsWith("publish("));
  const takeover = actions.includes("claim(B, true)");
  const resumes = actions.filter((s) => s === "resume(A)").length;
  const idle = actions.filter((s) => s.startsWith("interruption(A, Idle"));
  const timeout = idle.length ? 1 : 120;
  const job = await world.create(undefined, { idle_timeout: timeout });
  const runs: AgentRun[] = [];
  const first: AgentStep[] = hasSession ? [session()] : [];
  const wait: AgentStep = { kind: "wait", until: result.promise };
  const tool = emit({ type: "tool_call", call_id: "call-7", name: "bash", input: toolInput("{}") });
  const limit = idle.length >= 2 && end.state.authority.settlement === "Failed";
  const childCrash = actions.includes("interruption(A, ChildCrash)");
  const error = actions.includes("interruption(A, AgentError)");
  const restart = actions.includes("restart(A)");
  const kill = actions.includes("crash");
  const stale = takeover && !published && !actions.includes("uploadCheckpoint(A, true)");
  if (idle.length) {
    for (const [i, cause] of idle.entries()) {
      const input: AgentStep[] = i === 0 ? first : [];
      if (i && idle[i - 1]?.includes("IdleTool")) input.push({ kind: "await_steer" });
      if (i === 2 && actions.includes("progress(A)")) input.push(say("progress"));
      if (cause.includes("IdleTool") && !(limit && i === 2)) input.push(tool);
      if (usable) input.push(wait);
      runs.push({ steps: input, end: usable ? done() : hang });
    }
    // Two resumes in the bounded model stand for five in production.
    if (limit) while (runs.length < 7) runs.push({ steps: runs.length === 2 ? [{ kind: "await_steer" }] : [], end: hang });
    else while (runs.length <= resumes) runs.push({ steps: [], end: hang });
  } else {
    if (takeover && published) first.push(writes("result.txt", "work"));
    if (usable || error || childCrash || actions.includes("outcome(A, Unusable)") || end.action.startsWith("outcome(")) first.push(wait);
    runs.push({
      steps: first,
      end: childCrash
        ? crash
        : error || actions.includes("outcome(A, Unusable)")
          ? fails("agent failed")
          : first.includes(wait)
            ? done()
            : hang,
    });
    if (resumes || (restart && hasSession)) runs.push({ steps: [], end: hang });
  }
  const worker = await startWorker({
    script: [jobRuns(...runs), publisherRuns(PUBLISH)],
    faults: ({ machine, network }) => {
      if (actions.includes("start(A, PrepFailed)")) machine.failNext("environment.prepare", { error: new Error("preparation failed") });
      if (actions.includes("start(A, UnsupportedModel)"))
        machine.failNext("environment.reserve", { error: new Error("unsupported model") });
      if (actions[1] === "crash") machine.failNext("environment.prepare", { until: FOREVER });
      if (actions.includes("uploadCheckpoint(A, false)")) machine.failTransfers("PUT", 400, 400);
      if (idle.length && usable) machine.failNext("environment.abort", { until: result.promise });
      if (end.failed && end.action === "publish(A, true)") machine.failNext("transfer.upload", { until: FOREVER });
      if (usable && !published && actions.includes("uploadCheckpoint(A, true)"))
        network.failNext("job_publishing", { kind: "hold_call", until: FOREVER });
      if (actions.includes("publish(A, false)")) network.failNext("job_publishing", { kind: "drop_connection", goes_offline: true });
      if (published && (!actions.includes("report(A, true)") || actions.includes("expire")))
        network.failNext("job_publishing", { kind: "hold_response", until: FOREVER });
      if (cancel && !usable && actions.includes("expire")) network.failNext("job_finished", { kind: "hold_call", until: FOREVER });
    },
  });
  const { machine, network } = worker;
  const { id, lease_id } = await world.executionOf(job);
  const count = () => machine.jobRunsOf(id).length;
  const effect = async (name: string, n = 1) => until(name, () => (machine.countOf(name) >= n ? true : null));
  const expected = end.state.authority.settlement;
  try {
    if (hasSession) await world.statusIs(job, "running");
    else if (actions[1] === "start(A, Ready)") await effect("environment.begin");
    else if (actions[1] === "crash") await effect("environment.prepare");
    if (actions.includes("disconnect") && !published) network.goOffline();
    if (idle.length) {
      if (usable || (kill && actions.indexOf("crash") < actions.indexOf("stopped(A)")))
        machine.failNext("environment.stop", { until: stop.promise });
      if (usable) {
        await effect("environment.abort");
        result.resolve(null);
        await until("result", () => (!machine.alive().includes(id) ? true : null));
        stop.resolve(null);
      } else if (limit && kill) await until("last allowed resume", () => (count() === 7 ? true : null));
      else if (kill && actions.indexOf("crash") < actions.indexOf("stopped(A)")) await effect("environment.stop");
      else if (kill) await until("steering", () => (count() === 2 ? true : null));
      else if (limit) await effect("environment.stop", 7);
      else await until("resumes", () => (count() === resumes + 1 ? true : null));
      if (actions.includes("steer(A)")) expect(machine.steersOf(id).join(" ")).toContain("call-7");
      if (limit && !kill) network.goOnline();
    } else if (childCrash || error || actions.includes("outcome(A, Unusable)")) {
      if (kill) machine.failNext("environment.stop", { until: stop.promise });
      result.resolve(null);
      await effect("environment.stop");
      if (childCrash && hasSession) {
        expect(count()).toBe(1);
        expect(machine.alive()).toEqual([]);
        if (resumes) {
          if (actions.filter((a) => a === "disconnect").length === 2) {
            machine.failNext("environment.reserve", { until: renew.promise });
            network.goOnline();
            await effect("environment.reserve", 2);
            network.goOffline();
            renew.resolve(null);
            await time.settle();
          }
          network.goOnline();
          await until("crash resume", () => (count() === 2 ? true : null));
        } else {
          await time.advance(200);
          expect(count()).toBe(1);
        }
      }
    } else if (stale || (takeover && !published && actions.indexOf("expire") < actions.indexOf("outcome(A, Usable)"))) {
      network.goOffline();
      await world.expireLease(job);
      const peer = await world.joinByHand();
      for (const claim of actions.filter((s) => s.startsWith("claim("))) {
        const replacement = await peer.claimOne();
        expect(replacement.job.id).toBe(job);
        if (claim.includes("false")) await world.expireLease(job);
      }
      machine.failNext("environment.stop", { until: stop.promise });
      result.resolve(null);
      network.goOnline();
      await effect("environment.stop");
      expect(machine.holds(id)).toBe(true);
      expect(network.callsOf("job_finished")).toHaveLength(0);
      if (!kill) {
        stop.resolve(null);
        await world.expectGone(id);
        expect(network.callsOf("lease_renew").at(-1)?.stale).toEqual([lease_id]);
      }
    } else if (cancel) {
      machine.failNext("environment.stop", { until: stop.promise });
      if (usable && actions.indexOf("outcome(A, Usable)") < actions.indexOf("cancel")) {
        result.resolve(null);
        await effect("environment.stop");
      }
      expect((await admin.call("job_cancel", { job_id: job })).status).toBe("cancelling");
      await effect("environment.stop");
      if (usable) {
        result.resolve(null);
        await until("agent result", () => (machine.alive().length === 0 ? true : null));
      }
      if (!kill) stop.resolve(null);
    } else if (usable) result.resolve(null);
    if (kill) {
      const before = count();
      worker.daemon.kill();
      stop.resolve(null);
      result.resolve(null);
      await time.advance(100);
      expect(count()).toBe(before);
      if (!restart) {
        expect(network.callsOf("job_finished")).toHaveLength(0);
        return;
      }
      const lost = actions.includes("renew(A, false)");
      if (end.failed && end.action === "renew(A, true)") machine.failNext("environment.stop", { until: renew.promise });
      network.failNext(
        "lease_renew",
        lost ? { kind: "drop_connection", goes_offline: true } : { kind: "hold_response", until: renew.promise },
      );
      const blocked = end.failed && end.action === "renew(A, true)";
      network.goOnline();
      await worker.daemon.restart({ isOffline: blocked });
      if (blocked) {
        await time.advance(100);
        expect(network.calls.filter((c) => c.connection === 2)).toEqual([]);
        worker.daemon.kill();
        return;
      }
      const batch = await until("confirmation", () => network.callsOf("lease_renew").find((c) => c.connection === 2) ?? null);
      expect(batch.params.lease_ids).toContain(lease_id);
      expect(count()).toBe(before);
      if (lost || (end.failed && end.action === "resume(A)")) {
        await time.advance(100);
        expect(count()).toBe(before);
        worker.daemon.kill();
        return;
      }
      renew.resolve(null);
      if (stale) await world.expectGone(id);
      if (final.child === "Running") await until("resumed", () => (count() > before ? true : null));
    }
    if (resumes && !limit) {
      await until("session restored", () => (count() === resumes + 1 ? true : null));
      expect(
        machine
          .jobRunsOf(id)
          .slice(1)
          .map((r) => r.session),
      ).toEqual(Array.from({ length: resumes }, () => "session-1"));
    }
    if (takeover && !stale && actions.indexOf("expire") > actions.indexOf("uploadCheckpoint(A, true)")) {
      if (published) await world.statusIs(job, "publishing");
      else await world.callOf(worker, "job_publishing");
      network.goOffline();
      await world.expireLease(job);
      if (actions.includes("claim(B, false)")) {
        const peer = await world.joinByHand();
        expect((await peer.claimOne()).job.id).toBe(job);
        await world.expireLease(job);
      }
      const recovery = actions.find((s) => s.startsWith("recover("));
      if (recovery?.includes("BaseUnavailable")) world.remote.seed({ "new.txt": "unrelated history" });
      const replacement = await startWorker({
        script: published ? [] : [jobRuns({ steps: [session()], end: hang })],
        faults: ({ machine: m }) => {
          if (recovery?.includes("DownloadFailed")) m.failTransfers("GET", 400);
          if (published && !recovery) m.failNext("transfer.download", { until: FOREVER });
        },
      });
      const next = await world.executionOf(job, actions.includes("claim(B, false)") ? 3 : 2);
      expect(next.worker_id).toBe(replacement.id);
      if (published) {
        expect(replacement.machine.jobRunsOf(next.id)).toEqual([]);
        if (end.failed && end.action === "cancel") expect((await admin.call("job_cancel", { job_id: job })).status).toBe("publishing");
      } else await world.statusIs(job, "running");
      if (actions.includes("restart(B)")) {
        await until("download", () => (replacement.machine.countOf("transfer.download") ? true : null));
        replacement.daemon.kill();
        await replacement.daemon.restart();
        await world.callOf(replacement, "lease_renew");
      }
      if (recovery) {
        const last = await settled(job);
        expect(last.last.worker_id).toBe(replacement.id);
        if (actions.includes("renew(A, true)")) {
          network.goOnline();
          await world.expectGone(id);
        }
      }
    } else if (published && !stale && !takeover) {
      if (actions.includes("expire") || end.failed) {
        await world.statusIs(job, "publishing");
        if (actions.includes("disconnect") || actions.includes("expire")) network.goOffline();
        if (actions.includes("expire")) {
          await world.expireLease(job);
          expect((await world.jobOf(job)).status).toBe("publishing");
          network.goOnline();
          await world.callOf(worker, "lease_renew", network.callsOf("lease_renew").length + 1);
        }
        if (end.action === "cancel") expect((await admin.call("job_cancel", { job_id: job })).status).toBe("publishing");
        if (end.action === "cleanup(A)") expect(machine.holds(id)).toBe(true);
      }
    } else if (cancel && actions.includes("expire")) {
      await world.callOf(worker, "job_finished");
      network.goOffline();
      await world.expireLease(job);
    } else if (end.failed && ["publish(A, true)", "cleanup(A)", "report(A, true)"].includes(end.action) && !stale) {
      if (end.action === "publish(A, true)") {
        await effect("transfer.upload");
        expect(network.callsOf("job_publishing")).toHaveLength(0);
      } else await world.callOf(worker, "job_publishing");
      expect(machine.holds(id)).toBe(true);
      expect(network.callsOf("job_finished")).toHaveLength(0);
    }
    if (expected !== "Unsettled") {
      const { job: actual } = await settled(job, 60000);
      expect<string>(actual.status).toBe(expected === "Succeeded" ? "completed" : expected.toLowerCase());
      if (actions.includes("uploadCheckpoint(A, false)")) expect(world.storage.objects.has(id)).toBe(false);
      if (actions.includes("uploadCheckpoint(A, true)")) expect(world.storage.objects.has(id)).toBe(true);
      if (limit) expect(count()).toBe(7);
    } else if (error) {
      expect((await settled(job)).job.status).toBe("failed");
    } else if (idle.length && usable) {
      expect((await settled(job)).job.status).toBe("completed");
      expect(count()).toBe(1);
    }
    if (final.child === "Running" && !takeover) expect(machine.alive()).toContain(id);
  } finally {
    result.resolve(null);
    stop.resolve(null);
    renew.resolve(null);
  }
});
