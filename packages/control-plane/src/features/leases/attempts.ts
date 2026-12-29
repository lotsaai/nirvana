import type { JobId, ReleaseReason } from "@nirvana/wire";
import { compareIds } from "../../lib/pages.ts";
import type { ControlRecords } from "../state";
import type { Attempt } from "./types.ts";

export const attemptsOf = (records: ControlRecords, job: JobId): readonly Attempt[] =>
  records.attemptsOf(job).toSorted((a, b) => compareIds(a.id, b.id));

/** The attempt that did the work which is being published. A job enters `publishing` once, so there is one at most. */
export const workOf = (records: ControlRecords, job: JobId): Attempt | undefined =>
  records.attemptsOf(job).find(({ published }) => published !== null);

/** At most one: the attempt whose lease is active or expired. */
export const unreleasedOf = (records: ControlRecords, job: JobId): Attempt | undefined =>
  records.attemptsOf(job).find(({ lease }) => lease === "active" || lease === "expired");

export const release = (records: ControlRecords, attempt: Attempt, reason: ReleaseReason): void =>
  records.saveAttempt({ ...attempt, lease: reason });
