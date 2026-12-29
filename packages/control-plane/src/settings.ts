import type { LeaseSettings } from "./features/leases";

/** Durations are in seconds. */
export const DEFAULT_LEASES: LeaseSettings = { leaseTtl: 30, checkpointUrlTtl: 900, announcements: { limit: 1, interval: 5 } };

/** The most seconds that still give a timestamp with a year of four digits. */
export const maxDuration = (now: Date): number => Math.floor((Date.UTC(9999, 0, 1) - now.getTime()) / 1000);
