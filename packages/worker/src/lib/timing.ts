/** The longest delay that a timer takes, in milliseconds. A longer one would fire at once. */
export const MAX_DELAY = 2 ** 31 - 1;

/** The clock of the worker, and its timers. */
export interface Time {
  now(): Date;
  /** Returns what cancels the action. A delay beyond MAX_DELAY may be cut short to it. */
  after(seconds: number, action: () => void): () => void;
}

/** In milliseconds. The delay is that before the first retry, and doubles with each further one. */
export interface RetryPolicy {
  readonly timeout: number;
  readonly delay: number;
}

export class TimedOut extends Error {
  override readonly name = "TimedOut";
}

/** Settles as `promise` does, and rejects with TimedOut when it has not settled in time. */
export async function within<T>(time: Time, promise: Promise<T>, ms: number, what: string): Promise<T> {
  const { promise: expired, reject } = Promise.withResolvers<never>();
  const cancel = time.after(ms / 1000, () => reject(new TimedOut(`no ${what} within ${ms} ms`)));
  try {
    return await Promise.race([promise, expired]);
  } finally {
    cancel();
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

/** Schedule a retry only while the operation still owns its connection or lease. */
export async function backoff(time: Time, retry: RetryPolicy, failure: number, signal: AbortSignal, cap = MAX_DELAY): Promise<void> {
  if (signal.aborted) return;
  const delay = Math.min(retry.delay * 2 ** (failure - 1), cap, MAX_DELAY);
  const { promise, resolve } = Promise.withResolvers<null>();
  const cancel = time.after(delay / 1000, () => resolve(null));
  await unlessAborted(promise, signal);
  cancel();
}
