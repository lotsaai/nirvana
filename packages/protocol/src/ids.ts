import type { Json } from "./json.ts";

const V7 = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u;

/** A new UUID v7. Every primary key in nirvana is one; a lease's id is also its token. */
export const newId = (): string => Bun.randomUUIDv7();

/**
 * True for the lowercase canonical form with version nibble 7 and the RFC 9562 variant (8, 9, a, b).
 * Ids are compared for equality only, never ordered: the time prefix is not a fencing number.
 */
export const isUuidV7 = (s: Json | undefined): s is string => typeof s === "string" && V7.test(s);

export function assertUuidV7(s: Json | undefined, what = "id"): string {
  if (!isUuidV7(s)) {
    throw new RangeError(`${what} must be a lowercase UUID v7 (xxxxxxxx-xxxx-7xxx-[89ab]xxx-xxxxxxxxxxxx)`);
  }
  return s;
}
