import { createIdentities, type Time } from "../src/index.ts";

/** A clock that stands still, and runs what is due when it is moved. */
export class Clock implements Time {
  #now = Date.parse("2026-03-04T05:06:07.000Z");
  #due: { readonly at: number; readonly action: () => void }[] = [];

  now = (): Date => new Date(this.#now);

  after(seconds: number, action: () => void): () => void {
    const entry = { at: this.#now + seconds * 1000, action };
    this.#due.push(entry);
    return () => void (this.#due = this.#due.filter((other) => other !== entry));
  }

  pass(seconds: number): void {
    this.#now += seconds * 1000;
    const due = this.#due.filter(({ at }) => at <= this.#now);
    this.#due = this.#due.filter(({ at }) => at > this.#now);
    for (const { action } of due) action();
  }
}

let made = 0;
const next = (): string => {
  made += 1;
  return made.toString(16).padStart(12, "0");
};
export const identities = createIdentities({ uuid: () => `01950000-0000-7000-8000-${next()}`, token: () => `token-${next()}` });
