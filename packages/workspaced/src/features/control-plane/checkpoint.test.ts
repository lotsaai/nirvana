import { afterEach, expect, setDefaultTimeout, test } from "bun:test";
import { brand } from "../../../test/helpers.ts";
import { downloadCheckpoint, uploadCheckpoint, type Holder } from "./checkpoint.ts";

setDefaultTimeout(30_000);
const cleanup: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const f of cleanup.splice(0)) await f();
});

const archive = crypto.getRandomValues(new Uint8Array(300_000));
/** A control plane that answers the nth request with `answers[n]`. */
function serve(...answers: ((request: Request) => Response | Promise<Response>)[]) {
  let requests = 0;
  const server = Bun.serve({ port: 0, fetch: (r) => answers[Math.min(requests++, answers.length - 1)]?.(r) ?? new Response(null) });
  cleanup.push(() => server.stop(true));
  const holder: Holder = { url: server.url.origin, token: "t", retry: { retries: 2, retryDelay: 0.01 }, leaseId: brand("lease") };
  return { holder, requests: () => requests };
}
/** The archive in four parts. */
const parts = (delayMs: number) => () => {
  let n = 0;
  const body = new ReadableStream<Uint8Array>({
    async pull(stream) {
      if (n > 0) await Bun.sleep(delayMs);
      stream.enqueue(archive.subarray(n * 75_000, ++n * 75_000));
      if (n === 4) stream.close();
    },
  });
  return new Response(body);
};

test("a download may take longer than 2 seconds, and one that stalls is repeated", async () => {
  const s = serve(parts(2500), parts(900));
  const r = await downloadCheckpoint(s.holder, brand("execution"));
  expect(s.requests()).toBe(2);
  expect(r.kind === "ok" && r.data instanceof Uint8Array && Buffer.from(archive).equals(r.data)).toBe(true);
});

test("an upload states its length and arrives whole, and a missing checkpoint is an answer", async () => {
  let received = new ArrayBuffer(0);
  let length: string | null = null;
  const s = serve(
    () => new Response(null, { status: 503 }),
    async (r) => {
      length = r.headers.get("content-length");
      received = await r.arrayBuffer();
      return Response.json({ cancelling: false });
    },
    () => Response.json({ error: "no such checkpoint" }, { status: 404 }),
  );
  expect(await uploadCheckpoint(s.holder, brand("execution"), archive)).toEqual({ kind: "ok", data: { cancelling: false } });
  expect<string | null>(length).toBe("300000");
  expect(Buffer.from(archive).equals(new Uint8Array(received))).toBe(true);
  expect(await downloadCheckpoint(s.holder, brand("execution"))).toEqual({ kind: "ok", data: "missing" });
});
