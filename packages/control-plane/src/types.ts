import type { ControlDb } from "@nirvana/db";

export type Db = ControlDb;
export type Tx = Parameters<Parameters<Db["transaction"]>[0]>[0];

/** Every mutation is one BEGIN IMMEDIATE transaction: the write lock is taken up front, so a reader-turned-writer never hits SQLITE_BUSY_SNAPSHOT. */
export const IMMEDIATE = { behavior: "immediate" } as const;

export type FailReason =
  | "no_such_task"
  | "not_queued"
  | "worker_mismatch"
  | "no_capacity"
  | "stale_lease"
  | "lease_expired"
  | "bad_state"
  | "conflict"
  | "no_such_session"
  | "bad_terminal"
  | "bad_request";

/** Expected outcomes are values, never exceptions. */
export type Fail = { ok: false; reason: FailReason; detail?: string };
export type Ok<T extends object = object> = { ok: true; replay?: boolean } & T;

/**
 * Time source for an op. Ops read it once, inside the transaction after BEGIN IMMEDIATE has taken the write lock,
 * so waiting for the lock cannot leave an op acting on a stale timestamp. Defaults to `Date.now`.
 */
export type Clock = () => number;
/** Narrow a value that the surrounding code guarantees is present; a miss is a programmer error, not an expected failure. */
export function must<T>(value: T | null | undefined, what: string): T {
  if (value === null || value === undefined) throw new Error(`${what} is missing`);
  return value;
}

export const readClock = (c: Clock | undefined): number => (c ?? Date.now)();
