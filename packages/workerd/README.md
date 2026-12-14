# @nirvana/workerd

The worker daemon (design `docs/design/v0.md`, sections 3 and 7). So far it holds the workspace side only:

- `createWorkspaceManager({ dataDir })`: `create` (mirror, fetch, resolve the base to a commit id, driver `create`;
  `recover: true` first removes what a create that died before saving its handle left), `checkpoint`, and `cleanup`
  (the only way a workspace is removed; state must be `closed` or `interrupted`, and the session's process group must have
  no live member: cleanup never sends a signal).
- `ensureMirror`, `fetchMirror`, `resolveBase`: the daemon-owned bare mirror and base-ref resolution.
- `quiesceGroup`, `liveGroupMembers`: SIGKILL a session's process group and wait until nothing live is left (Linux). For
  the session runner, which knows the child's identity; cleanup only calls `liveGroupMembers`.
- `createRedactor`: replaces secrets in nested payloads; the `enqueue` boundary applies it to every event and result.

The transport side (worker.db, `src/schema.ts`; migration generated with `bun run db:generate`, never stacked):

- `loadConfig`: environment-only configuration (worker name, token, control-plane URL, data dir, slots, tags, runners,
  credential variable names for redaction).
- `createSessionStore`: the `sessions` table; `journalClaim` writes a claim reply (or an adopted lease) as `claimed`
  under UNIQUE(lease_id), so a duplicate reply reuses the row.
- `createOutbox`: `enqueue` is the only way a row enters the outbox: redact, bound (128 KiB per string leaf, 256 KiB per
  event, else `{truncated, bytes}`), assign seq, insert, in one transaction. `enqueueResult` also sets `terminal_seq` and
  the state `settled`; `ack` deletes rows and sets `acked_seq` together; `interrupt` drops the outbox.
- `createTail`: reads `events.jsonl` (one JSON object `{ts?, type, payload?}` per line) from `log_offset`, enqueues each
  complete line and advances `log_offset` in the same transaction; a partial last line waits.
- `createTransport`: reconnect loop, hello/hello_ok (the server's cursors are the truth), offer -> claim -> journal,
  adoption from `hello_ok.leases`, decline of a task with a retained local session, lease renewal, `session_open` before
  pumping, batches (100 events / 512 KiB, 500 in flight), the stall rule, terminal reconciliation. The supervisor (next PR)
  plugs in through `hooks.onSession` / `hooks.onInterrupt` and moves a session's state with `store.update` + `transport.kick`.

Tests need real git (and jj for the jj driver) and skip with a warning without them. They are offline: upstreams are
local bare repositories and nothing is pushed anywhere.
