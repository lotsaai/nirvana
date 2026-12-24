import { Elysia, status } from "elysia";
import { control } from "../../lib/control.ts";
import { workerAuth } from "../auth";
import { answer, held, executionParams, leaseHeader, leaseParams, models, refuse, type Result } from "../contract";

export const executionRoutes = new Elysia({ name: "executions", normalize: false })
  .use(workerAuth)
  .model(models)
  // lease_renew
  .patch("/leases/:lease_id", async ({ workerId, params }) => answer(await control().leaseRenew(workerId, params.lease_id)), {
    params: leaseParams,
    response: { 200: "renewed", 400: "refused", 409: "refused" },
  });

export const reportRoutes = new Elysia({ name: "reports", normalize: false, prefix: "/executions/:execution_id" })
  .use(workerAuth)
  .model(models)
  // job_started
  .put(
    "/agent-session",
    async ({ workerId, params, headers, body }) => answer(await control().jobStarted(workerId, held(params, headers), body)),
    {
      params: executionParams,
      headers: leaseHeader,
      body: "jobStarted",
      response: { 200: "accepted", 400: "refused", 409: "refused" },
    },
  )
  // job_publishing
  .put("/publishing", async ({ workerId, params, headers }) => answer(await control().jobPublishing(workerId, held(params, headers))), {
    params: executionParams,
    headers: leaseHeader,
    body: "jobPublishing",
    response: { 200: "accepted", 400: "refused", 409: "refused" },
  })
  // branch_pushed
  .put(
    "/branch-pushed",
    async ({ workerId, params, headers, body }) => answer(await control().branchPushed(workerId, held(params, headers), body)),
    {
      params: executionParams,
      headers: leaseHeader,
      body: "branchPushed",
      response: { 200: "accepted", 400: "refused", 409: "refused" },
    },
  )
  // job_published
  .put(
    "/published",
    async ({ workerId, params, headers, body }) => answer(await control().jobPublished(workerId, held(params, headers), body)),
    {
      params: executionParams,
      headers: leaseHeader,
      body: "jobPublished",
      response: { 200: "accepted", 400: "refused", 409: "refused" },
    },
  )
  // job_finished
  .put(
    "/result",
    async ({ workerId, params, headers, body }) => {
      const wrong = malformed(body);
      return wrong === null
        ? answer(await control().jobFinished(workerId, held(params, headers), body))
        : status(400, refuse("bad_request", wrong));
    },
    {
      params: executionParams,
      headers: leaseHeader,
      body: "jobFinished",
      response: { 200: "accepted", 400: "refused", 409: "refused" },
    },
  );

/** What the schema of a result cannot say about its fields: which of them come together. */
function malformed(result: Result): string | null {
  if (result.reason === "completed") return result.commit !== undefined && result.pr === undefined ? "a commit without its PR" : null;
  if (result.reason === "input_required") {
    return (result.pr === undefined) === (result.question.branch === undefined) ? null : "a PR and its branch come together";
  }
  return (result.agent === null) === (result.agent_session_id === null) ? null : "an agent and its session come together";
}
