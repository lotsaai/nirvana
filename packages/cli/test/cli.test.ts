import { afterAll, beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import { join } from "node:path";
import { ADMIN, startServer } from "@nirvana/nirvanad/test-server";

setDefaultTimeout(60_000);
let url = "";
let stop = async () => {};
beforeAll(async () => {
  ({ url, stop } = await startServer());
});
afterAll(() => stop());

async function nirvana(...args: string[]) {
  const cli = Bun.spawn([process.execPath, join(import.meta.dir, "../src/cli.ts"), ...args], {
    env: { ...process.env, NIRVANA_URL: url, NIRVANA_ADMIN_TOKEN: ADMIN },
    stdout: "pipe",
    stderr: "pipe",
  });
  const [out, err, code] = await Promise.all([new Response(cli.stdout).text(), new Response(cli.stderr).text(), cli.exited]);
  return { out, err, code };
}

test("the CLI creates, lists, cancels and deletes jobs, and reports refusals and bad usage", async () => {
  const create = ["job", "create", "--title", "cli", "--prompt", "p", "--repo", "/r", "--base-ref", "main", "--tag", "os=plan9"];
  const [first, second] = [JSON.parse((await nirvana(...create)).out), JSON.parse((await nirvana(...create)).out)];
  const listed = JSON.parse((await nirvana("job", "list", "--status", "queued")).out);
  expect(listed.jobs.map((j: { id: string }) => j.id)).toEqual(expect.arrayContaining([first.id, second.id]));
  expect(listed.jobs.find((j: { id: string }) => j.id === first.id)).toMatchObject({ priority: 50, required_tags: { os: ["plan9"] } });
  expect(await nirvana("job", "cancel", first.id)).toMatchObject({ code: 0, out: '{"status":"cancelled"}\n' });
  expect((await nirvana("job", "delete", first.id)).code).toBe(1);
  expect((await nirvana("job", "delete", second.id)).code).toBe(0);
  expect(await nirvana("job", "get", second.id)).toMatchObject({ code: 1, out: '{"error":"no such job"}\n' });
  expect((await nirvana(...create, "--priority", "101")).code).toBe(1);
  expect((await nirvana("nothing")).code).toBe(2);
  expect(await nirvana("transcript", first.id)).toMatchObject({ code: 1, out: '{"error":"no such transcript"}\n' });
});
