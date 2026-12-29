/** What a worker does unless it is told otherwise. Durations are in milliseconds. */
export const WORKER_DEFAULTS = {
  capacity: 5,
  timeout: 2000,
  retryDelay: 1000,
  claimInterval: 300_000,
  pingInterval: 30_000,
  pongTimeout: 10_000,
} as const;
