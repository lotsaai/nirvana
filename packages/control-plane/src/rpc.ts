import { ADMIN_METHODS, createWireServer, WORKER_METHODS } from "@nirvana/wire";
import type { AdminMethod, EmptyObject, ExecutionId, WireServer, WorkerMethod } from "@nirvana/wire";
import type { WorkerConnection } from "./features/connections";
import { createJob, listJobs } from "./features/jobs";
import {
  acquireLeases,
  cancelJob,
  deleteJob,
  expireLeases,
  getJobWithExecutions,
  needsCheckpoint,
  renewLeases,
  reportFinished,
  reportPublishing,
  reportStarted,
} from "./features/leases";
import { listComments, listQuestions, replyToQuestion, resumeReply } from "./features/questions";
import type { Operation } from "./features/state";
import { addWorker, listWorkers, subscribeWorker, unsubscribeWorker } from "./features/workers";

/** Decides one request as one transaction. A refusal is a decision, and keeps what was saved before it. */
export type Decide = <T>(decide: (operation: Operation) => T) => Promise<T>;

/** An admin call has no other check between its params and the expiry of leases. A worker call applies it as Check 4. */
export function createAdminRpc(decide: Decide, onFailure: (error: Error) => void): WireServer<null> {
  const afterExpiry =
    <P, R>(handle: (params: P, operation: Operation) => R) =>
    (params: P): Promise<R> =>
      decide((operation) => {
        expireLeases(operation);
        return handle(params, operation);
      });
  return createWireServer<AdminMethod, null>(
    {
      job_create: afterExpiry(createJob),
      job_get: afterExpiry(getJobWithExecutions),
      job_list: afterExpiry(listJobs),
      job_cancel: afterExpiry(cancelJob),
      job_delete: afterExpiry(deleteJob),
      question_list: afterExpiry(listQuestions),
      comment_list: afterExpiry(listComments),
      question_reply: afterExpiry(replyToQuestion),
      reply_resume: afterExpiry(resumeReply),
      worker_add: afterExpiry(addWorker),
      worker_list: afterExpiry(listWorkers),
    },
    WORKER_METHODS,
    onFailure,
  );
}

export function createWorkerRpc(
  decide: Decide,
  onFailure: (error: Error) => void,
  exists: (execution: ExecutionId) => Promise<boolean>,
): WireServer<WorkerConnection> {
  const decided =
    <P, R>(handle: (params: P, connection: WorkerConnection, operation: Operation) => R) =>
    (params: P, connection: WorkerConnection): Promise<R> =>
      decide((operation) => handle(params, connection, operation));
  return createWireServer<WorkerMethod, WorkerConnection>(
    {
      worker_subscribe: decided(subscribeWorker),
      worker_unsubscribe: decided(unsubscribeWorker),
      lease_acquire: decided(acquireLeases),
      lease_renew: decided(renewLeases),
      job_started: decided(reportStarted),
      async job_publishing(params, connection) {
        // Whatever needs no lookup is decided at once. Storage is asked outside of any transaction, and everything is
        // checked again after that, whatever the answer is.
        const decision = await decide((operation): EmptyObject | "lookup" =>
          needsCheckpoint(params, connection, operation) ? "lookup" : reportPublishing(params, false, connection, operation),
        );
        if (decision !== "lookup") return decision;
        const isStored = await exists(params.execution_id);
        return decide((operation) => reportPublishing(params, isStored, connection, operation));
      },
      job_finished: decided(reportFinished),
    },
    ADMIN_METHODS,
    onFailure,
  );
}
