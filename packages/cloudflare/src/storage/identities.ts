import { createIdentities, type ControlIdentities } from "@nirvana/control-plane";
import { eq } from "drizzle-orm";
import type { DrizzleSqliteDODatabase } from "drizzle-orm/durable-sqlite";
import { identityClock } from "./schema.ts";

const RAND_B_MASK = (1n << 62n) - 1n;
const RANDOM_MASK = (1n << 74n) - 1n;

export function durableIdentities(db: DrizzleSqliteDODatabase, atomic: (operation: () => string) => string): ControlIdentities {
  // Even a UUID allocated by a rolled-back transaction must not repeat in this instance.
  let highWater = "";
  return createIdentities({
    uuid: () =>
      atomic(() => {
        const stored = db.select({ last: identityClock.last }).from(identityClock).where(eq(identityClock.slot, 1)).get()?.last ?? "";
        const last = stored > highWater ? stored : highWater;
        const previousMs = last ? Number.parseInt(`${last.slice(0, 8)}${last.slice(9, 13)}`, 16) : -1;
        let ms = Date.now();
        let random: bigint;
        if (ms > previousMs) {
          const entropy = crypto.getRandomValues(new Uint8Array(10)).toHex();
          random = BigInt(`0x${entropy}`) & RANDOM_MASK;
        } else {
          ms = previousMs;
          const randA = BigInt(`0x${last.slice(15, 18)}`) << 62n;
          const randB = BigInt(`0x${last.slice(19, 23)}${last.slice(24)}`) & RAND_B_MASK;
          random = (randA | randB) + 1n;
          if (random > RANDOM_MASK) {
            ms++;
            random = 0n;
          }
        }

        const time = ms.toString(16).padStart(12, "0");
        const a = (random >> 62n).toString(16).padStart(3, "0");
        const b = ((random & RAND_B_MASK) | (2n << 62n)).toString(16);
        highWater = `${time.slice(0, 8)}-${time.slice(8)}-7${a}-${b.slice(0, 4)}-${b.slice(4)}`;
        db.insert(identityClock)
          .values({ slot: 1, last: highWater })
          .onConflictDoUpdate({ target: identityClock.slot, set: { last: highWater } })
          .run();
        return highWater;
      }),
    token: () => crypto.getRandomValues(new Uint8Array(32)).toHex(),
  });
}
