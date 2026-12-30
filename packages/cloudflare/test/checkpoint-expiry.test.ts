import { expect, test } from "bun:test";
import { executionId, timestamp } from "@nirvana/wire";
import { checkpoints } from "../src/checkpoints.ts";

const access = checkpoints({
  CHECKPOINTS: { head: async () => null },
  R2_BUCKET: "checkpoints",
  R2_ACCOUNT_ID: "account",
  R2_ACCESS_KEY_ID: "test-key",
  R2_SECRET_ACCESS_KEY: "test-secret",
});
const execution = executionId("01950000-0000-7000-8000-000000000001");

test.each([
  ["2000-01-01T00:00:00.000Z", "1"],
  ["2099-01-01T00:00:00.000Z", "604800"],
])("checkpoint grants clamp signing expiry for %s", (expiry, expected) => {
  const expiresAt = timestamp(expiry);
  const origin = "https://worker.example";
  for (const grant of [access.grantUpload(execution, expiresAt, origin), access.grantDownload(execution, expiresAt, origin)]) {
    expect(new URL(grant.url).searchParams.get("X-Amz-Expires")).toBe(expected);
    expect(grant.expires_at).toBe(expiresAt);
  }
});
