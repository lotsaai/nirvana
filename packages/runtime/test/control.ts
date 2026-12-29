import { expect, onTestFinished } from "bun:test";
import {
  createControlPlane,
  createEndpoint,
  createIdentities,
  createMemoryCheckpoints,
  createMemoryState,
  DEFAULT_LEASES,
} from "@nirvana/control-plane";
import { listen } from "@nirvana/runtime/server";
import { systemTime as time } from "@nirvana/runtime";

export const address = { hostname: "127.0.0.1", port: 0 };
export function serve() {
  const checkpoints = createMemoryCheckpoints({ secret: new Uint8Array(32), time });
  const identities = createIdentities({ uuid: () => Bun.randomUUIDv7(), token: () => crypto.randomUUID() });
  const errors: string[] = [];
  const log = (level: string, message: string) => {
    if (level === "error") errors.push(message);
  };
  const control = createControlPlane(
    { adminToken: "admin", leases: DEFAULT_LEASES },
    { time, checkpoints, identities, state: createMemoryState(), log },
  );
  const server = listen(address, createEndpoint({ control, checkpoints, log }));
  onTestFinished(async () => {
    await server.stop(true);
    expect(errors).toEqual([]);
  });
  return { control, controlUrl: server.url.origin };
}
