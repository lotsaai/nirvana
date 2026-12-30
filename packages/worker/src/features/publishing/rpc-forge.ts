import { createWireClient, RefusalError } from "@nirvana/wire";
import type { ForgeMethod, WireClient } from "@nirvana/wire";
import type { Forge } from "./types.ts";

/** The forge behind the interface of docs/design/wire-v0.md, 8.2. */
export function createRpcForge(post: (body: string, signal: AbortSignal) => Promise<string>): Forge {
  const client = (signal: AbortSignal): WireClient<ForgeMethod> => createWireClient<ForgeMethod>((body) => post(body, signal));
  return {
    async create(request, signal) {
      try {
        return { kind: "created", pr: (await client(signal).call("forge_create_pr", request)).pr };
      } catch (error) {
        if (error instanceof RefusalError && error.refusal.code === -32020) return { kind: "refused", reason: "already_open" };
        throw error;
      }
    },
    find: async ({ repo, branch }, signal) => (await client(signal).call("forge_find_pr", { repo, branch })).pr,
    read: async ({ url }, signal) => (await client(signal).call("forge_read_pr", { url })).pr,
    update: async (request, signal) => (await client(signal).call("forge_update_pr", request)).pr,
  };
}
