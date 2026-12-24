import { Elysia, status } from "elysia";
import { control } from "../../lib/control.ts";
import { workerAuth } from "../auth";
import { answer, models, refuse } from "../contract";

export const dispatchRoutes = new Elysia({ name: "dispatch", normalize: false })
  .use(workerAuth)
  .model(models)
  // lease_acquire
  .post(
    "/leases",
    async ({ workerId, body }) =>
      body.slots > body.capacity
        ? status(400, refuse("bad_request", "slots exceeds capacity"))
        : answer(await control().leaseAcquire(workerId, body)),
    { body: "leaseAcquire", response: { 200: "acquired", 400: "refused", 409: "refused" } },
  );
