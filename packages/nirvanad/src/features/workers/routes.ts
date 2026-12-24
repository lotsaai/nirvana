import { Elysia, status } from "elysia";
import { control } from "../../lib/control.ts";
import { hex, sha256 } from "../../lib/digest.ts";
import { adminAuth, workerAuth } from "../auth";
import { models } from "../contract";
import { openSocket } from "./socket.ts";

export const workerRoutes = new Elysia({ name: "workers", normalize: false })
  .use(adminAuth)
  .model(models)
  .get("/workers", () => control().listWorkers(), { response: { 200: "workerList" } })
  .post(
    "/workers",
    async ({ body }) => {
      // Returned once. Only its digest is stored.
      const token = hex(crypto.getRandomValues(new Uint8Array(32)));
      const { id } = await control().addWorker(body.host, await sha256(token));
      return status(201, { id, token });
    },
    { body: "addWorker", response: { 201: "addedWorker" } },
  );

export const socketRoutes = new Elysia({ name: "socket", normalize: false })
  .use(workerAuth)
  .model(models)
  .get(
    "/socket",
    ({ workerId, query, request }) =>
      request.headers.get("upgrade") === "websocket" ? openSocket(request, workerId, query) : status(426, { error: "websocket only" }),
    { query: "socketQuery", response: { 426: "error" } },
  );
