import { treaty } from "@elysiajs/eden";
import type { App } from "@nirvana/nirvanad";
import { REFUSAL, type Refusal } from "@nirvana/nirvanad/model";
import type { RetrySettings } from "../../lib/config.ts";

/** `unanswered`: every attempt failed. The worker is then disconnected. `status`: what was answered instead, if anything. */
export type Answer<T> =
  | { kind: "ok"; data: T }
  | { kind: "refused"; refusal: Refusal; detail?: string | undefined }
  | { kind: "unanswered"; status?: number };

const TIMEOUT_MS = 2000;
const RETRIED = [419, 429, 500, 502, 503, 504];

type Reply<T> = { data: T | null; error: { status: number | string; value: object | string } | null };

export function createApi(url: string, token: string) {
  return treaty<App>(url, { headers: { authorization: `Bearer ${token}` }, parseDate: false });
}
export type Api = ReturnType<typeof createApi>;

/** The refusal in an answer, or null for any other error. */
function refusalOf(value: object | string): { refusal: Refusal; detail?: string } | null {
  if (typeof value !== "object" || !("refusal" in value)) return null;
  const refusal = REFUSAL.find((r) => r === value.refusal);
  if (!refusal) return null;
  return "detail" in value && typeof value.detail === "string" ? { refusal, detail: value.detail } : { refusal };
}

/**
 * One REST call with its retries. `send` gets the signal that ends an attempt after 2 seconds. `until` (epoch
 * milliseconds) ends the retries early: those of a renewal stop when its lease expires. So does `wanted`: a report is
 * not retried on a worker that is disconnected.
 */
export async function request<T>(
  send: (signal: AbortSignal) => Promise<Reply<T>>,
  retry: RetrySettings,
  { until = Infinity, wanted = () => true }: { until?: number; wanted?: () => boolean } = {},
): Promise<Answer<T>> {
  for (let attempt = 0; ; attempt++) {
    const reply = await send(AbortSignal.timeout(TIMEOUT_MS)).catch(() => null);
    if (reply && !reply.error && reply.data !== null) return { kind: "ok", data: reply.data };
    if (reply?.error) {
      const refused = refusalOf(reply.error.value);
      if (refused) return { kind: "refused", ...refused };
      const status = Number(reply.error.status);
      if (!RETRIED.includes(status)) return { kind: "unanswered", status };
    }
    const delay = retry.retryDelay * 1000 * 2 ** attempt;
    if (attempt >= retry.retries || Date.now() + delay >= until) return { kind: "unanswered" };
    await Bun.sleep(delay);
    if (!wanted()) return { kind: "unanswered" };
  }
}
