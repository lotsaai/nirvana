import type { Request as CloudflareRequest } from "@cloudflare/workers-types";
import { control } from "../../lib/control.ts";
import type { Model, WorkerId } from "../contract";

const HANDOVER_HEADER = "x-nirvana-socket";
type Handover = { workerId: WorkerId; stated: Model["socketQuery"] };

/**
 * RPC cannot return a WebSocket, so an upgrade goes to the control object as a request that names its worker. The
 * header is always overwritten here, and nothing else reaches the control object's `fetch`.
 */
export async function openSocket(request: Request, workerId: WorkerId, stated: Model["socketQuery"]): Promise<Response> {
  const handover: Handover = { workerId, stated };
  const headers = new Headers(request.headers);
  headers.set(HANDOVER_HEADER, JSON.stringify(handover));
  // One Request and one Response at run time, declared once by Cloudflare and once by Bun.
  const upgrade = new Request(request, { headers }) as object as CloudflareRequest;
  return (await control().fetch(upgrade)) as object as Response;
}

export function readHandover(request: CloudflareRequest): Handover {
  return JSON.parse(request.headers.get(HANDOVER_HEADER) ?? "null");
}
