import { afterEach, expect, test, vi } from "bun:test";
import { mkdtempSync, readdirSync, rmSync, statSync, watch } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { executionId, timestamp } from "@nirvana/wire";
import type { Content } from "@nirvana/worker";
import { executionFolder } from "../src/lib/files.ts";
import { httpTransfer } from "../src/transfer.ts";

const EXECUTION = executionId("01950000-0000-7000-8000-000000000001");
const NEVER = new AbortController().signal;
const PART = 64 * 1024;
const PARTS = 5;
const partAt = (index: number) => new Uint8Array(PART).fill(index + 1);
const WHOLE = Buffer.concat(Array.from({ length: PARTS }, (_, index) => partAt(index)));

const undo: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const action of undo.splice(0).toReversed()) await action();
});
function start(fetch: (request: Request) => Promise<Response> | Response) {
  const dataDir = mkdtempSync(join(tmpdir(), "nirvana-transfer-"));
  undo.push(() => rmSync(dataDir, { recursive: true, force: true }));
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch });
  undo.push(() => server.stop(true));
  const signed = { url: server.url.href, expires_at: timestamp("2999-01-01T00:00:00.000Z") };
  return { dataDir, signed, transfer: httpTransfer({ dataDir, timeout: 5000 }) };
}

test("an upload writes each part to disk before it asks for the next one, and states its length", async () => {
  const received = Promise.withResolvers<readonly [string | null, string | null, Buffer]>();
  const { dataDir, signed, transfer } = start(async (request) => {
    received.resolve([request.headers.get("content-length"), request.headers.get("content-type"), Buffer.from(await request.bytes())]);
    return new Response();
  });
  const folder = join(dataDir, "uploads");
  const onDisk: number[] = [];
  const archive: Content = {
    async *open() {
      for (let index = 0; index < PARTS; index += 1) {
        onDisk.push(...readdirSync(folder).map((name) => statSync(join(folder, name)).size));
        yield partAt(index);
      }
    },
  };
  expect(await transfer.upload(signed, archive, NEVER)).toBe(200);
  expect(onDisk).toEqual(Array.from({ length: PARTS }, (_, index) => index * PART));
  const [length, type, bytes] = await received.promise;
  expect(type).toBe("application/zstd");
  expect([length, bytes.equals(WHOLE)]).toEqual([String(WHOLE.length), true]);
  expect(readdirSync(folder)).toEqual([]);
});

test("each chunk on disk resets the idle deadline before the next one is sent", async () => {
  vi.useFakeTimers();
  try {
    const folder = { path: "" };
    /** Until the file has this size, which only the download can bring about. */
    const written = async (size: number): Promise<void> => {
      const { promise, resolve } = Promise.withResolvers<null>();
      const file = join(folder.path, "checkpoint.tar.zst");
      const look = () => {
        if (statSync(file, { throwIfNoEntry: false })?.size === size) resolve(null);
      };
      const watcher = watch(folder.path, look);
      look();
      await promise;
      watcher.close();
    };
    const { dataDir, signed, transfer } = start(
      () =>
        new Response(
          (async function* () {
            for (let index = 0; index < PARTS; index += 1) {
              if (index > 0) {
                await written(index * PART);
                vi.advanceTimersByTime(4999);
              }
              yield partAt(index);
            }
          })(),
        ),
    );
    folder.path = executionFolder(dataDir, EXECUTION);
    const content = await transfer.download(signed, EXECUTION, NEVER);
    if (typeof content === "number") throw new Error(`refused with ${content}`);
    expect(Buffer.concat(await Array.fromAsync(content.open())).equals(WHOLE)).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  } finally {
    vi.useRealTimers();
  }
});

test("a refusal is a status, and a transfer that is stopped fails with the reason", async () => {
  const lost = new AbortController();
  const { signed, transfer } = start(({ method }) => {
    if (method === "PUT") return new Response("expired", { status: 403 });
    lost.abort(new Error("the lease ran out"));
    return new Response(new ReadableStream({ pull: () => new Promise(() => {}) }));
  });
  const empty: Content = { async *open() {} };
  expect(await transfer.upload(signed, empty, NEVER)).toBe(403);
  await expect(transfer.download(signed, EXECUTION, lost.signal)).rejects.toThrow("the lease ran out");
});

test.each([403, 404])("a refused download returns HTTP %d, not an archive", async (status) => {
  const { transfer, signed } = start(() => new Response("no", { status }));
  expect(await transfer.download(signed, EXECUTION, NEVER)).toBe(status);
});

test("no progress for one idle interval ends the download", async () => {
  const started = Promise.withResolvers<null>();
  const release = Promise.withResolvers<null>();
  const { transfer, signed } = start(async () => {
    started.resolve(null);
    await release.promise;
    return new Response();
  });
  vi.useFakeTimers();
  try {
    const download = transfer.download(signed, EXECUTION, NEVER);
    await started.promise;
    vi.advanceTimersByTime(5000);
    await expect(download).rejects.toThrow("no data for 5000 ms");
    expect(vi.getTimerCount()).toBe(0);
  } finally {
    release.resolve(null);
    vi.useRealTimers();
  }
});

test("cancelling an in-flight upload removes its spool file", async () => {
  const started = Promise.withResolvers<null>();
  const release = Promise.withResolvers<null>();
  const { transfer, signed, dataDir } = start(async (request) => {
    await request.bytes();
    started.resolve(null);
    await release.promise;
    return new Response();
  });
  const abort = new AbortController();
  const folder = join(dataDir, "uploads");
  const upload = transfer.upload(
    signed,
    {
      async *open() {
        yield partAt(0);
      },
    },
    abort.signal,
  );
  try {
    await started.promise;
    expect(readdirSync(folder)).toHaveLength(1);
    abort.abort(new Error("cancelled"));
    await expect(upload).rejects.toThrow("cancelled");
    expect(readdirSync(folder)).toEqual([]);
  } finally {
    release.resolve(null);
  }
});
