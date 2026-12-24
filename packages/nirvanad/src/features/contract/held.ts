import type { ExecutionId, LeaseId } from "./types.ts";
import type { Held } from "./model.ts";

/** The job execution of the path and the lease of the header. */
export const held = (params: { execution_id: ExecutionId }, headers: { "lease-id": LeaseId }): Held => ({
  execution_id: params.execution_id,
  lease_id: headers["lease-id"],
});
