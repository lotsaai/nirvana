import { afterEach } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { branchName, commentId, commitId, executionId, gitRef, jobId, leaseId, repositoryUrl, timestamp, workerId } from "@nirvana/wire";
import type { LeaseGrant, WorkerTags } from "@nirvana/wire";
import { Evidence } from "../src/evidence.ts";

type Undo = () => Promise<void> | void;
export type Defer = (undo: Undo) => void;

/** Registers what has to be undone after the present test, whether it passes or not. The last one is undone first. */
export function useCleanup(): Defer {
  const pending: Undo[] = [];
  afterEach(async () => {
    const errors: Error[] = [];
    for (let undo = pending.pop(); undo; undo = pending.pop()) {
      try {
        await undo();
      } catch (error) {
        errors.push(error instanceof Error ? error : new Error(String(error)));
      }
    }
    if (errors.length > 0) throw new AggregateError(errors, errors.map(({ message }) => message).join("; "));
  });
  return (undo) => pending.push(undo);
}

export async function scratchDir(defer: Defer): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "nirvana-harness-"));
  defer(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

export function scratchEvidence(defer: Defer): Evidence {
  const evidence = new Evidence(`unit-${Bun.randomUUIDv7()}`);
  defer(() => rm(evidence.dir, { recursive: true, force: true }));
  return evidence;
}

export const newExecutionId = () => executionId(Bun.randomUUIDv7());
export const newLeaseId = () => leaseId(Bun.randomUUIDv7());
export const newWorkerId = () => workerId(Bun.randomUUIDv7());
export const newCommentId = () => commentId(Bun.randomUUIDv7());
export const inSeconds = (seconds: number) => timestamp(new Date(Date.now() + seconds * 1000).toISOString());

export const COMMIT = commitId("a".repeat(40));
export const OTHER_COMMIT = commitId("b".repeat(40));
export const REPO = repositoryUrl("https://forge.test/repo.git");
export const BRANCH = branchName("work/one");
export const TAGS: WorkerTags = { os: "linux", arch: "x64", agents: ["claude"], type: "host" };

export function newGrant(): LeaseGrant {
  return {
    lease_id: newLeaseId(),
    execution_id: newExecutionId(),
    expires_at: inSeconds(30),
    checkpoint_upload: { url: "https://storage.test/upload", expires_at: inSeconds(900) },
    job: {
      id: jobId(Bun.randomUUIDv7()),
      title: "Title",
      prompt: "Prompt",
      repo: REPO,
      base_ref: gitRef("main"),
      target_pr: null,
      target_branch: null,
      required_tags: {},
      model: null,
      thinking_effort: null,
      priority: 50,
      weight: 1,
      idle_timeout: 3600,
      reply_id: null,
      status: "leased",
      created_at: inSeconds(0),
    },
  };
}

/** The error that a promise rejects with. */
export async function rejection<T>(promise: Promise<T>): Promise<Error> {
  try {
    await promise;
  } catch (error) {
    if (error instanceof Error) return error;
    throw error;
  }
  throw new Error("expected a rejection");
}
