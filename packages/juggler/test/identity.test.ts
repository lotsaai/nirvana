import { afterEach, expect, test } from "bun:test";
import { identifyLeader, LAUNCH_OPTIONS, launch, release, stopIdentified, stopMarked } from "../src/index.ts";

const { PATH } = process.env;
const NAME = "NIRVANA_EXECUTION_ID";
const STAY = "console.log('ready'); process.stdin.resume()";
const started: Bun.Subprocess[] = [];

afterEach(async () => {
  for (const child of started.splice(0)) {
    child.kill("SIGKILL");
    await child.exited;
  }
});

async function stay(env: Readonly<Record<string, string>> = {}, code = STAY, ...args: readonly string[]) {
  const child = Bun.spawn([process.execPath, "-e", code, ...args], { env: { PATH, ...env }, stdin: "pipe", stdout: "pipe" });
  started.push(child);
  await child.stdout.getReader().read();
  return child;
}

const isRunning = ({ exitCode, signalCode }: Bun.Subprocess): boolean => exitCode === null && signalCode === null;

test("a recorded launch is stopped, and one that has its id now is not", async () => {
  const command = launch({ command: [process.execPath, "-e", STAY], cwd: process.cwd(), path: PATH });
  const child = Bun.spawn(command, { ...LAUNCH_OPTIONS, env: { PATH }, stdin: "pipe", stdout: "pipe", stderr: "inherit" });
  started.push(child);
  release(child);
  expect(new TextDecoder().decode((await child.stdout.getReader().read()).value)).toBe("ready\n");
  const identity = identifyLeader(child.pid);
  if (!identity) throw new Error("the process was not identified");
  const { start, startSinceBoot } = identity;

  // Another start in the same boot, and the same one in another boot.
  await stopIdentified({ ...identity, start: start - 10_000, startSinceBoot: startSinceBoot === null ? null : startSinceBoot - 10_000 });
  await stopIdentified({ ...identity, start: start - 3_600_000_000 });
  expect(isRunning(child)).toBe(true);

  await stopIdentified(JSON.parse(JSON.stringify(identity)));
  await child.exited;
  expect(isRunning(child)).toBe(false);
  expect(identifyLeader(child.pid)).toBeNull();
  // It is gone, so there is nothing to wait for.
  await stopIdentified(identity);
});

test("a program does not run before it is released, and never when its daemon lets go of it", async () => {
  const launched = launch({ command: [process.execPath, "-e", "console.log('ran')"], cwd: process.cwd(), path: PATH });
  const spawn = () => Bun.spawn(launched, { ...LAUNCH_OPTIONS, env: { PATH }, stdin: "ignore", stdout: "pipe", stderr: "inherit" });
  const abandoned = spawn();
  expect(identifyLeader(abandoned.pid)).not.toBeNull();
  abandoned.disconnect();
  expect(await new Response(abandoned.stdout).text()).toBe("");

  const recorded = spawn();
  const identity = identifyLeader(recorded.pid);
  if (!identity) throw new Error("the process was not identified");
  await stopIdentified(identity);
  expect(await new Response(recorded.stdout).text()).toBe("");

  const released = spawn();
  release(released);
  expect(await new Response(released.stdout).text()).toBe("ran\n");
});

test.skipIf(process.platform === "win32")("what names the execution in its environment is stopped, and nothing else", async () => {
  const id = crypto.randomUUID();
  const marked = await stay({ [NAME]: id });
  const deaf = await stay({ [NAME]: id }, `process.on("SIGTERM", () => {}); ${STAY}`);
  const inArguments = await stay({}, STAY, `${NAME}=${id}`);
  const other = await stay({ [NAME]: `${id}0` });
  await stopMarked(NAME, id);
  await Promise.all([marked.exited, deaf.exited]);
  expect([marked.signalCode, deaf.signalCode]).toEqual(["SIGTERM", "SIGKILL"]);
  expect([inArguments, other].map(isRunning)).toEqual([true, true]);
});
