# Brief 3: `packages/workspaced` and Layer 2 black-box suite

## Goal

Implement `packages/workspaced` with the complete Nirvana v0 worker lifecycle, supervision, restart recovery, and publication/takeover state machine as a technology-agnostic vertical monolith without real external/infrastructure implementations, and prove 100% conformance through Layer 2 black-box tests against real `NIRVANAD_BIN` via `verification/src/fault-proxy.ts`, `GitRemote`, `FakeForge`, and `scripted-agent.ts`.

## Read first (authoritative inputs)

- `docs/design/v0.md` (sections 5.2, 5.4, 5.8 through 5.13, 6)
- `docs/design/wire-v0.md` (sections 2 through 5, 7, 8, 9.2)
- `docs/design/wire-v0.schema.json`
- **Read every mentioned skill in full before writing any code** (read every file completely from line 1 to EOF, never just the first 200 characters or a partial preview), including every reference file:
  - `.agents/skills/typescript-vertical-monolith/SKILL.md`
  - `.agents/skills/typescript-vertical-monolith/references/architecture-doctrine.md`
  - `.agents/skills/typescript-vertical-monolith/references/feature-shape.md`
  - `.agents/skills/typescript-vertical-monolith/references/review-checklist.md`
  - `.agents/skills/typescript-vertical-monolith/references/examples.md`
- `.oxlintrc.json` and `hk.pkl`
- `packages/wire/src/index.ts` and `verification/src/`

## Strict constraints

- Frozen files (read-only): `docs/design/**`, `.quint/**`, `packages/agents/**`, `packages/workspace/**`.
- **Technology-agnostic and no concrete external implementations:** Do not couple `packages/workspaced` to any cloud vendor, database engine, or external SDK. Do not import `@nirvana/workspace`, `@nirvana/agents`, or forge SDKs in this milestone; operate strictly across the external boundaries defined in `wire-v0.md` section 8 (`NIRVANA_FORGE_RPC_URL`, `NIRVANA_AGENT_BIN`, standard Git remote URLs, presigned HTTP `PUT`/`GET`, and WS `/rpc`).
- **Vertical monolith discipline (strictly enforced per `typescript-vertical-monolith`):**
  - One vertical feature = one flat folder under `packages/workspaced/src/features/<name>/` (`types.ts`, `service.ts`, `index.ts`, plus optional narrow files only when genuinely earned).
  - **No repository interfaces and no single-implementation port interfaces.**
  - **No horizontal layers or infrastructure adapters disguised as `features/`** (do not create `features/state/`, `features/connection/`, `features/workspace/`, `features/forge/`, `features/agent/` as thin single-implementation port folders). Group by cohesive vertical capabilities; put genuinely domain-agnostic primitives in `lib/` only if they pass the "different business domain" test.
  - **No DI service bags or closure-injection structs** (`ExecutionServices`, `PublicationServices`, `Services`) passing feature functions as callbacks to dodge circular imports; fix feature boundaries instead.
  - **No runtime code in `types.ts`** (no classes, no `Error` subclasses, no helper functions).
  - **Concrete exported functions, not service classes** (`Executions`, `Claims`, `Leases` classes are a smell unless encapsulating genuine live runtime state like a socket loop).
  - Cross-feature imports go through `index.ts` only. `lib/` never imports `features/`.
- **Replace control-plane and object-store fakes with a real fault proxy:** Delete `verification/src/fake-control-plane.ts`, `verification/src/fake-object-store.ts`, `verification/tests/fake-control-plane.test.ts`, `verification/tests/fake-object-store.test.ts`, and their exports from `verification/src/index.ts`. Add `verification/src/fault-proxy.ts` (exported from `verification/src/index.ts`, with self-tests in `verification/tests/fault-proxy.test.ts`) sitting in front of real `NIRVANAD_BIN` so Layer 2 (and later Layer 3) exercises the real control plane and real presigned checkpoint endpoint under injectable faults. Do not keep or add a fake control plane or fake object store.
- **Zero duplicated wire or RPC code:** `packages/workspaced` imports `createWirePeer`, `createWireClient`, `renderQuestions`, and all domain types/validators from `@nirvana/wire`. Do NOT hand-roll JSON-RPC framing or duplicate schema validation.
- No fake clocks, no internal state inspection from tests, no `packages/workspaced` imports from `verification/tests/`.
- Do not weaken typing: obey `.oxlintrc.json` strictly, zero `JsonValue`/`JsonArray`/`JsonObject`, zero `as never`/`as any`/`as unknown`, zero `Reflect.get`, zero unannotated evolving-`any` `let` variables.
- Use `mise run format`, `mise run check`, `mise run test`, and `mise exec -- jj ...`. Do not commit.

## Deliverables

1. **`verification/src/fault-proxy.ts` (and removal of `fake-control-plane` / `fake-object-store`)**
   - Remove `verification/src/fake-control-plane.ts`, `verification/src/fake-object-store.ts`, their test files, and their exports from `verification/src/index.ts`.
   - Implement a loopback HTTP + WebSocket reverse proxy in `verification/src/fault-proxy.ts` fronting a real `nirvanad` instance (forwarding `/rpc`, `/ws`, `/healthz`, and presigned checkpoint `PUT`/`GET` requests, rewriting presigned checkpoint URLs in upstream responses to route through the proxy when checkpoint fault injection is enabled).
   - Support programmable fault injection and independent observation (recording into `Evidence`):
     - WS faults: drop/blackhole traffic or suppress Ping/Pong forwarding (to trigger `NIRVANA_PONG_TIMEOUT_MS` and partitions), forcibly close the socket, delay/hold or drop responses for matched RPC methods (proving lost-response replay with the same idempotency `key` against real `nirvanad`), and inject transient `-32603` responses.
     - Checkpoint HTTP faults: reject a specific presigned URL with `403` (keyed by URL identity so retrying the same URL keeps failing until `workspaced` refreshes via `lease_renew` and uses the new URL), inject `503`/transient failures, and abort/drop transfers.
   - Prove the proxy's fault modes and teardown in `verification/tests/fault-proxy.test.ts`.
2. **`packages/workspaced/` and executable `packages/workspaced/bin/workspaced`**
   - Accepts all `wire-v0.md` section 9.2 env vars (`NIRVANA_CONTROL_URL`, `NIRVANA_WORKER_TOKEN`, `NIRVANA_DATA_DIR`, `NIRVANA_VERSION`, `NIRVANA_TAGS`, `NIRVANA_CAPACITY`, `NIRVANA_WORKSPACE_DRIVER`, `NIRVANA_RETRY_DELAY_MS`, `NIRVANA_FORGE_RPC_URL`, `NIRVANA_AGENT_BIN`, `NIRVANA_AGENT_CONFIG`, `NIRVANA_HTTP_TIMEOUT_MS`, `NIRVANA_PING_INTERVAL_MS`, `NIRVANA_PONG_TIMEOUT_MS`, `NIRVANA_CLAIM_INTERVAL_MS`).
   - **Connection and lease loop:** WS `/rpc` + `worker_subscribe`, Ping/Pong keepalive, delayed-close immunity, strict reconnect confirmation gate (send one batch `lease_renew` for all held leases including expired ones before any pending report or `lease_acquire`), retry policy (3 attempts on transient/timeout, disconnect after exhaustion), `lease_expired` renew-then-retry with same idempotency `key`, `403` presigned-URL refresh via `lease_renew`, `stale` / `stale_lease` immediate process-group termination + workspace removal + slot release + discard unsent reports.
   - **Restart recovery (`v0.md` section 5.9):** On restart against the same `NIRVANA_DATA_DIR`, kill surviving processes carrying recorded `NIRVANA_EXECUTION_ID`s before renewing, subscribe, batch-renew recorded leases, resume saved sessions (failing if no session or resume cap hit), and complete interrupted publication directly without re-running the job agent once an outcome is recorded.
   - **Supervision and continuations:** Run `NIRVANA_AGENT_BIN` in an execution-owned process boundary with `NIRVANA_EXECUTION_ID=<execution_id>` and `cwd` set to the workspace, pass selected `agent` in `AgentCommand.run`, detect session-file hangs offline (abort + kill + offline resume + `steer` naming hung tool), wait for lease confirmation before crash resume, reset 5-resume limit on genuine progress (`message`/`tool_result`), fail on 6th resume, fail immediately on unsolicited harness error (recording `end.kind: "failed"` in checkpoint `result.json`), render multi-question `AgentEvent.question.questions[]` via `@nirvana/wire`'s `renderQuestions`, and pass `question_id` + `reply_id` in `AgentReply` on resume after downloading and unpacking the checkpoint.
   - **Cancellation:** `cancel` notification triggers one batch `lease_renew`; `cancelling` stops active agent, uploads best-effort checkpoint (omitting `workspace.bundle`, preserving `cancelled` if upload fails), cleans workspace, and reports `job_finished(cancelled)`. Cancellation arriving after a recorded outcome does not cancel publication.
   - **Publication and takeover state machine (`v0.md` section 5.10):**
     - Respect isolated `HOME` identity (`v0.md` section 5.13, no hardcoded author overrides).
     - Run publishing agent with `work_execution_id` and `branch`, verify clean workspace (no uncommitted changes, unignored untracked files, or unresolved conflicts), no publisher-introduced deletions relative to execution-agent deletions, and `Nirvana-Execution: <work_execution_id>` trailer.
     - Pack tar+zstd checkpoint (`transcript/`, `base` with no trailing newline, optional `result.json`, `workspace.bundle` `<base>..<branch>`), upload once via HTTP `PUT`, call `job_publishing`, push branch, create/update PR via `NIRVANA_FORGE_RPC_URL` (`wire-v0.md` section 8.2), validate returned `PullRequest` (`open`, `branch`, `base` on new PRs, `draft`, normalized `body`, `commit`) without redundant `forge_read_pr`, and send `job_finished` with `commit` and `pr` (omitting both when no changes and no `target_pr`).
     - Handle competing pushes by fetching into `refs/remotes/origin/<branch>` and running the publishing agent to merge/resolve conflicts with final message + `Nirvana-Execution` trailer on the merge commit without re-uploading the immutable checkpoint or resending `job_publishing`, resetting the 3-retry counter only after merge succeeds.
     - Handle `already_open` via `forge_find_pr` + validation/`forge_update_pr`, fail after 3 retries on closed (`open: false` from `forge_read_pr` or `-32021` `closed` from `forge_update_pr`), mismatched, or failing PRs, or exhausted checkpoint transfers (keeping healthy WS connected).
     - Handle `publishing` takeover: download checkpoint via `GET`, treat absent new remote branch as unpushed, verify `base` exists (fail if missing), import `workspace.bundle` onto `base` preserving hashes and `---` bodies, or if already pushed select the newest matching `Nirvana-Execution: <work_execution_id>` commit by ancestry, strip trailer to recover final message (or read `result.json` when bundle is empty), reuse existing PR via `target_pr`/`forge_find_pr`, and settle.
3. **`verification/tests/layer2-*.test.ts`**
   - Launch `NIRVANAD_BIN` and `WORKSPACED_BIN` strictly as opaque binaries in every Layer 2 test (including startup, config, and restart tests; respect explicit `NIRVANAD_BIN` / `WORKSPACED_BIN` env vars everywhere, falling back only to `packages/nirvanad/bin/nirvanad` and `packages/workspaced/bin/workspaced` when unset), with `fault-proxy.ts` in front of `nirvanad` and `SocketClient`/`HttpClient` driving admin and competing-worker setup.
   - Cover all worker lifecycle, supervision, restart, cancel, publication, and takeover scenarios from `docs/design/v0.md` and `docs/design/wire-v0.md`.

## Exit gate

- Architectural review against `.agents/skills/typescript-vertical-monolith/references/review-checklist.md` passes with zero repository interfaces, zero single-implementation port interfaces, zero horizontal layers under `features/`, zero DI service/callback bags, zero runtime code in `types.ts`, and zero domain logic in `lib/`.
- 100% of Layer 1 and Layer 2 tests pass (0 failures, 0 skipped).
- Zero orphaned processes carrying `NIRVANA_EXECUTION_ID` remain after test exit.
- `rg -n "JsonValue|JsonArray|JsonObject|as never|as any|as unknown|Reflect\.get" packages/workspaced packages/nirvanad packages/wire verification` returns zero matches.
- `mise run format && mise run check && mise run test` all exit `0`.
- `mise exec -- jj diff --stat docs/design/ .quint/ packages/agents/ packages/workspace/` is empty.
