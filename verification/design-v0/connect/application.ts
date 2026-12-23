import { StateMismatchError } from "@firfi/quint-connect";
import { deepStrictEqual, equal, ok, throws } from "node:assert/strict";
import { appendFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openControlDb, workers, events } from "../../../packages/db/src/index.ts";
import { newId } from "../../../packages/protocol/src/ids.ts";
import { claim, createTask, getTask, renew } from "../../../packages/nirvanad/src/tasks.ts";
import { ingestEvents, openSession, readTranscript } from "../../../packages/nirvanad/src/sessions.ts";
import { openWorkerDb } from "../../../packages/workspaced/src/db.ts";
import { createOutbox, EnqueueError } from "../../../packages/workspaced/src/outbox.ts";
import { createSessionStore } from "../../../packages/workspaced/src/store.ts";
import { createTail, EVENTS_FILE } from "../../../packages/workspaced/src/tail.ts";
import { createRedactor } from "../../../packages/workspaced/src/redact.ts";
import { applicationScenarios, replay, type Command, type Lease, type Observation } from "./ledger.ts";

type Rpc = Extract<Command, { kind: "Rpc" }>;
const phases = {
  queued: "Queued",
  leased: "Leased",
  running: "Running",
  waiting: "Waiting",
  done: "Ended(Completed)",
  failed: "Ended(Failed)",
  cancelled: "Ended(Cancelled)",
};

function worker(dir: string, now: () => number) {
  const { db, sqlite } = openWorkerDb(join(dir, "worker.db"), { migrate: true });
  const store = createSessionStore(db, now);
  const outbox = createOutbox(db, { now, redact: createRedactor([]) });
  return { sqlite, store, outbox, tail: createTail({ db, store, outbox }) };
}

function application(dir: string) {
  const { db, sqlite } = openControlDb(":memory:", { migrate: true });
  let time = 0;
  const now = () => time;
  let local = worker(dir, now);
  const taskId = newId();
  const owners = [newId(), newId()];
  const grants: string[] = [];
  const sessionId = newId();
  const log = join(dir, EVENTS_FILE);
  const lines = [newId(), newId()].map((id) => ({ id, type: "message", payload: { text: "hello" } }));
  let pending: string[] = [];
  let opened = false;

  function reset() {
    for (const id of owners)
      db.insert(workers)
        .values({ id, host: "local", status: "online", runners: ["pi"], capacity: { slots: 1 } })
        .run();
    ok(createTask(db, { id: taskId, title: "replay", prompt: "offline", repo: "local", now }).ok);
    return "init";
  }

  function rpc(input: Rpc): string {
    const workerId = owners[Number(input.worker) - 1];
    ok(workerId);
    const common = { taskId, workerId, now, ttlMs: 2 };
    if (input.op === "Claim") {
      const result = claim(db, common);
      if (!result.ok) return result.reason === "not_queued" ? "empty" : result.reason;
      if (!grants.includes(result.leaseId)) grants.push(result.leaseId);
      return "granted";
    }
    const leaseId = grants[Number(input.token) / 2 - 1];
    ok(leaseId, "request referred to an unknown grant");
    if (input.op === "Renew") {
      const result = renew(db, { ...common, leaseId });
      return result.ok ? "renewed" : result.reason;
    }
    if (input.op === "Start") {
      const result = openSession(db, { ...common, sessionId, leaseId, runner: "pi" });
      if (!result.ok) return result.reason;
      local.store.journalClaim({ taskId, task: {}, leaseId, sessionId, runner: "pi", opened: true, dirFor: () => dir });
      opened = true;
      return "ok";
    }

    // No session is synthesized for a sessionless Finish. Surface the API gap.
    if (!opened) {
      const result = ingestEvents(db, {
        sessionId,
        workerId,
        leaseId,
        now,
        events: [{ id: newId(), ts: new Date(time).toISOString(), type: "result", payload: { status: "failed" } }],
      });
      return result.ok ? "ok" : result.reason;
    }
    if (!pending.length) {
      const [first, second] = lines;
      appendFileSync(log, `${JSON.stringify(first)}\n${JSON.stringify(second)}`);
      equal(local.tail.drain(sessionId), 1);
      appendFileSync(log, "\n");
      equal(local.tail.drain(sessionId), 1);
      equal(local.tail.drain(sessionId), 0);
      const resultId = local.outbox.enqueueResult(sessionId, { status: "failed" });
      pending = [...lines.map((e) => e.id), resultId];
      throws(
        () => local.outbox.enqueue(sessionId, "late", {}),
        (error) => error instanceof EnqueueError && error.code === "closed",
      );
    }
    const batch = local.outbox.page(sessionId, 10);
    deepStrictEqual(
      batch.map((e) => e.id),
      pending,
    );
    const result = ingestEvents(db, { sessionId, workerId, leaseId, events: batch, now });
    if (!result.ok) return result.reason;
    deepStrictEqual(result.ack, pending);
    deepStrictEqual(
      readTranscript(db, { sessionId, afterId: null, limit: 10 })?.map((e) => e.id),
      pending,
    );
    if (input.delivered) {
      equal(local.outbox.ack(sessionId, result.ack)?.state, "closed");
      equal(local.outbox.page(sessionId, 10).length, 0);
    } else {
      local.sqlite.close();
      local = worker(dir, now);
      deepStrictEqual(
        local.outbox.page(sessionId, 10).map((e) => e.id),
        pending,
      );
    }
    return "ok";
  }

  function execute(input: Command): Observation {
    const code = input.kind === "Rpc" ? rpc(input) : input.kind === "Reset" ? reset() : "tick";
    if (input.kind === "Tick") time++;
    const snapshot = getTask(db, taskId);
    ok(snapshot);
    const leases = snapshot.leases.map((row, i): Lease => {
      const index = grants.indexOf(row.id);
      ok(index >= 0);
      const token = BigInt((index + 1) * 2);
      const archived = i + 1 < snapshot.leases.length;
      const release =
        row.releasedAt === null
          ? "Live"
          : row.releaseReason === "expired" && archived
            ? "Reassigned"
            : row.releaseReason === "completed" || row.releaseReason === "failed"
              ? "Finished"
              : "Aborted";
      return { token, eid: token + 1n, owner: BigInt(owners.indexOf(row.workerId) + 1), deadline: BigInt(row.expiresAt), release };
    });
    const latest = leases.pop() ?? { token: 0n, eid: 0n, owner: 0n, deadline: 0n, release: "Aborted" };
    const results = db
      .select()
      .from(events)
      .all()
      .filter((e) => e.type === "result");
    return {
      code,
      now: BigInt(time),
      received: input.kind === "Rpc" && input.delivered,
      phase: phases[snapshot.task.status],
      latest,
      prior: leases,
      settlements: BigInt(results.length),
    };
  }
  return {
    execute,
    close() {
      local.sqlite.close();
      sqlite.close();
    },
  };
}

for (const name of applicationScenarios) {
  if (process.argv[2] === "guard" && name !== "claimFirstTest" && name !== "startedRetryTest") continue;
  const dir = mkdtempSync(join(tmpdir(), "nirvana-application-"));
  try {
    const target = application(dir);
    try {
      const count = await replay(name, target.execute);
      console.log(`PASS application ${name} (${count} snapshots)`);
    } finally {
      target.close();
    }
  } catch (error) {
    process.exitCode = 1;
    if (error instanceof StateMismatchError)
      console.error(`FAIL application ${name} step ${error.stepIndex}`, { expected: error.expected, actual: error.actual });
    else console.error(`ERROR application ${name}`, error);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
