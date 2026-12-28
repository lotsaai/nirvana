# Brief 2: `packages/nirvanad` and Layer 1 black-box acceptance suite

## Goal

Implement `packages/nirvanad` with the complete Nirvana v0 control-plane protocol as a technology-agnostic vertical monolith with no real storage or cloud implementations, and prove 100% conformance through Layer 1 black-box tests in `verification/tests/` against `NIRVANAD_BIN`.

## Read first (authoritative inputs)

- `docs/design/v0.md` (protocol semantics: sections 5.1 through 5.8, 5.10 through 5.12, 6)
- `docs/design/wire-v0.md` (sections 2 through 7, 9.1)
- `docs/design/wire-v0.schema.json`
- **Read every mentioned skill in full before writing any code** (read every file completely from line 1 to EOF, never just the first 200 characters or a partial preview), including every reference file:
  - `.agents/skills/typescript-vertical-monolith/SKILL.md`
  - `.agents/skills/typescript-vertical-monolith/references/architecture-doctrine.md`
  - `.agents/skills/typescript-vertical-monolith/references/feature-shape.md`
  - `.agents/skills/typescript-vertical-monolith/references/review-checklist.md`
  - `.agents/skills/typescript-vertical-monolith/references/examples.md`
- `.oxlintrc.json` and `hk.pkl`
- `packages/wire/src/index.ts` and `verification/src/index.ts`

## Strict constraints

- Frozen files (read-only): `docs/design/**`, `.quint/**`, `packages/agents/**`, `packages/workspace/**`.
- **Technology-agnostic and no concrete infrastructure implementations:** Do not couple `packages/nirvanad` to any cloud vendor, database, persistence engine, or external storage backend. Satisfy the external protocol, HTTP/WS endpoints, presigned checkpoint transfer contract, and `wire-v0.md` section 9.1 environment variables directly.
- **Vertical monolith discipline (strictly enforced per `typescript-vertical-monolith`):**
  - One vertical feature = one flat folder under `packages/nirvanad/src/features/<name>/` (`types.ts`, `service.ts`, `index.ts`, plus optional narrow files only when genuinely earned).
  - **No repository interfaces, no god-store interface in `lib/`, and no single-implementation port interfaces.**
  - **No horizontal layers disguised as `features/`** (for example, no shared `features/lifecycle/` or `features/state/` layer imported by every other feature).
  - **No DI service bags or ambient context containers** (`Services`, `Operation`) threaded across features; use concrete exported functions with explicit parameters.
  - **No runtime code in `types.ts`** (pure types only).
  - **`lib/` holds domain-agnostic primitives only** (passes the "different business domain" test). Zero Nirvana domain types, zero feature row types, and zero business rules in `lib/`.
  - Cross-feature imports go through `index.ts` only. `lib/` never imports `features/`. Fix circular dependencies by adjusting feature boundaries, not by introducing interfaces or callback bags.
- **Zero duplicated wire or RPC code:** Import `createWireServer`, `RefusalError`, `refuse`, `refusePrConflict`, `checkResultValid`, `notificationText`, `unauthorizedReply`, `httpStatus`, and all domain types/brand constructors from `@nirvana/wire`. Do NOT hand-roll JSON-RPC framing, error catalogs, or duplicate schema validation inside `packages/nirvanad`.
- No test-only RPC endpoints, no fake clocks, no `packages/nirvanad` imports or internal layout assumptions from `verification/tests/`.
- Do not weaken typing: obey `.oxlintrc.json` strictly, zero `JsonValue`/`JsonArray`/`JsonObject`, zero `as never`/`as any`/`as unknown`, zero `Reflect.get`, zero unannotated evolving-`any` `let` variables.
- Use `mise run format`, `mise run check`, `mise run test`, and `mise exec -- jj ...`. Do not commit.

## Deliverables

1. **`packages/nirvanad/` and executable `packages/nirvanad/bin/nirvanad`**
   - Accepts all `wire-v0.md` section 9.1 env vars (`NIRVANA_LISTEN_ADDR` including port `0`, `NIRVANA_ADMIN_TOKEN`, `NIRVANA_DATA_DIR`, `NIRVANA_LEASE_TTL_SECONDS`, `NIRVANA_NOTIFY_LIMIT`, `NIRVANA_NOTIFY_INTERVAL_SECONDS`, `NIRVANA_CHECKPOINT_URL_TTL_SECONDS`).
   - `GET /healthz` returning HTTP `200` `{"status":"ok"}` only after startup completes.
   - Unified `/rpc`: stateless HTTP `POST /rpc` (admin) and WebSocket `GET /rpc` (workers and admin), Bearer token principal separation (`unauthorized` `-32000` / HTTP `401` pre-upgrade and pre-body), exact JSON-RPC `id` type echoing, bounded request body reading refusing oversized payloads (> 8 MB) with HTTP `400` / `-32602`.
   - Presigned HTTP `PUT`/`GET` checkpoint transfer endpoints enforcing signed URL expiry (`403`, fail closed on invalid dates), `Content-Type: application/zstd`, 4.995 GiB (5 GiB minus 5 MiB) ceiling, incomplete-upload rejection, and object existence verification on `job_publishing`.
   - All 7 worker methods: `worker_subscribe`, `worker_unsubscribe`, `lease_acquire`, `lease_renew` (atomic batch), `job_started`, `job_publishing`, `job_finished`.
   - All 11 admin methods: `job_create`, `job_get`, `job_list`, `job_cancel`, `job_delete`, `question_list`, `comment_list`, `question_reply`, `reply_resume`, `worker_add`, `worker_list`.
   - Exact semantics per `docs/design/v0.md`:
     - Presence and `worker_notification` (`job_available`, `cancel`), socket superseding (`4001`, reason `superseded`), delayed-close immunity, immediate `active: false` on `worker_unsubscribe`.
     - Admin auth -> structural params validation -> same-method creation `key` replay (cross-method replay returns `bad_request`) -> business checks (`pr_conflict` with `conflict_job_id`, `already_answered`, `not_resumable`, `cannot_delete_claimed`). `job_delete` deletes only `queued` jobs with zero executions (refusing terminal `cancelled` jobs with `cannot_delete_claimed`).
     - Dispatch: tag matching, `neutral`/`heavy`/`light` priority and weight ordering, blocking vs bypass, oversize pass-over, self-reclaim exclusion via `execution_ids`, rate-limited `job_available` notifications.
     - Exact Check 1 to Check 8 precedence on worker calls, Check 1 (`WorkerResultInputWire`) vs Check 7 (`checkResultValid` + `commit`/`pr` coupling + PR checks) split, active-lease renewal preserved on Check 7 refusals, Check 5 `job_finished` key-only replay before lease checks (different key returns `bad_request`).
     - Atomic batch `lease_renew(lease_ids[])`: reject empty/duplicate `lease_ids` (`bad_request`), reject any unowned `lease_id` with whole-batch `no_such_execution` without extending anything, return per-lease `active` / `cancelling` / `stale` with refreshed presigned URLs.
     - `job_publishing` verifies Checks 2 through 6 and precondition eligibility before probing checkpoint existence, then atomically verifies and transitions (`bad_terminal` if absent). Pre-`job_publishing` expiry returns `leased`/`running` to `queued` and `cancelling` to `cancelled`. Post-`job_publishing` expiry grants strictly `PublishingGrant` (`work_execution_id`, `branch`, `checkpoint_download`, never `resume`).
     - Result projection per `v0.md` section 5.2: `question.commit` projects from pushed `commit` or `work_execution.workspace.baseSha`; takeover settlement attributes `result`/`commit`/`pr` to the replacement execution while preserving `work_execution_id` provenance (`agent`, `agent_session_id`, `workspace`, `question.execution_id`).
     - `question_reply` atomically creates reply + continuation job inheriting settings, restricting `required_tags.agents` to the asking agent, setting `target_pr` to the draft PR if present, and clearing `target_branch` to `null`.
     - UUID v7 ascending pagination (`after`, `limit`, `next: null` on exact last page).
2. **`verification/tests/layer1-*.test.ts`**
   - Launch `packages/nirvanad/bin/nirvanad` strictly as an opaque binary via `NIRVANAD_BIN` using `VerificationRun`, `startNirvanad`, `HttpClient`, `SocketClient`, and `packCheckpoint`/`unpackCheckpoint` from `verification/src/`.
   - Cover all Layer 1 scenarios from `docs/design/v0.md` and `docs/design/wire-v0.md`: auth & registration (superseding `4001`, unsubscribe, `not_connected`, oversized HTTP/WS payloads), admin CRUD & pagination (`key` replay, cross-method refusal, target validation, `pr_conflict`, `job_delete` including unclaimed/claimed `cancelled`, UUID v7 cursor), dispatch ordering (`neutral`/`heavy`/`light`, blocking/bypass, oversize, `execution_ids` self-reclaim exclusion), Check 1 to Check 8 refusal precedence and active-lease renewal, batch `lease_renew`, presigned checkpoint `PUT`/`GET` (including `403` expiry and existence gate on `job_publishing`), and continuations (`input_required`, `question_reply`, `already_answered`, `reply_resume`).

## Exit gate

- Architectural review against `.agents/skills/typescript-vertical-monolith/references/review-checklist.md` passes with zero repository interfaces, zero single-implementation port interfaces, zero horizontal layers under `features/`, zero DI service bags, zero runtime code in `types.ts`, and zero domain logic in `lib/`.
- 100% of Layer 1 tests pass against `NIRVANAD_BIN` (0 failures, 0 skipped).
- Every wire frame validated against `docs/design/wire-v0.schema.json` through `@nirvana/wire`.
- `rg -n "JsonValue|JsonArray|JsonObject|as never|as any|as unknown|Reflect\.get" packages/nirvanad packages/wire verification` returns zero matches.
- `mise run format && mise run check && mise run test` all exit `0`.
- `mise exec -- jj diff --stat docs/design/ .quint/ packages/agents/ packages/workspace/` is empty.
