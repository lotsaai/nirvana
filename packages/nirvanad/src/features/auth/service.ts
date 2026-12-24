import { env } from "cloudflare:workers";
import { Elysia, status } from "elysia";
import { control } from "../../lib/control.ts";
import { sha256 } from "../../lib/digest.ts";
import { models } from "../contract";

const UNAUTHORIZED = Object.freeze({ error: "unauthorized" });
type Headers = { [name: string]: string | undefined };

/** The digest of the bearer token. Digests have one length, so comparing them reveals nothing about the token. */
function tokenDigest({ authorization }: Headers): Promise<string> {
  return sha256(authorization?.startsWith("Bearer ") ? authorization.slice("Bearer ".length) : "");
}

async function isAdmin(digest: string): Promise<boolean> {
  // Without the secret nobody is the admin.
  return !!env.ADMIN_TOKEN && digest === (await sha256(env.ADMIN_TOKEN));
}

// Each plugin covers the routes of the instance that uses it. `derive` runs before validation, so a caller without a
// valid token learns nothing about the schemas.

export const adminAuth = new Elysia({ name: "admin-auth" })
  .guard({ as: "scoped", response: { 401: models.error } })
  .derive({ as: "scoped" }, async ({ headers }) => {
    if (!(await isAdmin(await tokenDigest(headers)))) return status(401, UNAUTHORIZED);
    return {};
  });

export const workerAuth = new Elysia({ name: "worker-auth" })
  .guard({ as: "scoped", response: { 401: models.error } })
  .derive({ as: "scoped" }, async ({ headers }) => {
    const workerId = await control().workerOf(await tokenDigest(headers));
    return workerId === null ? status(401, UNAUTHORIZED) : { workerId };
  });
