# Brief 4: Layer 3 multi-worker end-to-end suite and `.agents/skills/verify/` skill

## Goal

Prove real `nirvanad` and multiple real `workspaced` daemons working together strictly as opaque binaries across multi-worker failover, takeover, cross-worker continuation, and cancellation scenarios (reusing `verification/src/` with zero duplicated proxy or client code), then author and live-prove the project verification skill at `.agents/skills/verify/` strictly from verified commands, outputs, and preserved evidence artifacts (zero speculative claims).

## Read first (authoritative inputs)

- `docs/design/v0.md`, `docs/design/wire-v0.md` (especially sections 1, 7, 8, 9), and `docs/design/wire-v0.schema.json`
- **Read every mentioned skill in full before writing any code** (read every file completely from line 1 to EOF, never just the first 200 characters or a partial preview), including every reference file:
  - `.agents/skills/typescript-vertical-monolith/SKILL.md`
  - `.agents/skills/typescript-vertical-monolith/references/architecture-doctrine.md`
  - `.agents/skills/typescript-vertical-monolith/references/feature-shape.md`
  - `.agents/skills/typescript-vertical-monolith/references/review-checklist.md`
  - `.agents/skills/typescript-vertical-monolith/references/examples.md`
- `.oxlintrc.json` and `hk.pkl`
- `packages/wire/src/index.ts`
- `verification/src/` (`index.ts`, `launch.ts`, `fault-proxy.ts`, `evidence.ts`, `http-client.ts`, `socket-client.ts`, `git-remote.ts`, `fake-forge.ts`, `scripted-agent.ts`, `checkpoint.ts`)
- `verification/tests/layer2-helpers.ts` (for established black-box patterns, `DEFECTS` checks, and `onGrant` -> `run.expectExecution` wiring)

## Strict constraints

- Frozen files (read-only): `docs/design/**`, `.quint/**`, `packages/agents/**`, `packages/workspace/**`.
- **Technology-agnostic:** Do not couple `nirvanad`, `workspaced`, `verification/`, or `.agents/skills/verify/` to any cloud vendor, database engine, or unbuilt external provider. Document only what the real binaries and verification harness actually run and prove today.
- **Zero duplicated harness or wire code:** Reuse `@nirvana/wire` and `verification/src/` (`VerificationRun`, `startNirvanad`, `startWorkspaced`, `FaultProxy`, `HttpClient`, `GitRemote`, `FakeForge`, `SCRIPTED_AGENT`, `unpackCheckpoint`, `Evidence`). Do not hand-roll JSON-RPC framing or create a second proxy or fake control plane.
- **Strict black-box boundary:** Launch `NIRVANAD_BIN` and `WORKSPACED_BIN` strictly as opaque executables in every Layer 3 test (respect explicit `NIRVANAD_BIN` and `WORKSPACED_BIN` env vars everywhere, falling back to `packages/nirvanad/bin/nirvanad` and `packages/workspaced/bin/workspaced` only when unset). Drive them exclusively through admin `POST /rpc`, local bare Git remote (`GitRemote`), `FakeForge`, `FaultProxy`, isolated `HOME`, and OS signals (`SIGKILL`/`SIGTERM`). Zero imports from `packages/nirvanad` or `packages/workspaced`, zero `record.json` or internal state inspection, zero test-only endpoints, and zero fake clocks.
- **Bug fixes only when proven real:** Only touch `packages/nirvanad` or `packages/workspaced` if Layer 3 exposes a genuine protocol or integration defect, preserving strict vertical-monolith discipline (flat `features/`, pure `types.ts`, no repository/port interfaces, no DI bags, domain-agnostic `lib/`). Never weaken assertions to hide a bug.
- **Orphan & defect discipline:** Every Layer 3 test must register every execution ID with `run.expectExecution(id)` (both proxied workers via `FaultProxy.onGrant` and direct workers via `job_get` executions) so `run.cleanup()` catches any surviving `NIRVANA_EXECUTION_ID` process (even with stripped env), and must assert zero unexpected control-plane defect refusals (`-32700`, `-32600`, `-32601`, `-32602`, `-32004`, `-32005`) on proxied workers.
- **Typing discipline:** Obey `.oxlintrc.json` strictly; zero `JsonValue`/`JsonArray`/`JsonObject`, zero `as never`/`as any`/`as unknown`, zero `Reflect.get`, zero unannotated evolving-`any` `let` variables.
- Use `mise run format`, `mise run check`, `mise run test`, and `mise exec -- jj ...`. Do not commit.

## Deliverables

1. **`verification/tests/layer3-*.test.ts`**
   - Exercise real `NIRVANAD_BIN` and **at least two real `WORKSPACED_BIN` daemons** working concurrently across all end-to-end multi-worker scenarios (covering both `jj` and `worktree` drivers across workers):
     - **Happy path:** Admin `job_create` -> `job_available` -> worker claim -> execution -> publication -> verified `FakeForge` PR (`open: true`, `draft: false`, matching `branch`, `base`, `body`, `commit`) -> `job_get` `completed` + bare remote commit with `Nirvana-Execution: <execution_id>` trailer and isolated `HOME` author identity -> clean workspace and zero surviving processes.
     - **Pre-publication multi-worker failover (`running` partition and kill):** `Worker A` behind `FaultProxy`, `Worker B` connected directly to `nirvanad`. Partition (`goOffline()`) or `SIGKILL` `Worker A` while executing; verify `Worker B` claims the requeued job after lease expiry and completes it cleanly; reconnect `Worker A` and verify it receives `stale`, terminates its agent process group (including detached/unmarked descendants), destroys its workspace, sends zero `job_*` reports for the lost execution, and successfully claims and completes a fresh job.
     - **Mid-publication multi-worker failover (`publishing` takeover):** `Worker A` (behind `FaultProxy`) uploads checkpoint and lands `job_publishing`, then is partitioned (`goOffline()`) or `SIGKILL`ed before pushing (and a second variant after pushing, before PR creation). Verify `Worker B` (using the other workspace driver: `jj` <-> `worktree`) claims the `publishing` takeover, preserves original commit hashes/messages/trailers (or skips push when already pushed), opens/updates and validates the PR, and settles `job_finished` with provenance (`agent`, `agent_session_id`, `workspace.branch`) attributed to `Worker A`'s execution. Also verify displaced `Worker A` reconnecting receives `stale`, cleans up, pushes nothing, and takes fresh work.
     - **Cross-worker question and reply continuation:** `Worker A` (driver 1) edits `draft.txt` and emits a multi-question `AgentEvent.question` with options and multiline text -> publishes draft PR and settles `input_required` -> admin reads `question_list` and `comment_list` (verifying rendered formatting) -> admin calls `question_reply` -> `Worker B` (driver 2, matching agent tag) claims the continuation job, downloads `Worker A`'s checkpoint, restores full session history, receives `AgentReply` with exact `question_id`, `reply_id`, and `text`, adds follow-up changes, updates the same PR via `forge_update_pr` (marking ready for review and updating body), and settles `completed`. Also test a continuation failure (`failed`) followed by `reply_resume` succeeding on another worker.
     - **Multi-worker cancellation & tag routing:** Active `running` job cancelled via `job_cancel` stops the worker cleanly, uploads best-effort transcript-only checkpoint (no `result.json`, no `workspace.bundle`), frees the slot, and never runs on `Worker B`; a job cancelled after `job_publishing` completes publication uninterrupted; jobs with `required_tags` (e.g. `agents: ["pi"]` vs `["claude"]`) route strictly to the matching worker daemon.
2. **Project verification skill at `.agents/skills/verify/`**
   - Author `.agents/skills/verify/SKILL.md` with YAML frontmatter (`name: verify`, elevator-pitch `description` naming Nirvana, its daemon/RPC surface, and when to reach for it — no `disable-model-invocation`) and grounded, zero-placeholder sections:
     - **Launch:** exact commands and env vars to start real `nirvanad` and `workspaced` from empty data dirs, how to verify real readiness (`GET /healthz` returning `{"status":"ok"}` for `nirvanad`; `worker_list` showing `active: true` for `workspaced`), and isolated multi-instance port/data-dir setup.
     - **Doctor:** read-only checks confirming live processes, bound ports, auth validity, `GET /healthz`, and `worker_list`.
     - **Drive:** exact commands to run the verification layers (`mise run test` targets for Layer 1, Layer 2, Layer 3, plus driving live daemons with `NIRVANAD_BIN` / `WORKSPACED_BIN`, `HttpClient` / `curl` JSON-RPC, `FaultProxy`, `GitRemote`, `FakeForge`, `SCRIPTED_AGENT`).
     - **Evidence:** `.tmp/verify-evidence/$RUN_ID/` layout (`rpc-trace.jsonl`, daemon stdout/stderr logs, `checkpoint-transfers.log`), redaction guarantees (no plaintext tokens or presigned signatures), and proof standards (action + resulting state + side effects on Git remote, Forge, and process table).
     - **Cleanup:** stop only processes started by the run, verify zero surviving `NIRVANA_EXECUTION_ID` processes, remove `/tmp/nirvana-verify-$RUN_ID/` scratch directories, and **preserve `.tmp/verify-evidence/$RUN_ID/`** so proof artifacts survive teardown.
     - **Helpers:** any executable driver/helper script shipped under `.agents/skills/verify/scripts/` (if added) must be `chmod +x`, tested live, and documented with exact invocations in `SKILL.md`.
   - Seed `.agents/skills/verify/features/README.md` plus feature map files (top 4–5 user-facing capabilities: e.g., `job-lifecycle.md`, `multi-worker-failover.md`, `publication-and-takeover.md`, `questions-and-continuations.md`, `cancellation-and-supervision.md`), each using the four H2s: `Sub-features`, `How to get to it (user POV)`, `Driving it with <harness>`, and `Gotchas`.
   - **Prove the generated skill end to end before finishing:** Execute the skill's own `Launch` -> `Doctor` -> `Drive` (at least one mapped feature end to end against real `packages/nirvanad/bin/nirvanad` and `packages/workspaced/bin/workspaced`) -> `Cleanup` instructions with a fresh `RUN_ID`, and verify **after cleanup** that:
     1. Zero daemon or `NIRVANA_EXECUTION_ID` processes remain,
     2. `/tmp/nirvana-verify-$RUN_ID/` is removed, and
     3. `.tmp/verify-evidence/$RUN_ID/` still exists with populated, redacted proof artifacts (`rpc-trace.jsonl`, daemon logs, transfer log).

## Exit gate

- 100% of Layer 1, Layer 2, and Layer 3 tests pass against `NIRVANAD_BIN` and `WORKSPACED_BIN` (0 failures, 0 skipped).
- `.agents/skills/verify/SKILL.md` and `.agents/skills/verify/features/` are complete, free of placeholders or speculative claims, and proven by an executed live run whose preserved evidence under `.tmp/verify-evidence/$RUN_ID/` is verified after cleanup.
- Zero orphaned `NIRVANA_EXECUTION_ID` processes remain after test and skill-proof cleanup.
- `rg -n "JsonValue|JsonArray|JsonObject|as never|as any|as unknown|Reflect\.get" packages/workspaced packages/nirvanad packages/wire verification` returns zero matches.
- `mise run format && mise run check && mise run test` all exit `0` (0 failures; 0 skips outside frozen `packages/agents` live-model tests).
- `mise exec -- jj diff --stat docs/design/ .quint/ packages/agents/ packages/workspace/` is empty.
