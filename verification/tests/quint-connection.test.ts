import { expect } from "bun:test";
import type { LeaseGrant } from "@nirvana/wire";
import { z } from "zod";
import { get, suite, tag } from "../src/quint-connect.ts";
import { CANCELLED, TAGS, startPlane, refused } from "../src/plane.ts";
import { gate, useWorlds } from "../src/world.ts";
import { jobRuns, session, hang } from "../src/script.ts";

const startWorld = useWorlds();
const model = z.object({
  sockets: z.map(tag, tag),
  leases: z.map(tag, z.object({ owner: tag, life: tag })),
  clients: z.map(tag, z.object({ mode: tag, slots: z.map(tag, tag), children: z.set(tag) })),
});
suite("connection", model, async (steps) => {
  const p = await startPlane({ leaseTtlSeconds: 1 });
  const peers = new Map([
    ["A", await p.join()],
    ["B", await p.join()],
  ]);
  const old = new Map(peers);
  const jobs = new Map<string, LeaseGrant>();
  const secondFirst = steps.find((s) => s.action.startsWith("expire("))?.action === "expire(Y)";
  const a = get(peers, "A");
  const keys = new Map([
    ["X", p.newKey()],
    ["Y", p.newKey()],
  ]);
  const other = new Map<string, LeaseGrant>();
  for (const [i, { action, state, failed }] of steps.entries()) {
    const [op, w = "", j = "", kind = ""] = action.split(/[(), ]+/u);
    const prev = steps[i - 1]?.state;
    const peer = get(peers, w === "B" ? "B" : "A");
    const held = w === "B" ? other : jobs;
    if (op === "init") {
      for (const job of secondFirst ? ["Y", "X"] : ["X", "Y"]) {
        await p.create();
        jobs.set(job, await a.claimOne());
        await p.time.advance(1);
      }
    } else if (op === "open") {
      old.set(w, peer);
      peers.set(w, await p.join(TAGS, peer));
    } else if (op === "close") {
      if (prev && get(prev.sockets, w) === j) peer.socket.close();
      else get(old, w).socket.close();
    } else if (op === "restartControl") {
      for (const client of peers.values()) client.socket.close();
    } else if (op === "expire") {
      const job = get(jobs, w).job.id;
      const last = (await p.executionsOf(job)).at(-1);
      if (!last) throw new Error(action);
      await p.reach(Date.parse(last.last_activity_at) + 1000);
      if (steps[i + 1]?.action.startsWith("expire(")) continue;
    } else if (op === "cancel") {
      await p.admin.call("job_cancel", { job_id: get(jobs, w).job.id });
    } else if (op === "claim" && !failed) {
      const batch = await peer.claim({ capacity: 2, slots: 2 - held.size, execution_ids: [...held.values()].map((g) => g.execution_id) });
      for (const g of batch) {
        const id = [...jobs].find(([, grant]) => grant.job.id === g.job.id)?.[0];
        if (!id) throw new Error(action);
        if (j === "true") held.set(id, g);
      }
      const changed = [...state.leases].filter(([id, l]) => l.owner === w && prev?.leases.get(id)?.life === "Expired");
      expect(batch.map((g) => g.job.id).sort()).toEqual(changed.map(([id]) => get(jobs, id).job.id).sort());
    } else if (op === "renew" && prev) {
      const leases = [...held].filter(([id]) => !["Discard", "Vacant"].includes(get(get(prev.clients, w).slots, id)));
      const params = { lease_ids: leases.map(([, g]) => g.lease_id) };
      if (get(prev.sockets, w) === "Closed") await refused((await p.connect(peer.token)).call("lease_renew", params), -32003);
      else {
        const reply = await peer.socket.call("lease_renew", params);
        expect(reply.leases.map((r) => r.status)).toEqual(
          leases.map(([id]) => {
            const l = get(state.leases, id);
            return l.owner !== w || ["Cancelled", "Revoked"].includes(l.life) ? "stale" : l.life === "Cancelling" ? "cancelling" : "active";
          }),
        );
      }
    } else if (op === "deliver" && !failed && prev) {
      const grant = get(held, j),
        l = get(prev.leases, j);
      const socket = get(prev.sockets, w) === "Closed" ? await p.connect(peer.token) : peer.socket;
      const call =
        kind === "ReportStart"
          ? socket.call("job_started", p.startOf(grant, get(keys, j)))
          : socket.call("job_finished", { ...p.idsOf(grant, get(keys, j)), result: CANCELLED });
      if (socket !== peer.socket) await refused<object>(call, -32003);
      else if (l.owner !== w || l.life === "Revoked") await refused<object>(call, -32001);
      else if (l.life === "Expired") await refused<object>(call, -32002);
      else if (kind === "ReportStart") expect(await call).toEqual({ status: l.life === "Cancelling" ? "cancelling" : "ok" });
      else expect(await call).toEqual({});
      if (l.life === "Cancelling" && kind === "ReportStart") {
        await p.time.advance(1);
        await peer.renew(get(held, j === "X" ? "Y" : "X"));
      }
    } else if (!["disconnectClient", "crash", "restart", "destroy", "stop"].includes(op ?? "") && !failed) throw new Error(action);
    for (const [id, l] of state.leases) {
      const job = get(jobs, id).job.id;
      const current = get(peers, l.owner);
      const status = (await p.jobOf(job)).status;
      expect((await p.summaryOf(current)).jobs.includes(job), `${action} ${id}`).toBe(["Active", "Cancelling"].includes(l.life));
      if (l.life !== "Active") expect(status).toBe(l.life === "Expired" ? "queued" : l.life === "Cancelling" ? "cancelling" : "cancelled");
    }
    for (const [id, socket] of state.sockets) expect((await p.summaryOf(get(peers, id))).active, action).toBe(socket !== "Closed");
  }
  // Check worker-side admission while renewal, cancellation or a stale child blocks progress.
  const events = steps.map((s) => s.action);
  const world = await startWorld();
  const x = await world.create(),
    y = await world.create();
  const hold = gate(),
    renew = gate(),
    stop = gate();
  const worker = await world.startWorker({
    capacity: 3,
    script: [jobRuns({ steps: [session()], end: hang }, { steps: [], end: hang })],
    faults: ({ network }) => {
      for (let i = 0; i < 2; i++) network.failNext("job_started", { kind: "hold_call", until: hold.promise });
    },
  });
  const { network, machine } = worker;
  try {
    await world.callOf(worker, "job_started", 2);
    const first = await world.executionOf(x),
      second = await world.executionOf(y);
    const lost = events.includes("claim(B, true)") && events.includes("expire(X)");
    const cancel = events.some((s) => s.startsWith("cancel("));
    const restart = events.includes("crash(A)") && events.includes("restart(A)");
    if (restart) worker.daemon.kill();
    else network.goOffline();
    hold.resolve(null);
    if (lost) {
      await world.expireLease(x);
      const replacement = await world.joinByHand();
      expect((await replacement.claimOne({ slots: 1 })).job.id).toBe(x);
    }
    if (cancel) await world.admin.call("job_cancel", { job_id: x });
    if (!restart) machine.failNext("environment.stop", { until: stop.promise });
    network.failNext("lease_renew", { kind: "hold_response", until: renew.promise });
    if (restart) await worker.daemon.restart();
    else network.goOnline();
    const batch = await world.until(
      "renewal",
      () => network.callsOf("lease_renew").find((c) => c.connection === 2 && c.refusal === null) ?? null,
    );
    expect(batch.params.lease_ids.toSorted()).toEqual([first.lease_id, second.lease_id].sort());
    expect(batch.stale).toEqual(lost ? [first.lease_id] : []);
    await world.time.advance(100);
    expect(network.calls.filter((c) => c.connection === 2).map((c) => c.method)).toEqual(["worker_subscribe", "lease_renew"]);
    renew.resolve(null);
    if (lost || cancel) {
      if (!restart) {
        await world.until("stop", () => (machine.countOf("environment.stop") ? true : null));
        expect(machine.holds(first.id)).toBe(true);
        expect(network.callsOf("job_finished")).toHaveLength(0);
      }
      stop.resolve(null);
      await world.expectGone(first.id);
      if (lost) expect(network.callsOf("job_finished")).toHaveLength(0);
      else expect((await world.jobOf(x)).status).toBe("cancelled");
    } else await world.statusIs(x, "running");
    await world.statusIs(y, "running");
  } finally {
    hold.resolve(null);
    renew.resolve(null);
    stop.resolve(null);
  }
});
