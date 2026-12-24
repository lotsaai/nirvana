# @nirvana/agents

The adapters for Claude Code and Pi (`docs/design/v0.md`, section 5.12), behind the interface `AgentAdapter`.

`createAgent(kind)` drives one run of one agent session, and `readTranscript` reads the session's files. No other package
imports an agent's SDK.

## Tests

`bun test packages/agents` is offline and free: recorded runs of Claude, and Pi's faux provider.

`bun run test:integration` uses the real models and costs money. It kills a session during a tool call and continues it, and
answers a question in another workspace. A missing login fails the tests. Claude needs `CLAUDE_CODE_OAUTH_TOKEN` or a login,
Pi needs `~/.pi/agent/auth.json`. `NIRVANA_IT_CLAUDE_MODEL` sets Claude's model (default `claude-haiku-4-5`).
