# Brief 1: `@nirvana/wire` and black-box verification harness foundation

## Goal

Ensure the shared wire validation package (`packages/wire`) derived directly from `docs/design/wire-v0.schema.json` is complete and build the reusable black-box test infrastructure (`verification/src`) with full unit coverage. Do not build `nirvanad`, `workspaced`, or any fake control plane / fake object store in this milestone.

## Read first (authoritative inputs)

- `docs/design/v0.md` (authoritative protocol semantics, including section 5.2 result projection and section 5.10 publication)
- `docs/design/wire-v0.md`
- `docs/design/wire-v0.schema.json`
- `.agents/skills/typescript-vertical-monolith/SKILL.md` and its references (`architecture-doctrine.md`, `feature-shape.md`, `review-checklist.md`)
- `.oxlintrc.json` and `hk.pkl`

## Strict constraints

- Frozen files (read-only): `docs/design/v0.md`, `docs/design/wire-v0.md`, `docs/design/wire-v0.schema.json`, `.quint/**`, `packages/agents/**`, `packages/workspace/**`.
- **Technology-agnostic:** Do not couple `packages/wire` or `verification` to any cloud vendor, managed runtime, or specific database engine.
- Do not generate code into `docs/design/`. Load `docs/design/wire-v0.schema.json` directly as a static JSON import and compile every TypeBox validator once at module load, never per RPC call.
- **Use `json-rpc-2.0` (npm package `json-rpc-2.0`) for all JSON-RPC 2.0 framing, request/response dispatch, ID correlation, notifications, and error envelopes** (`JSONRPCServer`, `JSONRPCClient`, `JSONRPCServerAndClient`, `JSONRPCErrorException`, `receiveJSON`, `createJSONRPCErrorResponse`, `createJSONRPCSuccessResponse`). **Do NOT implement JSON-RPC 2.0 protocol framing or envelope parsing by hand.**
- **Do not weaken typing to satisfy `.oxlintrc.json`.**
  - Obey `.oxlintrc.json` strictly: no `any`, no `unknown`, no `Record<string, unknown>`, no `Array<unknown>`, no `Promise<unknown>`, no `!` non-null assertions, `node:` prefix on builtins, unicode flag on regexes, `consistent-type-imports` and `consistent-type-exports`.
  - **Do NOT introduce `JsonValue`, `JsonArray`, `JsonObject`, or any catch-all JSON type alias** that recreates `unknown` or `any` under another name.
  - `@nirvana/wire` validates Nirvana payloads directly against `docs/design/wire-v0.schema.json` using pre-compiled TypeBox validators at the `json-rpc-2.0` boundary and returns exact discriminated domain types. Nothing in the public API of `@nirvana/wire` or `verification/src` takes or returns untyped JSON bags.
  - **Zero `as never`, `as any`, or `as unknown` casts in source OR tests.** Zero `Reflect.get`. Construct valid payloads with real branded constructors; test invalid payloads by passing raw JSON `string`s into `receiveJSON` / `client.raw` / `string`-taking payload parsers.
- **Make illegal states unrepresentable in TypeScript types** (discriminated unions, not flat interfaces with optional properties):
  - `Job` and `JobCreateParams`: enforce mutual exclusion of `target_pr` and `target_branch`, and require `base_ref` whenever `target_pr` is absent or `null`.
  - `LeaseGrant`: discriminate plain `leased` (`reply_id: null`, neither `resume` nor `publishing`), reply continuation (`leased` with `reply_id: CommentId` and `resume: ResumeGrant`), and `publishing` takeover (`status: "publishing"` with `publishing: PublishingGrant`, never `resume`).
  - `AgentRunCommand`: discriminate `(mode, role)` so `mode: "resume"` requires `session_id` and `role: "publishing"` requires `work_execution_id` and `branch`.
  - `WorkerResultInputValid`: discriminate by `reason` and enforce `commit` requires `pr`.
  - `LeaseRenewEntry`: discriminate `active | cancelling` (with `expires_at` and `checkpoint_upload`) from `stale`.
  - `ForgeRefusal` / `ForgeFault`: type injectable refusals per method matching `wire-v0.md` section 8.2 (`forge_find_pr`: `transient_error`; `forge_read_pr`: `not_found | transient_error`; `forge_create_pr`: `already_open | transient_error`; `forge_update_pr`: `not_found | closed | transient_error`). Never allow `closed` on `forge_read_pr`.
- **Exact JSON-RPC 2.0 `id` and method rules (enforced around `json-rpc-2.0`):**
  - Request `id` is a non-empty `string` or an IEEE-754 safe integer (`-9007199254740991` to `9007199254740991`), echoed with exact value and JSON type; reject batch arrays (single object per message per `wire-v0.md` section 2.2).
  - Response validation requires exact `id` match (`response.id === request.id`). `id: null` is valid ONLY for `-32700`, `-32600`, or HTTP pre-body `-32000` (`unauthorized`), NEVER for `-32001` (`stale_lease`), `-32005`, `-32006`, or any WebSocket RPC refusal on a well-formed request.
  - Error validation verifies BOTH that `error.data` satisfies `x-errors[String(code)].data` AND that `error.data.reason === x-errors[String(code)].reason`.
  - `SocketClient` (using `JSONRPCServerAndClient` from `json-rpc-2.0`) clears a subscription on `worker_unsubscribe` only when `result === true`, and reads upgrade refusals from the single original HTTP upgrade handshake (never repeating the handshake).
- Run all formatting, linting, typechecking, and tests through `mise run format`, `mise run check`, and `mise run test`. Use `mise exec -- jj ...` for VCS, never raw `git`, `hk`, `oxfmt`, or `oxlint`.
- Leave zero scratch directories outside the repo (no `/tmp` leftovers). Do not commit.
- Before claiming any spec ambiguity, verify against `docs/design/v0.md` first.

## Deliverables

1. **`packages/wire/` (`@nirvana/wire`)** (keep/verify existing package)
   - Depends on `typebox` and `json-rpc-2.0` (do NOT hand-roll JSON-RPC 2.0 envelope parsing or dispatch).
   - Pre-compiled TypeBox validators for all 78 `$defs`, all 22 `x-methods` (`params` and `result`), and all 18 `x-errors` from `docs/design/wire-v0.schema.json`, with strict RFC 3339 calendar `date-time` validation.
   - Branded constructors, exact discriminated domain types, `createWireServer` / `createWireClient` / `createWirePeer`, Check 1 vs Check 7 validation helpers (`checkResultWire` / `checkResultValid`), `httpStatus`, and `renderQuestions`.
   - Unit tests covering every `$def`, `x-methods` entry, `x-errors` entry, Check 1 vs Check 7 split, calendar dates, strict `id` echoing, and multi-question rendering.
2. **`verification/src/` (black-box harness primitives — NO fake control plane or fake object store)**
   - Zero imports from future `packages/nirvanad` or `packages/workspaced`.
   - Strict wire-validating `HttpClient` and `SocketClient` logging redacted frames to `rpc-trace.jsonl` and failing immediately on any schema, `id`, or `additionalProperties` violation.
   - Opaque process launchers: `startNirvanad` (`NIRVANAD_BIN`, waits for `GET /healthz` HTTP `200` `{"status":"ok"}`, never scrapes stdout) and `startWorkspaced` (`WORKSPACED_BIN`), isolated per run, with safe positive-PID teardown and orphan `NIRVANA_EXECUTION_ID` verification.
   - Thin transport-only `fault-proxy.ts`: transparent loopback WebSocket + HTTP proxy sitting between `workspaced` and real `NIRVANAD_BIN` that logs every frame to `Evidence`, observes calls by method, and injects transport-only faults (`dropSocket`, `goOffline`/`goOnline`, `holdNext`, `swallowNextResponse`, `injectRpcError(-32603)` on the Nth WS call, `injectHttpStatus(403 | 503)` on the Nth checkpoint `PUT`/`GET` while rejecting reuse of invalidated URLs). Zero control-plane state machine inside the proxy.
   - `FakeForge` (built on `JSONRPCServer` from `json-rpc-2.0`) implementing `wire-v0.md` section 8.2 with method-scoped `ForgeFault` types and serialized read/write state.
   - Programmable scripted NDJSON agent executable (`wire-v0.md` section 8.3, `NIRVANA_AGENT_BIN` + `NIRVANA_AGENT_CONFIG`): atomic step allocation across concurrent runs, `session_dir` session files + full transcript verification on `resume`, file mutations, hang, hung-tool `abort` + `steer` (without counting steering as progress), crash, detached subprocess inheriting `NIRVANA_EXECUTION_ID`, unsolicited error, multi-question emission, and publisher behaviors supporting both Git and `jj` workspaces without fetching competing commits itself or overriding inherited `HOME` identity.
   - Local bare `GitRemote` helper (seed repo, push competing commits, exact trailer inspection, isolated bundle ancestry/prerequisite/commit-set verification) and tar+zstd checkpoint pack/unpack inspector enforcing `v0.md` section 5.2 outcome/bundle invariants (`base` has no trailing newline; rejects unknown/duplicate/unsafe tar entries).
   - Evidence writer targeting `.tmp/verify-evidence/$RUN_ID/`.

## Exit gate

- `mise exec -- jj diff --stat docs/design/ .quint/ packages/agents/ packages/workspace/` is empty.
- `rg -n "JsonValue|JsonArray|JsonObject|as never|as any|as unknown|Reflect\.get" packages/wire verification` returns zero matches.
- `mise run format && mise run check && mise run test` all exit `0`.
- Report test counts, files created, and confirm zero skipped tests in `packages/wire` and `verification` (and zero `/tmp` leftovers).
