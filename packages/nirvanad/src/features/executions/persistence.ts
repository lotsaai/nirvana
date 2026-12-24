import { and, desc, eq, isNotNull, lte, type SQL } from "drizzle-orm";
import type { ExecutionId, JobId } from "../contract";
import { executions, type Op } from "../storage";

/**
 * What is recorded of a job's publication when `asOf` is its latest job execution, or null when no work is being
 * published. `origin` did the work: it is the last one that started an agent. A replacement that has only continued
 * the publication has started none. The steps are never moved backwards, so the last recorded one knows the most.
 */
export function publicationOf({ tx }: Pick<Op, "tx">, jobId: JobId, asOf: ExecutionId) {
  const latest = (which: SQL) =>
    tx
      .select({
        id: executions.id,
        agent: executions.agent,
        agentSessionId: executions.agentSessionId,
        workspace: executions.workspace,
        publication: executions.publication,
        branch: executions.branch,
        commit: executions.commit,
        pr: executions.pr,
      })
      .from(executions)
      .where(and(eq(executions.jobId, jobId), lte(executions.id, asOf), which))
      .orderBy(desc(executions.id))
      .limit(1)
      .get();
  const origin = latest(isNotNull(executions.agent));
  const last = origin?.publication ? latest(isNotNull(executions.publication)) : undefined;
  if (!origin || !last?.publication) return null;
  return { origin, step: last.publication, branch: last.branch, commit: last.commit, pr: last.pr };
}
export type Publication = NonNullable<ReturnType<typeof publicationOf>>;
