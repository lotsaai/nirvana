import type { Disposable } from "@cloudflare/workers-types";
import { Elysia, status } from "elysia";
import { control } from "../../lib/control.ts";
import { adminAuth } from "../auth";
import { failure, isError, outcome, type AdminError, commentParams, jobParams, models, type Model } from "../contract";

/** 201 for a job made by this request, 200 for the one its key already names. */
function created<T extends Model["createdJob"]>(r: T | (AdminError & Disposable)) {
  return isError(r) ? failure(r) : status(r.created ? 201 : 200, r);
}

export const jobRoutes = new Elysia({ name: "jobs", normalize: false })
  .use(adminAuth)
  .model(models)
  .post("/jobs", async ({ body }) => created(await control().createJob(body)), {
    body: "createJob",
    response: { 200: "createdJob", 201: "createdJob", 404: "error", 409: "error" },
  })
  .get("/jobs", ({ query }) => control().listJobs(query), { query: "jobQuery", response: { 200: "jobList" } })
  .get("/jobs/:id", async ({ params }) => outcome(await control().getJob(params.id)), {
    params: jobParams,
    response: { 200: "jobDetail", 404: "error", 409: "error" },
  })
  .patch("/jobs/:id", async ({ params }) => outcome(await control().cancelJob(params.id)), {
    params: jobParams,
    body: "cancelJob",
    response: { 200: "jobState", 404: "error", 409: "error" },
  })
  .delete(
    "/jobs/:id",
    async ({ params }) => {
      const r = await control().deleteJob(params.id);
      return isError(r) ? failure(r) : new Response(null, { status: 204 });
    },
    { params: jobParams, response: { 404: "error", 409: "error" } },
  )
  // A reply is a comment, and it creates the job that resumes.
  .post("/jobs/:id/comments", async ({ params, body }) => created(await control().reply(params.id, body)), {
    params: jobParams,
    body: "replyCall",
    response: { 200: "createdReply", 201: "createdReply", 404: "error", 409: "error" },
  })
  .post("/comments/:id/jobs", async ({ params, body }) => created(await control().resumeAgain(params.id, body.key)), {
    params: commentParams,
    body: "resumeCall",
    response: { 200: "createdJob", 201: "createdJob", 404: "error", 409: "error" },
  });
