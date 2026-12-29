#!/usr/bin/env bun
// Starts like nirvanad: it answers before it is ready, and reports its environment on /env.
import { appendFileSync, readFileSync } from "node:fs";
import { join } from "node:path";

const { NIRVANA_LISTEN_ADDR = "", NIRVANA_DATA_DIR = "", NIRVANA_ADMIN_TOKEN = "" } = process.env;
const [hostname = "", port = ""] = NIRVANA_LISTEN_ADDR.split(":");
const starts = join(NIRVANA_DATA_DIR, "starts");
appendFileSync(starts, "x");
console.log(`admin token ${NIRVANA_ADMIN_TOKEN}`);
// Not where it listens.
console.log("see http://127.0.0.1:1/docs");
console.error("starting");
let answers = 0;
const server = Bun.serve({
  hostname,
  port: Number(port),
  fetch(request) {
    const { pathname } = new URL(request.url);
    if (pathname === "/env") return Response.json(process.env);
    if (pathname === "/starts") return new Response(readFileSync(starts));
    answers += 1;
    if (answers === 1) return new Response('{"status":"ok"}', { status: 503 });
    return new Response(answers === 2 ? '{"status":"starting"}' : '{"status":"ok"}');
  },
});
console.log(`nirvanad listens on ${server.url.origin}`);
