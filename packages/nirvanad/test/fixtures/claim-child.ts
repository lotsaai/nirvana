import { must } from "../helpers.ts";
// usage: bun claim-child.ts <db> <workerId> <taskIdsCsv> <t0> <stepMs> <immediate|deferred>
// immediate: the REAL `claim`. deferred: an inline copy of claim's core with a deferred transaction, used only as the
// negative control in the NIRVANA_SOAK run (it proves the harness can detect a bad transaction).
import { eq } from "drizzle-orm";
import { leases, openControlDb, tasks } from "@nirvana/db";
import { newId } from "@nirvana/protocol";
import { claim } from "../../src/index.ts";

const [dbPath, workerId, taskCsv, t0, stepMs, mode] = process.argv.slice(2) as [
  string,
  string,
  string,
  string,
  string,
  "immediate" | "deferred",
];
const taskIds = taskCsv.split(",");
const { db } = openControlDb(dbPath, { migrate: false }); // only one process may migrate
const won: string[] = [];
let lost = 0;
const errors: Record<string, number> = {};
const bump = (k: string) => (errors[k] = (errors[k] ?? 0) + 1);

for (let r = 0; r < taskIds.length; r++) {
  const at = +t0 + r * +stepMs;
  while (Date.now() < at) {} // shared barrier so the claimers collide
  const taskId = must(taskIds[r], "taskIds[r]");
  try {
    if (mode === "immediate") {
      const res = claim(db, { taskId, workerId, ttlMs: 30_000, now: Date.now });
      if (res.ok) won.push(taskId);
      else if (res.reason === "not_queued") lost++;
      else bump(res.reason);
    } else {
      const got = db.transaction(
        (tx) => {
          const t = must(tx.select().from(tasks).where(eq(tasks.id, taskId)).get(), "the database row");
          if (t.status !== "queued") return false;
          tx.insert(leases)
            .values({ id: newId(), taskId, workerId, expiresAt: Date.now() + 30_000, createdAt: Date.now() })
            .run();
          tx.update(tasks).set({ status: "leased" }).where(eq(tasks.id, taskId)).run();
          return true;
        },
        { behavior: "deferred" },
      );
      if (got) won.push(taskId);
      else lost++;
    }
  } catch (e) {
    if (!(e instanceof Error)) throw e;
    bump("code" in e && typeof e.code === "string" ? e.code : e.message);
  }
}
console.log(JSON.stringify({ workerId, won, lost, errors }));
