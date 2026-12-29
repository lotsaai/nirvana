#!/usr/bin/env bun
// Answers /healthz, but is never ready. It ignores SIGTERM.
const [hostname = "", port = ""] = (process.env.NIRVANA_LISTEN_ADDR ?? "").split(":");
process.on("SIGTERM", () => {});
const server = Bun.serve({ hostname, port: Number(port), fetch: () => new Response('{"status":"starting"}') });
console.log(`nirvanad listens on ${server.url.origin}`);
