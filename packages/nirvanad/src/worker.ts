import { Elysia, status, type ValidationError } from "elysia";
import { CloudflareAdapter } from "elysia/adapter/cloudflare-worker";
import { refuse } from "./features/contract";
import { dispatchRoutes } from "./features/dispatch";
import { executionRoutes, reportRoutes } from "./features/executions";
import { checkpointRoutes, transcriptRoutes } from "./features/checkpoints";
import { jobRoutes } from "./features/jobs";
import { PAGE } from "./features/page";
import { questionRoutes } from "./features/questions";
import { socketRoutes, workerRoutes } from "./features/workers";

export { ControlObject } from "./control-object.ts";

const PAGE_HEADERS = Object.freeze({
  "content-type": "text/html; charset=utf-8",
  "content-security-policy": "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'",
});

/** Which field is wrong and why, without the value that was sent. */
function describe({ type, all }: Pick<ValidationError, "type" | "all">): string {
  const [first] = all;
  return first?.summary === undefined ? `invalid ${type}` : `invalid ${type}: ${first.path} ${first.message}`;
}

/** The Cloudflare Worker: it serves the REST API and passes each request to the control object. It holds no state. */
const app = new Elysia({ adapter: CloudflareAdapter, normalize: false })
  .onError(({ code, error }) => {
    if (typeof code === "number") return; // a status that a route has thrown
    if (code === "NOT_FOUND") return status(404, { error: "not found" });
    if (code === "PARSE") return status(400, refuse("bad_request", error.message));
    // An answer that does not match its own schema is a defect here, not in the request.
    if (code === "VALIDATION" && error.type !== "response") return status(400, refuse("bad_request", describe(error)));
    console.error(error);
    return status(500, { error: "internal" });
  })
  .get("/", () => new Response(PAGE, { headers: PAGE_HEADERS }))
  .use(jobRoutes)
  .use(questionRoutes)
  .use(workerRoutes)
  .use(transcriptRoutes)
  .use(checkpointRoutes)
  .use(socketRoutes)
  .use(dispatchRoutes)
  .use(executionRoutes)
  .use(reportRoutes)
  .compile();

export type App = typeof app;
export default app;
