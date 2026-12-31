import type { Time } from "@nirvana/worker";

/** Far more than any test needs at one instant. */
const MAX_REQUESTS = 5000;

/** A clock that only the test moves. */
export class VirtualTime implements Time {
  #now: Date;
  #order = 0;
  readonly #scheduled = new Map<number, { due: number; readonly action: () => void }>();

  constructor(start: Date) {
    this.#now = start;
  }

  get scheduled(): number {
    return this.#scheduled.size;
  }

  now(): Date {
    return new Date(this.#now);
  }

  after(seconds: number, action: () => void): () => void {
    this.#order += 1;
    const id = this.#order;
    this.#scheduled.set(id, { due: this.#now.getTime() + Math.round(seconds * 1000), action });
    return () => void this.#scheduled.delete(id);
  }

  /** Runs the next action that is due until then, in the order of deadlines and then of registration. */
  runNext(until: Date): boolean {
    const [next] = [...this.#scheduled]
      .filter(([, { due }]) => due <= until.getTime())
      .toSorted(([one, a], [other, b]) => a.due - b.due || one - other);
    if (!next) return false;
    const [id, { due, action }] = next;
    this.#scheduled.delete(id);
    if (due > this.#now.getTime()) this.#now = new Date(due);
    action();
    return true;
  }

  moveTo(instant: Date): void {
    this.#now = new Date(instant);
  }

  /** The server clock advances while all currently scheduled clients are suspended. */
  suspendClients(ms: number): void {
    for (const timer of this.#scheduled.values()) timer.due += ms;
    this.moveTo(new Date(this.#now.getTime() + ms));
  }

  readonly #work = new Set<Promise<null>>();
  readonly #requests = { at: 0, count: 0 };
  #failure: Error | null = null;

  /** Counts a request of an application. One that asks without end while no time passes gets no answer, and fails the test. */
  allows(what: string): boolean {
    const at = this.#now.getTime();
    if (this.#requests.at !== at) Object.assign(this.#requests, { at, count: 0 });
    this.#requests.count += 1;
    if (this.#requests.count > MAX_REQUESTS) this.#failure ??= new Error(`an application asks without end while no time passes: ${what}`);
    return this.#failure === null;
  }

  /** Whether an application does something that takes tasks which nothing here can see. */
  get isBusy(): boolean {
    return this.#work.size > 0;
  }

  /** No time passes before this has settled, whatever else does. */
  holdFor(work: Promise<null>): void {
    this.#work.add(work);
    void work
      .finally(() => this.#work.delete(work))
      .catch((error: Error) => {
        this.#failure ??= error;
      });
  }

  async settle(): Promise<void> {
    do {
      while (this.isBusy) await Promise.all(this.#work);
      // Yield to queued continuations without advancing simulated time.
      const { promise, resolve } = Promise.withResolvers<null>();
      setImmediate(() => resolve(null));
      await promise;
      if (this.#failure) throw this.#failure;
      // Whatever has gone on in the meantime can have begun something.
    } while (this.isBusy || this.runNext(this.now()));
  }

  async advance(ms: number): Promise<void> {
    const until = new Date(this.#now.getTime() + ms);
    await this.settle();
    while (this.runNext(until)) await this.settle();
    this.moveTo(until);
    await this.settle();
  }
}

/** A stream that the test writes. */
export class Stream<T> implements AsyncIterable<T> {
  readonly #items: T[] = [];
  #isEnded = false;
  #failure: Error | null = null;
  #changed = Promise.withResolvers<null>();

  push(item: T): void {
    if (this.#isEnded) return;
    this.#items.push(item);
    this.#changed.resolve(null);
  }

  fail(error: Error): void {
    this.#failure = error;
    this.end();
  }

  end(): void {
    this.#isEnded = true;
    this.#changed.resolve(null);
  }

  async *[Symbol.asyncIterator](): AsyncGenerator<T> {
    for (;;) {
      while (this.#items.length > 0) yield* this.#items.splice(0, 1);
      if (this.#failure) throw this.#failure;
      if (this.#isEnded) return;
      this.#changed = Promise.withResolvers<null>();
      await this.#changed.promise;
    }
  }
}
