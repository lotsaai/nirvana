import type { JobId, ExecutionId } from "../contract";
import { desc, eq } from "drizzle-orm";
import { executions, type Op } from "../storage";

/** Newest first: the transcript of a job is that of its latest job execution that has a checkpoint. */
export const executionsOf = ({ tx }: Op, jobId: JobId): ExecutionId[] =>
  tx
    .select({ id: executions.id })
    .from(executions)
    .where(eq(executions.jobId, jobId))
    .orderBy(desc(executions.id))
    .all()
    .map((e) => e.id);
