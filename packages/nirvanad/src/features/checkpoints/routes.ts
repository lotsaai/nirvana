import { Elysia, status } from "elysia";
import { control } from "../../lib/control.ts";
import { adminAuth, workerAuth } from "../auth";
import { answer, held, executionParams, jobParams, leaseHeader, models, refuse } from "../contract";
import { checkpointResponse, toCloudflare, transcriptResponse } from "./service.ts";

/** An admin reads the transcript of a job or of a job execution. */
export const transcriptRoutes = new Elysia({ name: "transcripts", normalize: false })
  .use(adminAuth)
  .model(models)
  .get("/jobs/:id/transcript", async ({ params }) => transcriptResponse(await control().checkpointOfJob(params.id)), {
    params: jobParams,
    response: { 200: "transcript", 404: "error" },
  })
  .get(
    "/executions/:execution_id/transcript",
    async ({ params }) => transcriptResponse(await control().checkpointOfExecution(params.execution_id)),
    { params: executionParams, response: { 200: "transcript", 404: "error" } },
  );

export const checkpointRoutes = new Elysia({ name: "checkpoints", normalize: false, prefix: "/executions/:execution_id" })
  .use(workerAuth)
  .model(models)
  // checkpoint_read
  .get(
    "/checkpoint",
    async ({ workerId, params, headers }) => {
      const r = await control().transcriptRead(workerId, held(params, headers));
      if ("refusal" in r) throw status(r.refusal === "bad_request" ? 400 : 409, r);
      return checkpointResponse(r);
    },
    {
      params: executionParams,
      headers: leaseHeader,
      response: { 200: "checkpoint", 400: "refused", 404: "error", 409: "refused" },
    },
  )
  // checkpoint_upload
  .put(
    "/checkpoint",
    async ({ workerId, params, headers, request }) => {
      const length = Number(request.headers.get("content-length"));
      if (!request.body || !Number.isSafeInteger(length) || length <= 0) {
        return status(400, refuse("bad_request", "a body with its length is required"));
      }
      return answer(await control().checkpointUpload(workerId, held(params, headers), toCloudflare(request.body), length));
    },
    { params: executionParams, headers: leaseHeader, parse: "none", response: { 200: "accepted", 400: "refused", 409: "refused" } },
  );
