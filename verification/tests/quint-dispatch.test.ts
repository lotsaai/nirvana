import { expect } from "bun:test";
import type { LeaseGrant, WorkerRole } from "@nirvana/wire";
import { z } from "zod";
import { get, suite, tag } from "../src/quint-connect.ts";
import { startPlane, JOB, TAGS, FAILED } from "../src/plane.ts";

const schema = z.object({
  leases: z.map(tag, z.object({ worker: tag, job: tag, life: tag })),
  held: z.map(tag, z.set(tag)),
  replies: z.map(tag, z.set(tag)),
});
const roles = new Map<string, WorkerRole>([
  ["Light", "light"],
  ["Neutral", "neutral"],
  ["Heavy", "heavy"],
]);
suite("dispatch", schema, async (steps) => {
  const { join, create, jobOf, time } = await startPlane({ leaseTtlSeconds: 1 });
  const clients = new Map([
    ["A", await join()],
    ["B", await join()],
  ]);
  const grants = new Map<string, LeaseGrant>();
  const held = new Map([
    ["A", new Set<string>()],
    ["B", new Set<string>()],
  ]);
  const replies = new Map([
    ["A", new Set<string>()],
    ["B", new Set<string>()],
  ]);
  for (const [index, { action, state, failed }] of steps.entries()) {
    const [op, w = "", arg = ""] = action.split(/[(), ]+/u);
    if (op === "init") {
      await create({ ...JOB, title: "Small", weight: 1, priority: 50 });
      await create({ ...JOB, title: "Medium", weight: 2, priority: 100 });
      await create({ ...JOB, title: "Large", weight: 3, priority: 100 });
    } else if (op === "expire") {
      // Grants returned together share a deadline. Observe after the whole batch expires.
      if (steps[index + 1]?.action.startsWith("expire(")) continue;
      await time.advance(1000);
    } else {
      const client = get(clients, w),
        active = get(held, w),
        pending = get(replies, w);
      if (op === "claim") {
        if (failed) {
          expect(pending.size).toBeGreaterThan(0);
          expect(await client.claim({ capacity: 2, slots: 2 })).toEqual([]);
        } else {
          const capacity = w === "A" ? 4 : 2;
          const occupied = [...active].map((id) => get(grants, id));
          const batch = await client.claim({
            capacity,
            slots: capacity - occupied.reduce((n, g) => n + g.job.weight, 0),
            execution_ids: occupied.map((g) => g.execution_id),
            tags: { ...TAGS, role: get(roles, arg) },
          });
          for (const grant of batch) {
            const g = `G${grants.size + 1}`;
            grants.set(g, grant);
            pending.add(g);
            expect(get(state.leases, g)).toMatchObject({ job: grant.job.title, worker: w });
          }
        }
      } else if (op === "answer") {
        if (arg === "true") for (const g of pending) active.add(g);
        pending.clear();
      } else if (op === "finish") {
        await client.finish(get(grants, arg), FAILED);
        active.delete(arg);
      } else if (op === "renew") {
        const renewed = await client.renew(get(grants, arg));
        expect(renewed.status).toBe(get(state.leases, arg).life === "Reassigned" ? "stale" : "active");
        if (renewed.status === "stale") active.delete(arg);
      } else throw new Error(action);
    }
    expect(held, action).toEqual(state.held);
    expect(replies, action).toEqual(state.replies);
    expect(grants.size).toBe(state.leases.size);
    for (const [g, { life }] of state.leases) {
      const grant = get(grants, g);
      if (life === "Reassigned") {
        expect([...grants.values()].some((next) => next.job.id === grant.job.id && next.execution_id !== grant.execution_id)).toBe(true);
        continue;
      }
      expect((await jobOf(grant.job.id)).status, action).toBe(life === "Active" ? "leased" : life === "Expired" ? "queued" : "failed");
    }
  }
});
