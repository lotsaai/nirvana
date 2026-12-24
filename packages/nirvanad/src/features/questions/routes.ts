import { Elysia } from "elysia";
import { control } from "../../lib/control.ts";
import { adminAuth } from "../auth";
import { outcome, jobParams, models } from "../contract";

export const questionRoutes = new Elysia({ name: "questions", normalize: false })
  .use(adminAuth)
  .model(models)
  .get("/jobs/:id/comments", async ({ params }) => outcome(await control().listComments(params.id)), {
    params: jobParams,
    response: { 200: "commentList", 404: "error", 409: "error" },
  })
  .get("/questions", () => control().openQuestions(), { response: { 200: "questionList" } });
