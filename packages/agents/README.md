# @nirvana/agents

The adapters for Claude Code and Pi (`docs/design/v0.md`, section 5.12), behind the interface `AgentAdapter`.

`createAgent(kind)` drives one run of one agent session, and `readTranscript` reads the session's files. With `publishing`
the agent has only the harness's read-only tools and `version_control`. No other package imports an agent's SDK.
Claude Code's sandbox is disabled on start and resume. Job commands run with the worker's OS permissions.

## Tests

`bun test packages/agents` is offline and free: recorded runs of Claude, and Pi's faux provider.

`mise run test:integration` defaults both harnesses to [DeepSeek Flash Latest](https://openrouter.ai/~deepseek/deepseek-flash-latest) on OpenRouter.
OpenRouter bills these requests. Set `NIRVANA_IT_MODEL` to override the model with another OpenRouter ID.
Define `OPENROUTER_API_KEY` in fnox. Mise grants it only to this task. Run one harness with
`mise run test:integration -t claude` or `mise run test:integration -t pi`.
Both exercise unattended and concurrent tools, errors, steering, abort, crash recovery, whole and partial forks,
and single, grouped and successive questions across workspaces. Publishers handle existing deletions, interrupted
merges, unchanged work and already-pushed changes on Git and jj. Tests inspect events, transcripts, files and
local Git history.
Each case uses a temporary home, including Git and jj identity, SDK state and transcripts.

To accept another runtime, pass its module to `acceptAgent` in `test/integration/agents.integration.test.ts`.
The module implements `AcceptanceAdapter` in `test/integration/adapter.ts`. Its default export creates a fresh
adapter per process. Supply session readers, independent transcript turn counts and provider configuration
for both live requests and injected faults. The same cases and assertions apply to every candidate.

Fault tests point the real SDKs at a loopback endpoint with a local-only key. It rejects requests, overloads,
returns malformed data or interrupts an in-flight request. It never supplies a successful model answer.
Publisher checks inspect tools advertised on start and resume as well as actual tool use and effects.

[Claude Code uses OpenRouter's Anthropic endpoint](https://openrouter.ai/docs/cookbook/coding-agents/claude-code-integration);
compatibility with non-Anthropic models is not guaranteed. The suite stops at the first failure.
Claude Code can report an [unrecognized model ID](https://code.claude.com/docs/en/errors#unrecognized-model-id-on-a-request)
and still send the request. The suite prints this notice for the configured OpenRouter ID.
Other diagnostics, unexpected provider retries and 60 seconds without progress fail the check.
Normal worker model selection and retry policy are unchanged.
