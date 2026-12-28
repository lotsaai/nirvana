import { ADMIN_METHODS, createWireServer, WORKER_METHODS } from "@nirvana/wire";
import type { AdminMethod, WireServer, WorkerMethod } from "@nirvana/wire";
import { unregister, type WorkerConnection } from "./features/connections";
import { createJob, listJobs } from "./features/jobs";
import {
  acquireLeases,
  cancelJob,
  deleteJob,
  expireLeases,
  getJobWithExecutions,
  type LeaseSettings,
  renewLeases,
  reportFinished,
  reportPublishing,
  reportStarted,
} from "./features/leases";
import { listComments, listQuestions, replyToQuestion, resumeReply } from "./features/questions";
import { addWorker, listWorkers, subscribeWorker } from "./features/workers";

// No handler waits for anything, so each call is atomic.

/** An admin call has no other check between its params and the expiry of leases. A worker call applies it as Check 4. */
const afterExpiry =
  <P, R>(handle: (params: P) => R) =>
  (params: P): R => {
    expireLeases();
    return handle(params);
  };

export const createAdminRpc = ({ announcements }: LeaseSettings): WireServer<null> =>
  createWireServer<AdminMethod, null>(
    {
      job_create: afterExpiry((params) => createJob(params, announcements)),
      job_get: afterExpiry(getJobWithExecutions),
      job_list: afterExpiry(listJobs),
      job_cancel: afterExpiry((params) => cancelJob(params, announcements)),
      job_delete: afterExpiry((params) => deleteJob(params, announcements)),
      question_list: afterExpiry(listQuestions),
      comment_list: afterExpiry(listComments),
      question_reply: afterExpiry((params) => replyToQuestion(params, announcements)),
      reply_resume: afterExpiry((params) => resumeReply(params, announcements)),
      worker_add: afterExpiry(addWorker),
      worker_list: afterExpiry(listWorkers),
    },
    WORKER_METHODS,
  );

export const createWorkerRpc = (settings: LeaseSettings): WireServer<WorkerConnection> =>
  createWireServer<WorkerMethod, WorkerConnection>(
    {
      worker_subscribe: subscribeWorker,
      worker_unsubscribe: ({ subscription }, connection) => unregister(connection, subscription),
      lease_acquire: (params, connection) => acquireLeases(params, connection, settings),
      lease_renew: (params, connection) => renewLeases(params, connection, settings),
      job_started: (params, connection) => reportStarted(params, connection, settings.leaseTtl),
      job_publishing: (params, connection) => reportPublishing(params, connection, settings.leaseTtl),
      job_finished: (params, connection) => reportFinished(params, connection, settings.leaseTtl),
    },
    ADMIN_METHODS,
  );
