#!/usr/bin/env bun
//MISE description="Check that the running verify-stack is healthy"
//MISE dir="{{config_root}}"
import { Evidence, HttpClient } from "../../../verification/src/index.ts";
import { checkProcesses, readStack } from "../../../verification/src/live-client.ts";

function check(what: string, isTrue: boolean): void {
  if (!isTrue) throw new Error(`FAILED: ${what}`);
  console.log(`ok: ${what}`);
}

try {
  const stack = readStack();
  const { run_id, url, admin_token: token, nirvanad, workers } = stack;
  const evidence = new Evidence(run_id);
  evidence.addSecret(token);
  const clientOf = (bearer: string) => new HttpClient({ url, token: bearer, evidence, label: "doctor" });
  const admin = clientOf(token);

  await checkProcesses(stack);
  console.log(`ok: nirvanad runs as pid ${nirvanad.pid} since ${nirvanad.started_at}, and listens at ${url}`);
  for (const { driver, pid, started_at } of workers) console.log(`ok: workspaced (${driver}) runs as pid ${pid} since ${started_at}`);
  await admin.healthz();
  console.log(`ok: ${url}/healthz answers 200 {"status":"ok"}`);
  const refused = await clientOf("wrong").raw("worker_list", '{"jsonrpc":"2.0","id":1,"method":"worker_list","params":{}}');
  check("a wrong token is unauthorized", refused.kind === "refusal" && refused.refusal.code === -32000);
  const { items } = await admin.call("worker_list", {});
  for (const { worker_id, driver } of workers) {
    check(`worker_list shows ${driver} as active`, items.find(({ id }) => id === worker_id)?.active === true);
  }
} catch (error) {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
}
