import { mock } from "bun:test";
import { leaderStatus, stopProcesses } from "../../../packages/workspaced/src/features/processes";
import { updateRun } from "../../../packages/workspaced/src/features/record";

const mutant = process.env.NIRVANA_WORKER_MUTANT;
const stop = stopProcesses;
const status = leaderStatus;
const update = updateRun;
if (mutant === "resume-limit") {
  let extraResume = true;
  mock.module("../../../packages/workspaced/src/features/record/persistence.ts", () => ({
    updateRun(...[db, run, patch]: Parameters<typeof update>) {
      if (extraResume && patch.resumes === 5) {
        extraResume = false;
        return update(db, run, { ...patch, resumes: 4 });
      }
      return update(db, run, patch);
    },
  }));
} else if (mutant === "missing-sweep") {
  mock.module("../../../packages/workspaced/src/features/processes/quiesce.ts", () => ({
    stopProcesses(...[target, options]: Parameters<typeof stop>) {
      return stop(target, { ...options, listMarked: () => [] });
    },
  }));
} else if (mutant === "allow-reused-pid") {
  let reused: Parameters<typeof status>[0] | undefined;
  mock.module("../../../packages/workspaced/src/features/processes/identity.ts", () => ({
    leaderStatus(identity: Parameters<typeof status>[0]) {
      const state = status(identity);
      if (state === "reused" && identity.pid === Number(process.env.NIRVANA_SENTINEL_PID)) reused = identity;
      return state;
    },
  }));
  // Change the signal target, not the daemon's decision to wait for a live child.
  mock.module("../../../packages/workspaced/src/features/processes/quiesce.ts", () => ({
    stopProcesses(...[target, options]: Parameters<typeof stop>) {
      const sentinel = reused;
      reused = undefined;
      if (target.pgid === null && sentinel && status({ ...sentinel, pidStart: sentinel.pidStart - 1 }) === "alive") {
        return stop({ ...target, pgid: sentinel.pid }, options);
      }
      return stop(target, options);
    },
  }));
} else if (mutant === "ignore-checkpoint" || mutant === "finish-before-checkpoint") {
  // Only the daemon is mutated. The server still observes and answers the real transfer.
  globalThis.fetch = new Proxy(globalThis.fetch, {
    async apply(send, _receiver, args: Parameters<typeof fetch>) {
      const [input, init] = args;
      const path = new URL(input instanceof Request ? input.url : input).pathname;
      const method = init?.method ?? (input instanceof Request ? input.method : "GET");
      const response = send(...args);
      if (!path.endsWith("/checkpoint")) return response;
      if (mutant === "finish-before-checkpoint" && method === "PUT") {
        void response.then((reply) => reply.body?.cancel());
        return Response.json({ cancelling: false });
      }
      const reply = await response;
      if (mutant !== "ignore-checkpoint" || method !== "GET" || !reply.ok) return reply;
      // Drop just the restored workspace. Preserve the session, result, base and HTTP success.
      const files = await new Bun.Archive(Bun.zstdDecompressSync(new Uint8Array(await reply.arrayBuffer()))).files();
      if (!files.delete("workspace.diff")) throw new Error("no workspace diff to discard");
      const archive = new Bun.Archive(Object.fromEntries(files));
      return new Response(new Uint8Array(Bun.zstdCompressSync(await archive.bytes())), { status: reply.status });
    },
  });
} else throw new Error(`unknown worker mutant: ${mutant}`);
