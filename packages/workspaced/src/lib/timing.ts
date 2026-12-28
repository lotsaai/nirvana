/** The longest delay that a timer takes. A longer one would fire at once. */
export const MAX_DELAY = 2 ** 31 - 1;

/** In milliseconds. The delay is that before the first retry, and doubles with each further one. */
export interface RetryPolicy {
  readonly timeout: number;
  readonly delay: number;
}

export class TimedOut extends Error {
  override readonly name = "TimedOut";
}

/** Settles as `promise` does, and rejects with TimedOut when it has not settled in time. */
export async function within<T>(promise: Promise<T>, ms: number, what: string): Promise<T> {
  const { promise: expired, reject } = Promise.withResolvers<never>();
  const timer = setTimeout(() => reject(new TimedOut(`no ${what} within ${ms} ms`)), ms);
  try {
    return await Promise.race([promise, expired]);
  } finally {
    clearTimeout(timer);
  }
}

/** Settles as `promise` does, unless the signal is aborted first. Null then. */
export async function unlessAborted<T>(promise: Promise<T>, signal: AbortSignal): Promise<T | null> {
  const { promise: aborted, resolve } = Promise.withResolvers<null>();
  const onAbort = () => resolve(null);
  if (signal.aborted) onAbort();
  signal.addEventListener("abort", onAbort);
  try {
    return await Promise.race([promise, aborted]);
  } finally {
    signal.removeEventListener("abort", onAbort);
  }
}
