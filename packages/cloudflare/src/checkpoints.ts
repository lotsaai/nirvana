import type { R2Bucket } from "@cloudflare/workers-types";
import type { CheckpointAccess } from "@nirvana/control-plane";
import type { ExecutionId, SignedUrl, Timestamp } from "@nirvana/wire";
import { sign } from "aws4";

export interface CheckpointBindings {
  readonly CHECKPOINTS: Pick<R2Bucket, "head">;
  readonly R2_BUCKET: string;
  readonly R2_ACCOUNT_ID: string;
  readonly R2_ACCESS_KEY_ID: string;
  readonly R2_SECRET_ACCESS_KEY: string;
  readonly LOCAL_R2?: string;
}

export function checkpoints(env: CheckpointBindings): CheckpointAccess {
  const credentials = { accessKeyId: env.R2_ACCESS_KEY_ID, secretAccessKey: env.R2_SECRET_ACCESS_KEY };
  if (!credentials.accessKeyId || !credentials.secretAccessKey || !env.R2_BUCKET || (!env.LOCAL_R2 && !env.R2_ACCOUNT_ID)) {
    throw new Error("Missing R2 configuration");
  }
  const grant =
    (method: "GET" | "PUT") =>
    (execution: ExecutionId, expires_at: Timestamp, origin: string): SignedUrl => {
      const endpoint = env.LOCAL_R2
        ? new URL("/cdn-cgi/local/r2/s3", origin)
        : new URL(`https://${env.R2_ACCOUNT_ID}.r2.cloudflarestorage.com`);
      const seconds = Math.min(604800, Math.max(1, Math.ceil((Date.parse(expires_at) - Date.now()) / 1000)));
      const path = `${endpoint.pathname.replace(/\/$/u, "")}/${env.R2_BUCKET}/${execution}?X-Amz-Expires=${seconds}`;
      const headers = method === "PUT" ? { "Content-Type": "application/zstd" } : {};
      // The grant is part of the synchronous SQLite transaction. Uploads go straight to S3, not through this Worker.
      const signed = sign({ service: "s3", region: "auto", signQuery: true, method, host: endpoint.host, path, headers }, credentials);
      return { url: `${endpoint.origin}${signed.path}`, expires_at };
    };
  return {
    grantUpload: grant("PUT"),
    grantDownload: grant("GET"),
    exists: async (execution) => (await env.CHECKPOINTS.head(execution)) !== null,
  };
}
