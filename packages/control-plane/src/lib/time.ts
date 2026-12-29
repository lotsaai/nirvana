import { timestamp } from "@nirvana/wire";
import type { Timestamp } from "@nirvana/wire";

export interface Time {
  now(): Date;
  /** Returns what cancels the action. */
  after(seconds: number, action: () => void): () => void;
}

export const timestampOf = (time: Date): Timestamp => timestamp(time.toISOString());

export const secondsAfter = (time: Date, seconds: number): Date => new Date(time.getTime() + seconds * 1000);
