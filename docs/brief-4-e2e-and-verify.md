# Brief 4: Layer 3 multi-worker end-to-end suite and verification skill creation

> Status: draft. Refresh against Milestone 3's landed `packages/workspaced/` and `verification/` before dispatching.

## Goal

Prove real `nirvanad` and multiple real `workspaced` daemons working together strictly from outside across multi-worker failover, cross-worker continuation, and cancellation scenarios (reusing `verification/src/fault-proxy.ts` with zero duplicated proxy code), then author the project verification skill directly from the live proven binaries and test runs (zero speculative claims).

## Read first (authoritative inputs)

- `docs/design/v0.md`, `docs/design/wire-v0.md`, and `docs/design/wire-v0.schema.json`
- **Read every mentioned skill in full before writing any code** (read every file completely from line 1 to EOF, never just the first 200 characters or a partial preview), including every reference file:
  - `.agents/skills/typescript-vertical-monolith/SKILL.md`
  - `.agents/skills/typescript-vertical-monolith/references/architecture-doctrine.md`
  - `.agents/skills/typescript-vertical-monolith/references/feature-shape.md`
  - `.agents/skills/typescript-vertical-monolith/references/review-checklist.md`
  - `.agents/skills/typescript-vertical-monolith/references/examples.md`
- `.oxlintrc.json` and `hk.pkl`
- `packages/wire/` and `verification/`

## Strict constraints

- Frozen files (read-only): `docs/design/**`, `.quint/**`, `packages/agents/**`, `packages/workspace/**`.
- Use `@nirvana/wire` and `verification/src/` (reuse `fault-proxy.ts`, zero hand-rolled JSON-RPC framing or duplicate proxies).
- Drive `NIRVANAD_BIN` and `WORKSPACED_BIN` strictly as opaque executables over admin `POST /rpc`, local bare Git remote, `FakeForge`, `fault-proxy.ts`, and OS `SIGKILL` signals. Zero internal package imports or internal state reach-in.
- Only fix genuine protocol bugs discovered in `packages/nirvanad` or `packages/workspaced` during E2E execution; never weaken assertions or add test-only endpoints.
- Do not weaken typing: obey `.oxlintrc.json` strictly, zero `JsonValue`/`JsonArray`/`JsonObject`, zero `as never`/`as any`/`as unknown`, zero `Reflect.get`.
- Use `mise run format`, `mise run check`, `mise run test`, and `mise exec -- jj ...`. Do not commit.

## Deliverables

1. **`verification/tests/layer3-*.test.ts`**
   - Cover all multi-worker end-to-end scenarios against real `NIRVANAD_BIN` and two real `WORKSPACED_BIN` daemons:
     - Happy path: admin `job_create` -> `job_available` -> claim -> execution -> publication -> verified PR -> `job_get` `completed` + bare remote commit and `Nirvana-Execution` trailer.
     - Multi-worker failover and takeover: `Worker A` behind `fault-proxy.ts`, `Worker B` direct; test both pre-publication failover (`running` partition/kill) and mid-publication failover (after `job_publishing`), plus displaced `Worker A` reconnecting, receiving `stale_lease`, killing its child, cleaning workspace, and claiming a fresh job.
     - Cross-worker question and reply continuation: `Worker A` asks a two-question `AgentEvent.question` with options after adding `draft.txt` -> draft PR + `question_list` -> `question_reply` -> `Worker B` downloads checkpoint, restores transcript, receives `question_id` + `reply_id`, updates PR body and marks ready via `forge_update_pr`, settles `completed`.
     - Cancellation: active `running` job cancelled cleanly via `job_cancel` with slot reclaimed; job cancelled after `job_publishing` completes publication uninterrupted.
2. **Project verification skill built from proven live runs**
   - Once Layers 1, 2, and 3 all pass 100% against `packages/nirvanad/bin/nirvanad` and `packages/workspaced/bin/workspaced` with proof artifacts captured under `.tmp/verify-evidence/$RUN_ID/`, generate `.agents/skills/verify/` documenting only commands, endpoints, env vars, and behaviors proven by the live run (with an elevator-pitch `description` focused solely on triggering the skill).

## Delegation plan

- Delegate A: write `verification/tests/layer3-*.test.ts` reusing `verification/src/fault-proxy.ts` and existing harness drivers.
- Parent: run Layer 1 + Layer 2 + Layer 3 tests, diagnose and fix any integration defect found in `nirvanad`/`workspaced` (delegating fixes if non-trivial), verify evidence artifacts and zero orphan processes, and author `.agents/skills/verify/` strictly from verified commands and outputs.

## Exit gate

- 100% of Layer 1, Layer 2, and Layer 3 tests pass against `NIRVANAD_BIN` and `WORKSPACED_BIN` (0 failures, 0 skipped).
- Zero orphaned `NIRVANA_EXECUTION_ID` processes remain after cleanup.
- Evidence directory under `.tmp/verify-evidence/` is populated and verified.
- `rg -n "JsonValue|JsonArray|JsonObject|as never|as any|as unknown|Reflect\.get" packages/workspaced packages/nirvanad packages/wire verification` returns zero matches.
- `mise run format && mise run check && mise run test` all exit `0`.
- `mise exec -- jj diff --stat docs/design/ .quint/ packages/agents/ packages/workspace/` is empty.
