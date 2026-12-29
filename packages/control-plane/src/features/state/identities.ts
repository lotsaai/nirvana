import { commentId, executionId, jobId, leaseId, subscriptionId, workerId } from "@nirvana/wire";
import type { ControlIdentities } from "./types.ts";

/** `uuid` makes a UUID v7, and `token` a secret that nobody can guess. */
export const createIdentities = ({ uuid, token }: { readonly uuid: () => string; readonly token: () => string }): ControlIdentities => ({
  newWorkerId: () => workerId(uuid()),
  newJobId: () => jobId(uuid()),
  newLeaseId: () => leaseId(uuid()),
  newExecutionId: () => executionId(uuid()),
  newCommentId: () => commentId(uuid()),
  newSubscriptionId: () => subscriptionId(uuid()),
  newWorkerToken: token,
});
