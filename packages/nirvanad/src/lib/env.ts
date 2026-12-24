import type { DurableObjectNamespace, R2Bucket } from "@cloudflare/workers-types";
import type { ControlObject } from "../control-object.ts";

declare global {
  namespace Cloudflare {
    /** The bindings of wrangler.jsonc. */
    interface Env {
      CONTROL: DurableObjectNamespace<ControlObject>;
      /** The checkpoints, by job execution id. */
      TRANSCRIPTS: R2Bucket;
      /** A secret. */
      ADMIN_TOKEN: string;
      /** Seconds. */
      LEASE_TTL: number;
      /** At most NOTIFY_LIMIT job_available notifications within NOTIFY_INTERVAL seconds. */
      NOTIFY_LIMIT: number;
      NOTIFY_INTERVAL: number;
    }
  }
}

export type Env = Cloudflare.Env;
