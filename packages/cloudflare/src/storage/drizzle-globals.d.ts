import type * as Cloudflare from "@cloudflare/workers-types";

// Drizzle's Durable Object driver looks up these types in the global scope.
declare global {
  type DurableObjectStorage = Cloudflare.DurableObjectStorage;
  type SqlStorageValue = Cloudflare.SqlStorageValue;
  type SqlStorageCursor<Row extends Record<string, SqlStorageValue>> = Cloudflare.SqlStorageCursor<Row>;
}
