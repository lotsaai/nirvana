import type { RunRef, SnapshotRef } from "./types.ts";

const isRunRef = (value: string): value is RunRef => value !== "";
const isSnapshotRef = (value: string): value is SnapshotRef => value !== "";

/** For whoever makes them: to the worker they are opaque. */
export function runRef(value: string): RunRef {
  if (!isRunRef(value)) throw new Error("a run has to have a name");
  return value;
}

export function snapshotRef(value: string): SnapshotRef {
  if (!isSnapshotRef(value)) throw new Error("a snapshot has to have a name");
  return value;
}
