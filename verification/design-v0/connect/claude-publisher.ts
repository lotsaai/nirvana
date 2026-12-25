import { equal, ok } from "node:assert/strict";
import { join } from "node:path";
import { createClaudeAdapter, type ClaudeAdapterOptions } from "../../../packages/agents/src/claude.ts";
import { VERSION_CONTROL } from "../../../packages/agents/src/version-control.ts";
import type { AgentSessionId } from "../../../packages/agents/src/index.ts";
import * as claude from "../../../packages/agents/test/integration/claude.ts";
import { makeSandbox } from "../../../packages/agents/test/integration/helpers.ts";
import { runChecked } from "../../../packages/workspace/src/index.ts";

// Resolve the adapter's own SDK for the negative control; the verifier has no SDK dependency.
const sdk = Bun.resolveSync("@anthropic-ai/claude-agent-sdk", join(import.meta.dir, "../../../packages/agents/src"));
const { query }: { query: NonNullable<ClaudeAdapterOptions["queryFn"]> } = await import(sdk);
const sandbox = await makeSandbox(claude);
try {
  const ws = await sandbox.mk();
  let session: AgentSessionId | undefined;
  for (const phase of ["missing-grant", "start", "resume"] as const) {
    const path = `${phase}.txt`;
    const marker = crypto.randomUUID();
    await Bun.write(join(ws.path, path), marker);
    const commit = { name: `mcp__nirvana__${VERSION_CONTROL.name}`, input: { operation: "commit", message: phase } };
    const denied = phase === "missing-grant";
    const calls = denied
      ? [commit]
      : [
          { name: "Read", input: { file_path: join(ws.path, path) } },
          { name: "Glob", input: { pattern: path } },
          { name: "Grep", input: { pattern: marker, path: join(ws.path, path) } },
          commit,
        ];
    let turn = 0;
    using server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(request) {
        if (request.method !== "POST" || !new URL(request.url).pathname.endsWith("/messages")) return new Response(null, { status: 404 });
        const { model, stream, tools }: { model: string; stream: boolean; tools?: { name: string }[] } = await request.json();
        if (!stream) return new Response(null, { status: 400 });
        // Auxiliary requests (such as a session title) must not consume the tool turn.
        const first = tools?.some((tool) => tool.name === commit.name) && turn++ === 0;
        const usage = { input_tokens: 10, output_tokens: 1 };
        const message = { id: `msg_${phase}_${turn}`, type: "message", role: "assistant", content: [], model, stop_reason: null, usage };
        const event = (type: string, data: object) => `event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`;
        let body = event("message_start", { message });
        if (first) {
          for (const [index, { name, input }] of calls.entries()) {
            const block = { type: "tool_use", id: `toolu_${phase}_${index}`, name, input: {} };
            body += event("content_block_start", { index, content_block: block });
            body += event("content_block_delta", { index, delta: { type: "input_json_delta", partial_json: JSON.stringify(input) } });
            body += event("content_block_stop", { index });
          }
        } else {
          body += event("content_block_start", { index: 0, content_block: { type: "text", text: "" } });
          body += event("content_block_delta", { index: 0, delta: { type: "text_delta", text: "done" } });
          body += event("content_block_stop", { index: 0 });
        }
        body += event("message_delta", { delta: { stop_reason: first ? "tool_use" : "end_turn" }, usage });
        return new Response(body + event("message_stop", {}), { headers: { "Content-Type": "text/event-stream" } });
      },
    });
    const agent = createClaudeAdapter({
      publishing: true,
      oauthToken: "",
      env: { ...(await claude.credentials(sandbox.root, server.url.origin)), ANTHROPIC_API_KEY: "" },
      ...(denied && { queryFn: ({ prompt, options }) => query({ prompt, options: { ...options, allowedTools: [] } }) }),
    });
    const events = await Array.fromAsync(session ? agent.resume(session, ws) : agent.start({ prompt: "Publish the changes." }, ws));
    const last = events.at(-1);
    ok(last?.type === "result" && last.outcome === "completed", JSON.stringify(last));
    const results = events.filter((event) => event.type === "tool_result");
    for (const [index, call] of calls.entries()) {
      const result = results.find((event) => event.callId === `toolu_${phase}_${index}`);
      ok(result, `${phase} ${call.name}: missing tool result in ${JSON.stringify(events)}`);
      equal(result.isError, denied, `${phase} ${call.name}: ${result.output}`);
    }
    if (denied) {
      equal((await runChecked(["git", "rev-parse", "HEAD"], ws.path)).trim(), ws.baseSha);
      await Bun.file(join(ws.path, path)).delete();
    } else {
      const start = events.find((event) => event.type === "status" && event.status === "session_started");
      ok(start?.type === "status" && start.status === "session_started" && start.sessionId);
      if (session) equal(start.sessionId, session);
      session = start.sessionId;
      equal(await runChecked(["git", "show", `HEAD:${path}`], ws.path), marker);
    }
    console.log(`PASS Claude publisher ${phase} permissions`);
  }
} finally {
  await sandbox.cleanup();
}
