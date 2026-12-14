# @nirvana/agents

Claude (Agent SDK) and Pi (Pi SDK) adapters behind one `AgentAdapter` interface.

## Tests

**Unit tests** (default, offline, free, fast): `bun test` (or `bun run test`) from the repo root. They use fake
SDK queries and Pi's faux provider.

**Integration tests** (opt-in, real models, cost money): `bun run test:integration`, or
`NIRVANA_INTEGRATION=1 bun test packages/agents/test/integration/<file>`. Without `NIRVANA_INTEGRATION=1` they
show as skipped. With it set, a missing credential makes the tests **fail** (never skip).

| File                         | Covers                                                                                                                  | Credentials                                                           | Cost                 |
| ---------------------------- | ----------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------- | -------------------- |
| `pi.integration.test.ts`     | provider "pong", small task, session env scrub, SIGKILL + orphan reap + resume, `ask_owner` round trip across processes | `~/.pi/agent/auth.json` (Pi login)                                    | ChatGPT-plan usage   |
| `claude.integration.test.ts` | small task, SIGKILL + orphan reap + resume with usage/cost, `AskUserQuestion` round trip                                | `CLAUDE_CODE_OAUTH_TOKEN`, or a login (`~/.claude/.credentials.json`) | a few cents on haiku |

Knobs: `NIRVANA_IT_CLAUDE_MODEL` (default `claude-haiku-4-5`), `NIRVANA_IT_PI_MODEL` (default `gpt-6.2-sol`, provider
`openai-codex`), `NIRVANA_IT_STDERR=1` (forward the claude CLI's stderr). Each test takes up to a few minutes
(timeout 6 min). Temp repos, worktrees and any leftover processes are cleaned up even when a test fails.
Linux only (orphan detection reads `/proc`). `child-*.ts` and `helpers.ts` are helpers the tests spawn or import,
not tests.
