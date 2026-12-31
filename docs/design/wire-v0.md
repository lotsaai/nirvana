# Nirvana v0 wire and external boundary contract

This document is the standalone transport and external boundary specification for [docs/design/v0.md](v0.md). Its machine-readable contract lives in [docs/design/wire-v0.schema.json](wire-v0.schema.json) (JSON Schema Draft 2020-12, validated directly by TypeBox in TypeScript and `jsonschema` in Rust).

Together, these two files define every wire message, binary archive layout, external forge and agent interface, and process configuration surface so black-box acceptance tests can verify `nirvanad` in isolation, `workspaced` in isolation, and both together without reaching into internal packages, databases, SDKs, or runtimes.

[docs/design/v0.md](v0.md) remains authoritative for protocol semantics and state transitions. This document fixes only the external wire encoding and test boundaries.

## 1. Black-box verification topologies

Acceptance tests treat `nirvanad` and `workspaced` as opaque executables driven strictly across network and process boundaries.

```mermaid
flowchart LR
    subgraph L1["Layer 1: Control plane in isolation"]
        A1["Test driver (Admin + Fake Workers)"] -->|"POST/WS /rpc + presigned HTTP PUT/GET"| CP1["nirvanad + local R2"]
    end

    subgraph L2["Layer 2: Worker in isolation"]
        W2["workspaced"] -->|"WS /rpc"| FCP["Fake control plane"]
        W2 -->|"Presigned HTTP PUT/GET"| FSTORE["Fake object store"]
        W2 -->|"Git fetch/push"| GIT2["Local bare Git remote"]
        W2 -->|"Forge test seam (JSON-RPC)"| FF2["Fake forge"]
        W2 -->|"Child process (NDJSON stdio)"| FAG["Scripted agent executable"]
    end

    subgraph L3["Layer 3: End to end"]
        A3["Test driver (Admin + Fault injector)"] -->|"POST/WS /rpc"| CP3["nirvanad + local R2"]
        W3["workspaced (1..N)"] -->|"WS /rpc"| CP3
        W3 -->|"Presigned HTTP PUT/GET"| CP3
        W3 -->|"Git fetch/push"| GIT3["Local bare Git remote"]
        W3 -->|"Forge test seam"| FF3["Fake forge"]
        W3 -->|"Child process"| AG3["Scripted or live agent"]
    end
```

## 2. Transport and JSON-RPC 2.0 framing

Control-plane calls use standard JSON-RPC 2.0 with PubSub subscriptions over WebSocket and HTTP.

- **Unified JSON-RPC endpoint (`/rpc`):** Accepts both WebSocket upgrade (`GET /rpc`) for bidirectional calls and subscriptions, and stateless HTTP (`POST /rpc`) for request and response callers.
  - **Workers** connect via WebSocket (`GET /rpc`) with `Authorization: Bearer <worker_token>`, register and open their notification stream via `worker_subscribe`, and send all seven worker JSON-RPC methods over that same socket. `nirvanad` exposes no worker HTTP endpoints.
  - **Admins** call all eleven admin RPC methods over stateless `POST /rpc` or over WebSocket `GET /rpc` using `Authorization: Bearer <admin_token>`.
- **Direct binary checkpoints via presigned URLs:** Checkpoints are streamed directly between `workspaced` and object storage (R2 in production, Wrangler's local S3-compatible R2 endpoint in local dev, or any loopback HTTP server in Layer 2 tests) using standard HTTP `PUT` (`Content-Type: application/zstd`) and `GET` against short-lived presigned URLs (`SignedUrl`) returned in `lease_acquire` and refreshed on every active or cancelling `lease_renew`. Direct uploads bypass Cloudflare Worker body limits and support single-PUT objects up to 4.995 GiB (R2's 5 GiB minus 5 MiB limit).
- **Readiness:** Unauthenticated `GET /healthz` returns HTTP `200` with `{"status":"ok"}` only after storage initialization completes and the server is ready to serve requests.

### 2.1 Primitive encodings and nullability

- **IDs and keys:** Lowercase hyphenated RFC 4122 UUID strings. Control-plane IDs (`job_id`, `lease_id`, `execution_id`, `worker_id`, `comment_id`) are UUID v7 and sort lexicographically in creation order. Worker and admin idempotency `key` values are opaque UUID strings.
- **Timestamps:** Strict UTC RFC 3339 strings with exactly three fractional second digits (for example `2026-12-27T11:30:00.000Z`), enforced by both `format: "date-time"` and `pattern: "^\\d{4}-\\d{2}-\\d{2}T\\d{2}:\\d{2}:\\d{2}\\.\\d{3}Z$"` in `Timestamp`. Consumers must enable date-time format validation in addition to regex checks so invalid calendar dates are rejected.
- **Durations:** Integer seconds for protocol fields (`idle_timeout`, `lease_ttl`, `notify_interval`).
- **Params, request IDs, and optional fields:** Every RPC method takes a single JSON object in `params` (named parameters). Request `id` is a non-empty string or an integer within the IEEE-754 safe integer range (`-9007199254740991` through `9007199254740991`); use string IDs for larger or opaque identifiers. Servers must echo the caller's exact `id` value and JSON type. Optional fields are **omitted** when absent; `null` is valid only on properties whose schema explicitly allows `null` (such as `Job.target_pr`, `Page.next`, and unset `Execution` columns).

### 2.2 JSON-RPC 2.0 framing and payload schema binding

Standard JSON-RPC 2.0 libraries own the RPC envelope (`jsonrpc: "2.0"`, non-null request and success `id`, `method`, `params`, `result`, `error: { code, message, data }`) and PubSub subscription notification framing (`worker_notification`). [wire-v0.schema.json](wire-v0.schema.json) does not duplicate the JSON-RPC 2.0 envelope specification. It defines only Nirvana's payload schemas under `$defs`, paired with two compact catalogs:

- `x-methods` maps every method name to its `surface` (`worker`, `admin`, or `forge`), its `params` definition, and its `result` definition.
- `x-errors` maps every integer error `code` to its `reason` and `error.data` definition (`SimpleErrorData` or `PrConflictErrorData`).

Consumers let their JSON-RPC 2.0 library handle frame parsing, `id` echoing, and PubSub framing, then validate `params` and `result` against the `$defs` entry named by `x-methods[method]`. For errors, consumers must verify both that `error.data` conforms to the `$defs` entry named by `x-errors[String(code)].data` and that `error.data.reason` equals `x-errors[String(code)].reason`.

**Admin validation and idempotency precedence:** Admin creation methods (`job_create`, `question_reply`, `reply_resume`) authenticate first (`unauthorized` on failure) and validate `params` structurally next (`bad_request` on failure). Only after authentication and `params` validation succeed does the control plane look up the optional creation `key` before any business or state check (`pr_conflict`, `already_answered`, `not_resumable`, `not_found`). A matching `key` on the same method returns that operation's original result (`{ job_id }` for `job_create` and `reply_resume`, `{ reply_id, job_id }` for `question_reply`). Replaying an existing job's `key` under a different creation method is refused with `bad_request` (`-32602`).

Request (over WebSocket `/rpc` or HTTP `POST /rpc`):

```json
{
  "jsonrpc": "2.0",
  "id": 1,
  "method": "lease_renew",
  "params": {
    "lease_ids": ["01950000-0000-7000-8000-000000000021"]
  }
}
```

Success response:

```json
{
  "jsonrpc": "2.0",
  "id": 1,
  "result": {
    "leases": [
      {
        "lease_id": "01950000-0000-7000-8000-000000000021",
        "status": "active",
        "expires_at": "2026-12-27T11:31:00.000Z",
        "checkpoint_upload": {
          "url": "https://storage.example/checkpoints/01950000-0000-7000-8000-000000000022?X-Amz-Signature=...",
          "expires_at": "2026-12-27T11:45:00.000Z"
        }
      }
    ]
  }
}
```

Error response:

```json
{
  "jsonrpc": "2.0",
  "id": 1,
  "error": {
    "code": -32001,
    "message": "Lease has been released.",
    "data": {
      "reason": "stale_lease"
    }
  }
}
```

PubSub subscription notification over WebSocket `/rpc` (no `id` field, no response expected):

```json
{
  "jsonrpc": "2.0",
  "method": "worker_notification",
  "params": {
    "subscription": "01950000-0000-7000-8000-000000000099",
    "result": {
      "type": "job_available"
    }
  }
}
```

Batch JSON-RPC arrays are not used in v0; each message is one JSON object.

### 2.3 Error codes, refusal precedence, and HTTP status mapping

Refusals never use transient error codes or retryable HTTP statuses (`419`, `429`, `500`, `502`, `503`, `504`). The control plane uses only the six worker refusal reasons defined in [docs/design/v0.md](v0.md) (`stale_lease`, `lease_expired`, `not_connected`, `bad_terminal`, `no_such_execution`, `bad_request`). Oversized results are prevented by worker preflight checks against the documented 8 MB row limit; if a defective worker still sends an oversized JSON-RPC payload, the control plane refuses it with `bad_request` (`-32602`, HTTP `400`).

**Check 1 vs Check 7 validation split on `job_finished`:** Check 1 validates structural types using `JobFinishedParams` (`WorkerResultInputWire`). Check 7 validates semantic coupling between `reason`, `question`, `commit`, `pr`, and `agent` using `WorkerResultInputValid` (plus PR conflict and `target_pr` checks) only after Checks 2 through 6 (connection, ownership, expiry, settled-finish key replay, and active-lease renewal) complete. Applying `WorkerResultInputValid` at Check 1 would break refusal precedence and skip active-lease renewal.

| JSON-RPC `code`              | `error.data.reason`     | HTTP status (when over HTTP)                 | Meaning                                                                                                                                                                                                                                                        | Retry by worker               |
| ---------------------------- | ----------------------- | -------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------- |
| `-32700`, `-32600`, `-32602` | `bad_request`           | `400`                                        | Invalid JSON, invalid envelope, invalid params, unsupported agent, duplicate completed step with different `key`, invalid `slots` or mandatory tags, duplicate `lease_ids`, Check 7 mismatched `question`, `commit`, or `pr`, or PR conflict on `job_finished` | No                            |
| `-32601`                     | `unknown_method`        | `404`                                        | Unknown method name                                                                                                                                                                                                                                            | No                            |
| `-32000`                     | `unauthorized`          | `401`                                        | Missing token, invalid token, or wrong principal                                                                                                                                                                                                               | No                            |
| `-32001`                     | `stale_lease`           | `409`                                        | Lease was released on a single-lease report (`job_started`, `job_publishing`, or `job_finished` without matching settled finish key; batch `lease_renew` reports per-lease `status: "stale"` instead)                                                          | No                            |
| `-32002`                     | `lease_expired`         | `409`                                        | Lease expired on a single-lease report (`job_started`, `job_publishing`, `job_finished`)                                                                                                                                                                       | No (renew then retry)         |
| `-32003`                     | `not_connected`         | `412`                                        | Worker has no active `worker_subscribe` registration                                                                                                                                                                                                           | No (reconnect then retry)     |
| `-32004`                     | `bad_terminal`          | `409`                                        | Illegal state transition, `job_publishing` with no checkpoint object in object storage (`R2.head` miss), or invalid settlement reason                                                                                                                          | No                            |
| `-32005`                     | `no_such_execution`     | `404`                                        | Unknown `execution_id` or `lease_id` (including any entry in `lease_renew.lease_ids`), caller does not own it, or mismatched pair                                                                                                                              | No                            |
| `-32006`                     | `not_found`             | `404`                                        | Admin or Forge call references an unknown resource                                                                                                                                                                                                             | Not applicable                |
| `-32008`                     | `pr_conflict`           | `409`                                        | Admin job creation targets a PR with an unfinished job (`error.data.conflict_job_id` required)                                                                                                                                                                 | Not applicable (admin)        |
| `-32009`                     | `already_answered`      | `409`                                        | Admin reply to a question that already has a reply                                                                                                                                                                                                             | Not applicable (admin)        |
| `-32010`                     | `not_resumable`         | `409`                                        | Admin resume when latest continuation did not end `failed` or `cancelled` (and was not deleted leaving none)                                                                                                                                                   | Not applicable (admin)        |
| `-32011`                     | `cannot_delete_claimed` | `409`                                        | Admin delete of a job that has at least one execution                                                                                                                                                                                                          | Not applicable (admin)        |
| `-32020`                     | `already_open`          | `409`                                        | Forge `forge_create_pr` collision (open PR already exists for branch)                                                                                                                                                                                          | Inspect existing PR           |
| `-32021`                     | `closed`                | `409`                                        | Forge target PR is closed                                                                                                                                                                                                                                      | Retry up to publication limit |
| `-32603`                     | `transient_error`       | `500` (or `419`, `429`, `502`, `503`, `504`) | Transient server or transport error                                                                                                                                                                                                                            | Yes (up to 2 retries)         |

Presigned HTTP checkpoint `PUT` and `GET` calls talk directly to object storage and follow standard HTTP status semantics (`200`/`201` on success, `404` when absent, `403` when expired triggering one `lease_renew` refresh and retry, retry on connection failure, timeout, `419`, `429`, `500`, `502`, `503`, `504`, and non-retryable failure on other `4xx` responses).

## 3. Worker WebSocket registration and subscription lifecycle

- **Endpoint:** `GET /rpc` (WebSocket upgrade) with header `Authorization: Bearer <worker_token>`. Invalid or missing credentials fail pre-upgrade with HTTP `401` (`unauthorized`).
- **Registration via `worker_subscribe`:** Immediately after opening the WebSocket, the worker subscribes using standard JSON-RPC 2.0 PubSub:
  - Subscribe method: `worker_subscribe` (`params`: `WorkerSubscribeParams`, `result`: subscription ID string).
  - Notification method: `worker_notification` (standard JSON-RPC 2.0 PubSub notification carrying `WorkerNotificationPayload`: `{"type":"job_available"}` or `{"type":"cancel"}`).
  - Unsubscribe method: `worker_unsubscribe` (`params`: `WorkerUnsubscribeParams`, `result`: boolean).
- **Presence and superseding:** Accepting `worker_subscribe` marks the worker `active: true`, stores its `version`, `tags`, and `capacity`, and replaces any prior active socket for that `worker_id` (closing the older socket with WebSocket close code `4001` and reason `superseded`). Calling `worker_unsubscribe` or closing the WebSocket ends active presence immediately (`active: false`); any subsequent worker RPC fails with `not_connected` (`-32003`) until a new `worker_subscribe` succeeds. A message arriving on a superseded socket is dropped, and a delayed close of an older socket must not clear a newer registration.
- **Keepalive:** Standard RFC 6455 WebSocket Ping and Pong control frames. Every text frame on the socket is a valid JSON-RPC 2.0 object.
- **Disconnect on unanswered call:** If a worker receives no JSON-RPC response within the per-attempt timeout after exhausting retries, it treats the call as unanswered, closes the WebSocket, and enters disconnected reconnect ([docs/design/v0.md](v0.md), section 5.8).

## 4. Shared JSON data types

Authoritative schemas for all types live in [docs/design/wire-v0.schema.json](wire-v0.schema.json) under `$defs`.

- **Tags:** `WorkerTags` requires `os`, `arch`, `agents`, and `type`; `gpu` and `role` are optional (omitted when absent). `RequiredTags` has all optional keys mapping to non-empty arrays.
- **Jobs:** Both `JobCreateParams` and `Job` enforce mutual exclusion of `target_pr` and `target_branch` and require a non-empty `base_ref` whenever `target_pr` is absent or `null`.
- **Results:** `JobFinishedParams.result` uses `WorkerResultInputWire` (Check 1); Check 7 enforces `WorkerResultInputValid`. The control plane projects and stores `ResultEnvelope`.
- **Grants and signed URLs:** Every `LeaseGrant` includes `checkpoint_upload` (`SignedUrl`: `{ url, expires_at }`) for uploading the execution's checkpoint directly to object storage. `PublishingGrant` carries `{ work_execution_id, branch, checkpoint_download }` for durable publication takeover (since `publishing` is entered only after `job_publishing` verifies the checkpoint in object storage via `R2.head`; `branch` is the work execution's `workspace.branch` recorded at `job_started`). `ResumeGrant` carries `{ execution_id, agent_session_id, question, reply, checkpoint_download }`. `LeaseGrant` is strictly single-purpose (`resume` and `publishing` are mutually exclusive): `job.status == "publishing"` requires `publishing` and forbids `resume`; otherwise `job.reply_id != null` requires `resume` and forbids `publishing`; otherwise neither is present.
- **Pagination:** `PageParams` accepts optional `after` (UUID v7) and optional `limit` (positive integer, default `50`). Responses return `{ items, next }` in strictly ascending ID order after `after`, with `next: null` when no more items remain.

## 5. Worker RPC methods (`GET /rpc` WebSocket)

All worker control-plane methods run over the authenticated worker WebSocket (`GET /rpc`) after `worker_subscribe` succeeds. There are no worker HTTP endpoints on `nirvanad`; binary checkpoints transfer directly to and from object storage using presigned `SignedUrl` values issued by `lease_acquire` and refreshed by `lease_renew`. All worker calls enforce Check 1 to Check 8 precedence from [docs/design/v0.md](v0.md), section 5.4. Every request carrying an active lease renews `expires_at` independently of Check 7 refusals.

| Method               | `params`                  | `result`                                                                              | Refusals and errors                                                                                                 |
| -------------------- | ------------------------- | ------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------- |
| `worker_subscribe`   | `WorkerSubscribeParams`   | `NonEmptyString` (subscription ID)                                                    | `bad_request`, `unauthorized`                                                                                       |
| `worker_unsubscribe` | `WorkerUnsubscribeParams` | `BooleanValue`                                                                        | `bad_request`, `unauthorized`                                                                                       |
| `lease_acquire`      | `LeaseAcquireParams`      | `LeaseAcquireResult` (`lease_ttl`, `notify_interval`, `leases[]` with presigned URLs) | `bad_request`, `unauthorized`, `not_connected`                                                                      |
| `lease_renew`        | `LeaseRenewParams`        | `LeaseRenewResult` (`leases[]` with per-lease `active \| cancelling \| stale` + URLs) | `bad_request`, `unauthorized`, `no_such_execution`, `not_connected`                                                 |
| `job_started`        | `JobStartedParams`        | `JobStartedResult` (`status: "ok" \| "cancelling"`)                                   | `bad_request`, `unauthorized`, `no_such_execution`, `stale_lease`, `lease_expired`, `bad_terminal`, `not_connected` |
| `job_publishing`     | `JobPublishingParams`     | `EmptyObject`                                                                         | `bad_request`, `unauthorized`, `no_such_execution`, `stale_lease`, `lease_expired`, `bad_terminal`, `not_connected` |
| `job_finished`       | `JobFinishedParams`       | `EmptyObject`                                                                         | `bad_request`, `unauthorized`, `no_such_execution`, `stale_lease`, `lease_expired`, `bad_terminal`, `not_connected` |

## 6. Admin JSON-RPC methods (`POST /rpc` or WebSocket `/rpc`)

All admin methods accept `Authorization: Bearer <admin_token>` over stateless HTTP `POST /rpc` or WebSocket `GET /rpc`. None require a WebSocket or subscription.

| Method           | `params` schema       | `result` schema                                                 | Errors                                                                        |
| ---------------- | --------------------- | --------------------------------------------------------------- | ----------------------------------------------------------------------------- |
| `job_create`     | `JobCreateParams`     | `JobCreateResult` (`job_id`)                                    | `bad_request`, `unauthorized`, `pr_conflict` (`conflict_job_id`)              |
| `job_get`        | `JobGetParams`        | `JobGetResult` (`job`, unpaginated `executions[]`)              | `bad_request`, `unauthorized`, `not_found`                                    |
| `job_list`       | `PageParams`          | `JobListResult` (`items`, `next`)                               | `bad_request`, `unauthorized`                                                 |
| `job_cancel`     | `JobCancelParams`     | `JobCancelResult` (`job_id`, `status`)                          | `bad_request`, `unauthorized`, `not_found`                                    |
| `job_delete`     | `JobDeleteParams`     | `EmptyObject`                                                   | `bad_request`, `unauthorized`, `not_found`, `cannot_delete_claimed`           |
| `question_list`  | `PageParams`          | `QuestionListResult` (`items`, `next`)                          | `bad_request`, `unauthorized`                                                 |
| `comment_list`   | `CommentListParams`   | `CommentListResult` (`items`, `next`)                           | `bad_request`, `unauthorized`, `not_found`                                    |
| `question_reply` | `QuestionReplyParams` | `QuestionReplyResult` (`reply_id`, `job_id`)                    | `bad_request`, `unauthorized`, `not_found`, `already_answered`, `pr_conflict` |
| `reply_resume`   | `ReplyResumeParams`   | `ReplyResumeResult` (`job_id`)                                  | `bad_request`, `unauthorized`, `not_found`, `not_resumable`, `pr_conflict`    |
| `worker_add`     | `WorkerAddParams`     | `WorkerAddResult` (`worker_id`, `host`, plaintext `token` once) | `bad_request`, `unauthorized`                                                 |
| `worker_list`    | `PageParams`          | `WorkerListResult` (`items`, `next`)                            | `bad_request`, `unauthorized`                                                 |

## 7. Checkpoint archive format and final-message recovery

Checkpoints are zstd-compressed POSIX tar archives (`Content-Type: application/zstd`) uploaded via HTTP `PUT` to `checkpoint_upload.url` and downloaded via HTTP `GET` from `checkpoint_download.url`. Archives use four entry paths so any fake object store or recovery worker can inspect or construct them without internal code:

```text
transcript/<relative harness session paths>
base
result.json         (present when created for completed/input_required; omitted on best-effort failed/cancelled)
workspace.bundle    (present when created for completed/input_required; omitted on best-effort failed/cancelled)
```

- `transcript/<path>`: complete harness session files needed to resume or continue the agent session.
- `base`: UTF-8 full commit hash that the workspace was created from.
- `result.json`: JSON object conforming to `CheckpointResult` (`end.kind` is `completed` or `question`). Present when created for a `completed` or `input_required` outcome (and kept on an immutable publication checkpoint even if a later push or PR step fails); omitted on best-effort checkpoints created for `failed` or `cancelled`.
- `workspace.bundle`: opaque raw bytes formatted as a portable Git bundle of the exported PR branch commits (`<base>..<branch>`, never decoded as a UTF-8 string) produced from the bare mirror after the publishing agent writes the commit(s) and final message directly on the PR branch (leaving no uncommitted changes, unignored untracked files, unresolved conflicts, or publisher-introduced deletions under either the `jj` or `worktree` driver) and the workspace driver's `checkpoint` operation exports the branch, before `workspaced` uploads the checkpoint once, calls `job_publishing`, and pushes ([docs/design/v0.md](v0.md), section 5.2, section 5.10, and section 5.13). Because a Git bundle stores the actual Git objects and both `jj` (default) and `worktree` (fallback) share the Git bare-mirror backend, it losslessly preserves commit hashes, newly created files, modified files, removed files, binary and non-UTF-8 changes, file modes, commit messages (including lines containing `---`), and the `Nirvana-Execution` trailer, allowing a `publishing` takeover on either driver (after verifying the prerequisite `base` commit exists in the bare mirror) to import the bundle onto `base` and push directly unless a competing push requires a merge. An empty (0-byte) entry means nothing changed and no commit was made. Whether `workspace.bundle` is included depends on the execution-agent outcome when the checkpoint is created (it stays present on an immutable publication checkpoint even if a later push or PR step fails); it is omitted only on best-effort checkpoints created for `failed` or `cancelled`. Because direct `PUT` to R2 supports single uploads up to 4.995 GiB (5 GiB minus 5 MiB), `workspace.bundle` is never truncated or omitted for size (an archive exceeding that limit fails publication cleanly).

**Final message across publication takeover:** When changes are pushed, the publishing agent writes the final message into the commit message body of the final pushed commit (and of any conflict-resolution merge commit after a competing push) above the `Nirvana-Execution: <work_execution_id>` trailer ([docs/design/v0.md](v0.md), section 5.10). A replacement worker taking over in `publishing` fetches `publishing.branch` (treating an absent newly created remote branch as not yet pushed); if it finds one or more commits with that trailer, it selects the newest matching commit by ancestry, skips `workspace.bundle` and push, recovers the exact final message for the PR body and completed `summary` by reading that commit message and stripping the `Nirvana-Execution` trailer, completes or reuses and validates the PR, and sends `job_finished` with that `commit` and `pr`. When there are no changes to push, the final message comes from `result.json` in the checkpoint.

## 8. External interfaces for black-box `workspaced` isolation

A black-box test isolates `workspaced` strictly at its external boundaries. No internal package imports, module mocks, or `worker.db` inspection are permitted.

### 8.1 Git remote boundary

Repositories are fetched and pushed over standard Git URLs (including local `file://` or loopback `http://` bare remotes in tests). Tests push competing commits directly to the local bare repository to exercise push refusal, merge, and trailer-based recovery.

### 8.2 Forge interface contract (test seam behind production providers)

Production `workspaced` calls the real forge REST API directly ([docs/design/v0.md](v0.md), section 4, optionally obtaining the auth token from the forge CLI such as `gh auth token`) through four abstract pull-request operations (`PullRequest` and method schemas live in [wire-v0.schema.json](wire-v0.schema.json)). Because create and update API responses return the full `PullRequest` object directly, `workspaced` validates the returned PR (`open: true`, matching source `branch`, matching destination `base` for new PRs while `target_pr` retains its destination, intended `draft` state, matching normalized `body`, and `commit` matching or including the pushed commit) and settles `job_finished` immediately without an extra post-create `forge_read_pr` call (`forge_find_pr` and `forge_read_pr` are used only for `target_pr`, `already_open` collisions, and takeover recovery). `forge_update_pr` accepts optional `body` and `draft` (at least one required), updating both atomically on Gitea (`PATCH`) and encapsulating GitHub's REST `PATCH` plus GraphQL draft transition idempotently behind one call. In black-box tests only, setting `NIRVANA_FORGE_RPC_URL` switches that adapter to send those four methods as standard JSON-RPC 2.0 `POST` requests to a test double, allowing deterministic injection of `already_open`, `closed`, stale `commit` heads, fork PRs, and `transient_error` without touching production forge implementations.

| Method            | `params` schema       | `result` schema                                                                 | Observable `error.data.reason`           |
| ----------------- | --------------------- | ------------------------------------------------------------------------------- | ---------------------------------------- |
| `forge_find_pr`   | `ForgeFindPrParams`   | `ForgeFindPrResult` (`pr: PullRequest \| null`, open PRs only, excluding forks) | `transient_error`                        |
| `forge_read_pr`   | `ForgeReadPrParams`   | `ForgeReadPrResult` (`pr: PullRequest`)                                         | `not_found`, `transient_error`           |
| `forge_create_pr` | `ForgeCreatePrParams` | `ForgeCreatePrResult` (`pr: PullRequest`)                                       | `already_open`, `transient_error`        |
| `forge_update_pr` | `ForgeUpdatePrParams` | `ForgeReadPrResult` (`pr: PullRequest`)                                         | `not_found`, `closed`, `transient_error` |

### 8.3 Agent interface

Production `workspaced` runs its configured harnesses inside one child process per execution ([docs/design/v0.md](v0.md), section 5.9 and section 5.12). For deterministic black-box tests without live model calls or internal mocks, setting `NIRVANA_AGENT_BIN` (plus optional opaque `NIRVANA_AGENT_CONFIG`) runs an external executable inside that same OS process boundary with `NIRVANA_EXECUTION_ID=<execution_id>` and `cwd` set to the workspace directory.

The external executable speaks newline-delimited JSON (NDJSON) over stdin and stdout conforming to `AgentCommand` and `AgentEvent` in [wire-v0.schema.json](wire-v0.schema.json):

- **Parent to agent (stdin):**
  - Initial `run` command carries `mode` (`start` or `resume`), `role` (`job` or `publishing`), **`agent`** (the selected harness name, such as `claude` or `pi`, so black-box tests can verify harness selection, per-harness model rejection, and continuation harness preservation), `execution_id` (always the current execution, matching `NIRVANA_EXECUTION_ID` for process supervision), `workspace`, `session_dir`, `prompt`, optional `model` and `thinking_effort`, required `session_id` on `resume`, optional `reply` (`AgentReply` with explicit `question_id` from `ResumeGrant.question.id`, `reply_id` from `ResumeGrant.reply.id`, and `text`), and when `role` is `publishing`, required **`work_execution_id`** (the execution whose checkpoint holds the work, for the `Nirvana-Execution` trailer) and **`branch`** (the target PR branch).
  - Control messages while running: `steer` (`{"type":"steer","message":"..."}`) and `abort` (`{"type":"abort"}`).
- **Agent to parent (stdout):** One normalized `AgentEvent` JSON object per line (`status`, `message`, `tool_call`, `tool_result`, `usage`, `question`, `result`).
- **Session persistence contract:** When an external executable emits `status: "session_started"` with `session_id`, it must create durable session files under `session_dir` and update them on genuine progress (`message`, `tool_call`, `tool_result`, `question`, `result`) so session-file hang detection and checkpoint transcript archiving observe real files. A script modeling an unsaved session omits creating files under `session_dir`. On `mode: "resume"`, the executable must load persisted session state for `session_id` from `session_dir` and emit `result` with `outcome: "error"` if those session files are missing, proving transcript restore across daemon restarts and cross-worker continuations.
- **Multi-question ordering and rendering:** `AgentEvent.question` carries one `question_id` (the single harness request ID passed back as `AgentReply.question_id` on continuation) and an ordered `questions[]` array of `QuestionItem` (`{ text, options? }`). `workspaced` formats `questions[]` in order into `QuestionInput.text`, separating questions with a single unindented blank line. Within each question, continuation lines inside multiline `text` (including blank lines) and continuation lines inside multiline option strings are indented by two spaces (`  `), and each option starts at column 0 with `- `, so question and option boundaries remain unambiguous across `job_finished` and `comment_list`.
- **Verification scope split:** Offline black-box tests using `NIRVANA_AGENT_BIN` verify harness selection, lossless `workspace.bundle` completeness and exact-hash replay on takeover (including across `jj` and `worktree` workspace drivers), `workspaced`'s clean-workspace and deletion guards (refusing uncommitted leftovers, unresolved conflicts, or publisher-introduced deletions), `Nirvana-Execution` trailer verification, commit-body final message recovery (including messages containing `---`), competing-push merge and conflict resolution without re-uploading the checkpoint, returned `PullRequest` validation, hang/crash/restart supervision, and reply ID plumbing. The publishing agent's harness tool policy (native read-only tools plus the worker's internal VC extension or MCP server including conflict resolution, with zero Bash, shell, or general file-editing access on start or resume) is an adapter property verified against real harnesses in the separate live integration suite (`mise run test:integration`), which also refreshes the normalized recordings replayed offline.

## 9. Process launch and configuration contract

Both binaries accept isolated configuration through environment variables so multiple instances run concurrently on loopback ports with independent directories. No test-only RPC endpoints or clock-override hooks exist.

### 9.1 `nirvanad` environment variables

Per [docs/design/v0.md](v0.md) section 2 and section 6, there is one control-plane implementation (no second runtime). In local and black-box test runs, `NIRVANAD_BIN` launches that single control plane on its local runtime with isolated persistent storage rooted at `NIRVANA_DATA_DIR`.

| Variable                             | Required | Production default | Purpose                                                                                                                   |
| ------------------------------------ | -------- | ------------------ | ------------------------------------------------------------------------------------------------------------------------- |
| `NIRVANA_LISTEN_ADDR`                | No       | `127.0.0.1:8787`   | Bind address (`host:port`; port `0` binds an ephemeral port and logs the bound URL)                                       |
| `NIRVANA_ADMIN_TOKEN`                | Yes      | None               | Bearer token accepted for admin `/rpc` calls                                                                              |
| `NIRVANA_DATA_DIR`                   | Yes      | None               | Isolated storage directory for local runtime persistent state and local R2 storage                                        |
| `NIRVANA_LEASE_TTL_SECONDS`          | No       | `30`               | Lease duration (`v0.md` deployment setting; returned in `lease_acquire`)                                                  |
| `NIRVANA_NOTIFY_LIMIT`               | No       | `1`                | Max `job_available` notifications (`N`, `v0.md` deployment setting)                                                       |
| `NIRVANA_NOTIFY_INTERVAL_SECONDS`    | No       | `5`                | Notification window (`M`, `v0.md` deployment setting; returned in `lease_acquire`)                                        |
| `NIRVANA_CHECKPOINT_URL_TTL_SECONDS` | No       | `900`              | Lifetime in seconds of presigned object-storage `PUT`/`GET` URLs issued in `lease_acquire` and refreshed on `lease_renew` |

### 9.2 `workspaced` environment variables

Production `workspaced` uses the configurable initial retry delay (`NIRVANA_RETRY_DELAY_MS`, default `1000`, per [docs/design/v0.md](v0.md) section 5.4) and the fixed protocol timings specified in [docs/design/v0.md](v0.md) (`2s` call timeout, `30s` ping, `10s` pong timeout, `300s` periodic claim). The four timing variables marked **Test acceleration** below are overrides so black-box acceptance runs complete in seconds without fake clocks; production deployments leave them at their defaults.

| Variable                    | Required | Default       | Kind                | Description                                                                        |
| --------------------------- | -------- | ------------- | ------------------- | ---------------------------------------------------------------------------------- |
| `NIRVANA_CONTROL_URL`       | Yes      | None          | Production          | Base HTTP URL of `nirvanad` (WebSocket derives `ws://` or `wss://` + `/rpc`)       |
| `NIRVANA_WORKER_TOKEN`      | Yes      | None          | Production          | Worker Bearer token from `worker_add`                                              |
| `NIRVANA_DATA_DIR`          | Yes      | None          | Production          | Isolated directory for local worker state, bare mirrors, and workspaces            |
| `NIRVANA_VERSION`           | No       | Build version | Production          | Worker version string sent in `worker_subscribe`                                   |
| `NIRVANA_TAGS`              | Yes      | None          | Production          | JSON string matching `WorkerTags`                                                  |
| `NIRVANA_CAPACITY`          | No       | `5`           | Production          | Total slot count                                                                   |
| `NIRVANA_WORKSPACE_DRIVER`  | No       | `jj`          | Production          | `jj` or `worktree`                                                                 |
| `NIRVANA_RETRY_DELAY_MS`    | No       | `1000`        | Production          | Initial retry backoff (`v0.md` worker setting, default 1 second)                   |
| `HOME` / `USERPROFILE`      | No       | Inherited     | Production          | Isolated user home directory for Git, jj, and harness configuration                |
| `NIRVANA_FORGE_RPC_URL`     | No       | Unset         | Black-box test seam | Optional JSON-RPC endpoint implementing section 8.2                                |
| `NIRVANA_AGENT_BIN`         | No       | Unset         | Black-box test seam | Optional external agent executable implementing section 8.3                        |
| `NIRVANA_AGENT_CONFIG`      | No       | Unset         | Black-box test seam | Optional opaque configuration string passed to `NIRVANA_AGENT_BIN` via environment |
| `NIRVANA_HTTP_TIMEOUT_MS`   | No       | `2000`        | Test acceleration   | Per-attempt call timeout override                                                  |
| `NIRVANA_PING_INTERVAL_MS`  | No       | `30000`       | Test acceleration   | WebSocket Ping interval override                                                   |
| `NIRVANA_PONG_TIMEOUT_MS`   | No       | `10000`       | Test acceleration   | WebSocket Pong timeout override                                                    |
| `NIRVANA_CLAIM_INTERVAL_MS` | No       | `300000`      | Test acceleration   | Periodic `lease_acquire` interval override                                         |
