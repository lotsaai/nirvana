import type { DurableObjectStorage } from "@cloudflare/workers-types";
import { type ControlIdentities, type ControlState, isThenable } from "@nirvana/control-plane";
import { drizzle } from "drizzle-orm/durable-sqlite";
import { migrate } from "drizzle-orm/durable-sqlite/migrator";
import migrations from "../../drizzle/migrations.js";
import { durableIdentities } from "./identities.ts";
import { openRecords } from "./records.ts";

export async function openStorage(storage: DurableObjectStorage): Promise<{ state: ControlState; identities: ControlIdentities }> {
  const db = drizzle(storage);
  await migrate(db, migrations);
  let depth = 0;
  const identities = durableIdentities(db, (operation) => (depth > 0 ? operation() : storage.transactionSync(operation)));
  const state: ControlState = {
    async transaction(operation) {
      return storage.transactionSync(() => {
        let open = true;
        depth++;
        try {
          const result = operation(openRecords(db, () => open));
          if (isThenable(result)) throw new Error("a transaction cannot wait for anything");
          return result;
        } finally {
          open = false;
          depth--;
        }
      });
    },
  };
  return { state, identities };
}
