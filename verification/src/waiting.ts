export const DEFAULT_TIMEOUT_MS = 5000;

export interface WaitOptions {
  /** Which matching item to wait for, counted from 1. Items that arrived before the wait count too. */
  readonly nth?: number;
  readonly timeoutMs?: number;
}

/** Settles as `promise` does, and rejects when it has not settled in time. */
export async function within<T>(promise: Promise<T>, timeoutMs: number, what: string): Promise<T> {
  const { promise: expired, reject } = Promise.withResolvers<never>();
  const timer = setTimeout(() => reject(new Error(`no ${what} within ${timeoutMs} ms`)), timeoutMs);
  try {
    return await Promise.race([promise, expired]);
  } finally {
    clearTimeout(timer);
  }
}

/** What a test double has received, in order, which a test can wait on. */
export class RecordLog<T> {
  readonly #items: T[] = [];
  readonly #waiting = new Set<() => void>();
  #failure: Error | null = null;

  get items(): readonly T[] {
    return this.#items;
  }

  append(item: T): void {
    this.#items.push(item);
    this.#wake();
  }

  /** Nothing more arrives: every present and later wait for an item that is not there rejects with this error. */
  fail(error: Error): void {
    this.#failure ??= error;
    this.#wake();
  }

  waitFor<S extends T>(matches: (item: T) => item is S, what: string, options?: WaitOptions): Promise<S>;
  waitFor(matches: (item: T) => boolean, what: string, options?: WaitOptions): Promise<T>;
  async waitFor(matches: (item: T) => boolean, what: string, options: WaitOptions = {}): Promise<T> {
    const { nth = 1, timeoutMs = DEFAULT_TIMEOUT_MS } = options;
    const { promise, resolve, reject } = Promise.withResolvers<T>();
    const check = () => {
      const found = this.#items.filter(matches).slice(nth - 1, nth);
      for (const item of found) resolve(item);
      if (found.length === 0 && this.#failure) reject(this.#failure);
    };
    this.#waiting.add(check);
    try {
      check();
      return await within(promise, timeoutMs, nth === 1 ? what : `${what} number ${nth}`);
    } finally {
      this.#waiting.delete(check);
    }
  }

  #wake(): void {
    for (const check of this.#waiting) check();
  }
}
