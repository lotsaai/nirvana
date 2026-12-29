import { expect, test } from "bun:test";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { checkProcesses, readStack, type Stack, writeStack } from "../src/live-client.ts";
import { identifyProcesses } from "../src/process-identity.ts";
import { rejection, scratchDir, useCleanup } from "./helpers.ts";
import { only } from "./layer1-helpers.ts";

const defer = useCleanup();
const PROGRAM = "process.stdout.write('up'); setInterval(() => {}, 1000)";

async function startProcess(code = PROGRAM) {
  const child = Bun.spawn([process.execPath, "-e", code], { stdout: "pipe" });
  defer(() => child.kill("SIGKILL"));
  const { value } = await child.stdout.getReader().read();
  return { child, said: new TextDecoder().decode(value), identity: only(identifyProcesses([{ pid: child.pid }])) };
}

/** A process that listens, with one that does not in the place of a worker. */
async function startParts() {
  const server = await startProcess(
    "const { port } = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: () => new Response() }); process.stdout.write(String(port))",
  );
  const { child, identity } = await startProcess();
  const worker = { ...identity, worker_id: "w", driver: "jj" };
  return { url: `http://127.0.0.1:${server.said}`, nirvanad: server.identity, worker, workerProcess: child };
}

test("a stack whose processes live, and whose nirvanad listens, is in order", async () => {
  const { url, nirvanad, worker } = await startParts();
  await checkProcesses({ url, nirvanad, workers: [worker] });
});

test("a process that has ended is found, and so is another one that has its id", async () => {
  const { url, nirvanad, worker, workerProcess } = await startParts();
  const earlier = new Date(Date.parse(worker.started_at) - 60_000).toISOString();
  const recycled = { url, nirvanad, workers: [{ ...worker, started_at: earlier }] };
  expect((await rejection(checkProcesses(recycled))).message).toBe(`these processes of the stack have ended: pid ${worker.pid}`);
  const damaged = { url, nirvanad, workers: [{ ...worker, started_at: "" }] };
  expect((await rejection(checkProcesses(damaged))).message).toContain("have ended");
  workerProcess.kill("SIGKILL");
  await workerProcess.exited;
  expect((await rejection(checkProcesses({ url, nirvanad, workers: [worker] }))).message).toContain(`pid ${worker.pid}`);
});

// There are no zombies on Windows.
test.skipIf(process.platform === "win32")("a zombie does not count as a living process", async () => {
  const { url, nirvanad } = await startParts();
  // The parent becomes a program that never asks for its child.
  const parent = Bun.spawn(["sh", "-c", "sleep 60 & echo $!; exec sleep 60"], { stdout: "pipe" });
  defer(() => parent.kill("SIGKILL"));
  const { value } = await parent.stdout.getReader().read();
  const child = only(identifyProcesses([{ pid: Number(new TextDecoder().decode(value)) }]));
  const stack = { url, nirvanad, workers: [{ ...child, worker_id: "w", driver: "jj" }] };
  await checkProcesses(stack);
  process.kill(child.pid, "SIGKILL");
  expect(process.kill(child.pid, 0)).toBe(true);
  expect((await rejection(checkProcesses(stack))).message).toContain(`pid ${child.pid}`);
});

test("a port of another process, or of none, is found", async () => {
  const { url, nirvanad, worker } = await startParts();
  const { port } = new URL(url);
  const swapped = checkProcesses({ url, nirvanad: worker, workers: [{ ...worker, ...nirvanad }] });
  expect((await rejection(swapped)).message).toBe(
    `port ${port} belongs to pid ${nirvanad.pid}, and not to nirvanad with pid ${worker.pid}`,
  );
  // No process of a user gets port 1.
  const unused = checkProcesses({ url: "http://127.0.0.1:1", nirvanad, workers: [] });
  expect((await rejection(unused)).message).toContain("port 1 belongs to no process");
});

test("a stack is written whole, for its user only, and one that is not there names the command that starts it", async () => {
  const dir = await scratchDir(defer);
  const file = join(dir, "new/stack.json");
  expect(() => readStack(file)).toThrow("mise daemons start verify-stack");
  const identity = { pid: 1, started_at: "2026-12-29T00:00:00.000Z" };
  const stack: Stack = {
    run_id: "r",
    evidence_dir: "/e",
    url: "http://127.0.0.1:1",
    admin_token: "t",
    repo: "file:///r",
    forge_url: "http://127.0.0.1:2",
    nirvanad: identity,
    workers: [],
  };
  writeStack(stack, file);
  const { ino } = statSync(file);
  writeStack({ ...stack, run_id: "s" }, file);
  expect(readStack(file)).toEqual({ ...stack, run_id: "s" });
  // Another file has taken its place: it was not written over, which a reader could have seen half done.
  expect(statSync(file).ino).not.toBe(ino);
  expect(readdirSync(join(dir, "new"))).toEqual(["stack.json"]);
  if (process.platform !== "win32") expect(statSync(file).mode & 0o777).toBe(0o600);
  expect(readFileSync(file, "utf8")).toEndWith("}");
});
