import type { DrizzleSqliteDODatabase } from "drizzle-orm/durable-sqlite";
import type { Id } from "../contract";
import type * as schema from "./schema.ts";

export type Db = DrizzleSqliteDODatabase<typeof schema>;
export type Tx = Parameters<Parameters<Db["transaction"]>[0]>[0];

export type Settings = {
  /** Seconds. */
  leaseTtl: number;
  /** At most `notifyLimit` job_available notifications within `notifyInterval` seconds. */
  notifyLimit: number;
  notifyInterval: number;
};

/** One atomic operation: its transaction, its single reading of the clock, and the maker of its ids. */
export type Op = { tx: Tx; now: number; newId: <T extends Id>() => T; settings: Settings };
