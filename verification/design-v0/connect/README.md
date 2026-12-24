# Ledger replay in TypeScript

Run from the repository root with the existing Bun dependencies.

- `mise run test:design conformance` runs the lease races, lost finishes, publication, early confirmation and refused-renewal probes against [the application](application.ts). Each mismatch fails the suite.
- `mise run test:design traces` exports the three fixture traces below to ignored `verification/design-v0/connect/traces/` and requires the comparator to detect a simulated second settlement.

| Trace                   | States including reset | Expected behavior                                                                              |
| ----------------------- | ---------------------: | ---------------------------------------------------------------------------------------------- |
| renewFirstTest.itf.json |                      7 | Renewal at expiry restores running. The competing claim returns empty.                         |
| claimFirstTest.itf.json |                      8 | The successor holds a fresh lease. The former holder cannot renew or settle.                   |
| lostFinishTest.itf.json |                      4 | Both finishes succeed on the server. Only the retry response arrives. One settlement persists. |

[Replay.qnt](Replay.qnt) adds an explicit command to each imported Ledger transition because named Quint tests lack the built-in MBT action labels. [check.ts](check.ts) generates the three [original Race scenarios](../model/Race.qnt) in one batch, then calls Connect's named-test API serially. It compares all seven Ledger variables at every step, accounting for the module prefix. The original and wrapped traces must agree, including the request, pre-state and complete job history. The separate target comparison covers the fields of [Observation](ledger.ts).

## Connecting an implementation

`replay` supplies an isolated target with commands, never model answers. The `generated` case uses seeded `quint run --mbt` and the `explore` action. Named cases cover rare orderings and refusals. Each new UUID must be v7 and greater than the preceding issued UUID before it can be mapped to a model symbol.

## Application replay

One local Wrangler runtime uses nirvanad's configuration and migrations. Each trace resets sockets, the clock, SQLite and R2. Each of three seeded generators runs 20 traces of 41 snapshots. A mismatch stops commands for that trace, not the remaining traces; the batch fails. The [test entry point](clock.ts) supplies a fixed clock. The adapter observes SQLite directly after every command. Completed results carry no execution ID: both takeover paths use the same request, and the oracle resolves the checkpoint from the publication handoff. Tick advances time by one second and compares the complete before/after snapshot without an expiry-triggering admin read. A SQLite trigger counts writes to execution results, including overwrites. The replay verifies the stored payload, session, workspace, comment, lease history and publication data separately.

- `renewFirstTest` and `claimFirstTest` run at exact equality with the deadline. Neither sleeps to simulate expiry.
- `lostFinishTest` finishes without starting a session. `startedRetryTest` adds a start and checks five snapshots. Both withhold the first acknowledgement, reopen the SQLite worker record, resend its pending report and check that the original result persists.

The [domain probes](domains.ts) compare dispatch awards to `SmallFleet` ITF traces and exercise worker registration, claim retries, PR conflicts, notifications and question chains. A continuation must retain only the asking harness. During takeover its new holder can read both the question and the publishing execution’s checkpoints; a displaced holder cannot. Changed commits without a recorded push and confirmation must not settle, but an existing PR address alone is not a push.

The [adapter checks](adapters.ts) run both production adapters with offline SDK transports. They check normalized events, JSONL restoration, answer replay, steering and abort. The [daemon driver](daemon.ts) uses real processes, local Wrangler, git, a test harness and a local PR command. It checks weighted concurrency, cross-worker resume, idle versus progressing checkpoint reads, push conflict recovery, draft preservation and target branches. No live model or remote forge is involved.

The fixture passes `requestBodyLimit` to the worker and enforces the same 16 KiB limit on compressed checkpoint uploads. The first upload must fit. Small changes must round-trip binary data, deletions and mode changes. Oversized changes must leave the diff absent while retaining the transcript, base and result. The fixture reads the stored object without modifying it. A mutation counts only after its baseline passes and the expected assertion fails.

## Fixture contracts

These bindings connect the probes to this checkout. They are not additional v0 requirements. Application PRs cannot modify these pinned bindings. A format or integration change requires a separate, independently reviewed verifier change. An adapter mismatch is not by itself evidence of a design violation.

- **HTTP and WebSocket.** `application.ts`, `domains.ts` and `domain-probes.ts` use Eden `treaty<App>` for workers, jobs, comments, questions, leases and execution reports. Binary checkpoint and transcript routes use HTTP directly. Worker calls use bearer credentials and `lease-id`; `/socket` carries version, tags and capacity. The adapter distinguishes malformed requests (400) from conflicts (409). `clock.ts` and `control-mutant.ts` instrument the local `ControlObject` (`leaseAcquire`, `jobFinished`, `transcriptRead`, `reply`, `createJob`). The structural checks recognize the current Elysia, TypeBox and Drizzle declarations in `control-object.ts`, `features/contract/model.ts` and `features/storage/schema.ts`.
- **Files.** §5.2 requires a zstd archive on R2; `checkpoint.ts` binds the fixture to a zstd-compressed tar with `transcript/<path>`, `base`, optional `result.json` and optional `workspace.diff`. An empty diff is present. Transcript reads use the project's zstd-compressed JSONL framing: a `nirvana_file` header precedes each session file. Comparisons use filenames and contents, not archive order or compression bytes.
- **Daemon.** `boot.ts` uses `startDaemon` with `testAgents.job` and `testAgents.publishing`. The fixture uses `WorkspacedConfig`, `requestBodyLimit`, `workerDir`, `executionDir` and `workerDbPath`. Crash replay uses `openWorkerDb`, `insertGrant`, `saveReport`, `pendingReports` and `deleteReport`. Process probes observe `reports(execution_id)` and `runs(execution_id, role, pid, pid_start)`. Faults intercept `updateRun`, `stopProcesses` and `leaderStatus` in the worker subprocess. The daemon preload starts an upload without awaiting its real acknowledgement or discards the workspace diff from a successful download. The proxy keeps real response timestamps and statuses in both runs. The timer peer scales delays uniformly and measures claims, pings, closure and reconnect attempts at the socket.
- **Forge.** The local `gt pr` command stands in for the worker's Gitea client (`list`, `create`, `view`, `edit`, `ready`). This is not a requirement to use that CLI. No GitHub client or hosted forge is exercised. The Git update hook rejects the first push after installing a prior worker’s commit; the publishing fixture merges that exact commit, not a hash guessed from prompt text. Branch names come from git and the forge.
- **Agents.** `adapters.ts` binds `createClaudeAdapter`, `readClaudeTranscript`, `createPiAdapter` and `readPiTranscript` to offline SDK transports and uses Pi's `ask_owner` tool. The daemon's fake Pi writer follows the adapter's default session directory under the isolated home, keyed by workspace basename, and its `_<sessionId>.jsonl` filename convention. The process tag comes from the worker's `EXECUTION_ENV` export.
