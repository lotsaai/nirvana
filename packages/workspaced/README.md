# @nirvana/workspaced

The worker daemon, `workspaced` (design `docs/design/v0.md`, sections 5.9 and 5.13). So far it holds the workspace side only:

- `createWorkspaceManager({ checkoutsDir, worktreesDir })`: `create` (mirror, fetch, resolve the base to a commit id, driver `create`;
  `recover: true` first removes what a create that died before saving its handle left), `checkpoint`, and `cleanup`
  (the only way a workspace is removed; state must be `closed` or `interrupted`, and the session's process group must have
  no live member: cleanup never sends a signal).
- `ensureMirror`, `fetchMirror`, `resolveBase`: the daemon-owned bare mirror and base-ref resolution.
- `quiesceGroup`, `liveGroupMembers`: SIGKILL a session's process group and wait until nothing live is left (Linux). For
  the session runner, which knows the child's identity; cleanup only calls `liveGroupMembers`.
- `createRedactor`: replaces secrets in nested payloads; the `enqueue` boundary applies it to every event and result.

The transport side (worker.db, `src/schema.ts`; migrations generated with `bun run db:generate`):

- `loadConfig`: environment-only configuration (worker name, token, control plane URL, slots, tags, runners,
  credential variable names for redaction). Directories: state (worker.db, session logs) in the OS data directory from
  `env-paths` (`$XDG_DATA_HOME/nirvana` on Linux); bare mirrors in `~/nirvana/checkouts/<name>`; workspaces in
  `~/nirvana/worktrees`.
- `createSessionStore`: the `sessions` table; `journalClaim` writes a claim reply (or an adopted lease) as `claimed`
  under UNIQUE(lease_id), so a duplicate reply reuses the row.
- `createOutbox`: `enqueue` is the only way a row enters the outbox: redact, reject an event over 7 MiB (`bad_event`),
  insert under the event's UUID v7 id, in one transaction; rows keep emit order by
  insertion. `enqueueResult` also sets `result_queued` and the state `settled`; `ack` deletes exactly the named ids (the
  queued result among them closes the session); `interrupt` drops the outbox.
- `createTail`: reads `events.jsonl` (one JSON object `{id, ts?, type, payload?}` per line) from `log_offset`, enqueues
  each complete line with its id and advances `log_offset` in the same transaction; a partial last line waits.
- `createTransport`: reconnect loop, hello (each session's unacked ids) / hello_ok (`stored`: the ids the server has,
  deleted here), offer -> claim -> journal,
  adoption from `hello_ok.leases`, decline of a task with a retained local session, lease renewal, `session_open` before
  pumping, batches (100 events / 512 KiB, 500 in flight), the stall rule, terminal reconciliation. The supervisor plugs in
  through `hooks.onSession` / `hooks.onInterrupt` and moves a session's state with `store.update` + `transport.kick`.

The daemon (`bun run workspaced`; environment as in `loadConfig`; add the variable that holds the agent's credential, e.g.
`CLAUDE_CODE_OAUTH_TOKEN`, to `NIRVANA_CREDENTIAL_ENV` so the session child gets it):

- `createSupervisor`: claimed -> preparing (workspace) -> spawning -> running -> settled; the recovery table at start; the
  settle path (drain, result.json, quiesce the group, checkpoint, queue the result in one transaction); a lost lease
  kills the identified group.
- `session-child.ts <dir>`: one per session, detached. Publishes its identity by `link()`, appends `events.jsonl`,
  writes `result.json`; its environment is PATH, HOME and the credential variables, never the worker token. An adapter
  run that settles `waiting` becomes a `failed` result (answers are M4).
- `workspaced cleanup <task-id>` (`bun run workspaced cleanup <task-id>`): removes one finished task's workspace through
  `WorkspaceManager.cleanup` (checkpoint, allowlisted build output, strict destroy). It reads `NIRVANA_WORKER_NAME`
  (default: the host name), `HOME` and the state directory (the token is not needed) and exits 0 when the workspace is gone (also when it already was), 1 when
  it refuses (session not `closed`/`interrupted`, live process group, unknown task, uncommitted work or an ignored
  `.env` in the workspace), 2 on bad usage. Only that task's workspace is touched; the `agent/<task-id>` branch stays in
  the mirror.
- `NIRVANA_TEST_ADAPTER=<module>#<export>` runs a fake adapter in every child (tests only). `bun run test:m3` runs the M3
  check 20 times in a row (`bun packages/workspaced/test/repeat.ts <N> <file>` for another count).

`test/stack.ts` starts the control plane, a daemon and the CLI as subprocesses on a temp directory; the end-to-end test
(`e2e.test.ts`), the cleanup tests, `e2e.integration.test.ts` (real agents, `NIRVANA_INTEGRATION=1`) and `bun run demo`
(`test/demo.ts`) use it.

Tests need real git (and jj for the jj driver) and skip with a warning without them. They are offline: upstreams are
local bare repositories and nothing is pushed anywhere.

## Mirror, base ref, recovery and cleanup

**Owned by the worker daemon (`@nirvana/workspaced`).** The drivers never fetch; the daemon does, and keeps the
mirror and everything around it:

- _Mirror._ One bare mirror per source repository, `~/nirvana/checkouts/<worker>/<sha256(repo)[:16]>.git`, fetched with
  `git fetch --prune --no-tags origin` and the refspecs `+refs/heads/*:refs/heads/*`, `^refs/heads/agent`,
  `^refs/heads/agent/*`, `+refs/tags/*:refs/tags/*`. `agent` and `agent/*` are the daemon's own namespace and are never
  mirrored (an upstream branch named `agent` would make every `agent/<execution-id>` uncreatable, and prune must not touch
  the agents' branches); `refs/jj/*` is not matched either. The fetch holds the same per-repository in-process mutex as
  `destroy({ deleteBranch: true })`, so the two never interleave; one daemon process owns a mirror. Re-writing the refspecs (only when they differ) takes the
  same lock. A relative local repository path is made absolute before it is hashed and stored.
- _Base ref._ A task's base is resolved in the mirror to a commit id, and that id (not the name) is passed to the driver
  and stored as `baseSha`. A short name is looked up as `refs/heads/<n>` and `refs/tags/<n>` (two different commits is an
  error), a full `refs/heads/*` or `refs/tags/*` ref exactly, annotated tags are peeled to their commit, and a raw commit
  id must be full length, lowercase, a commit, and reachable from a branch or tag that is not an `agent` ref. Revision
  syntax (`main~1`, `@{u}`), `HEAD`, `FETCH_HEAD`, `refs/pull/*`, `refs/jj/*` and `agent` refs are rejected (shape check
  in `@nirvana/protocol`, then again on the expanded ref); the drivers would otherwise evaluate such expressions.
- _Partial create._ The daemon owns `~/nirvana/worktrees/<execution-id>`. A create that died before its handle was saved is recovered by
  unlocking a registration of that exact path that an interrupted `git worktree add` left locked, then destroying a handle
  rebuilt from the execution id (`reconstructWorkspace`, `jjHubPath`) with `discardChanges` and
  `deleteBranch`, deleting the directory if that destroy fails or leaves it, destroying again, then creating. Only valid
  before an agent has run in the workspace.
- _Quiescence._ Before a checkpoint, a destroy or a terminal result, the execution's process group is sent SIGKILL and
  polled until no live (non-zombie) process has that group id (Linux `/proc`); an unkillable group fails the execution and
  leaves the workspace alone. This is done by the execution runner when the child ends, where the process identity is
  known, not by cleanup.
- _Cleanup._ Workspaces are kept. Only a cancel deletes one (section 5.11). An explicit cleanup (`workspaced cleanup <execution-id>`), allowed only for executions that
  ended with a result or are `interrupted` and whose process group has no live member (cleanup never signals: it can run long after
  the execution ended, when a stored pgid may have been reused, so a live group just blocks it), runs `checkpoint`, deletes the ignored files under allowlisted
  directory names (`node_modules`, `dist`, `.next`, `target`, `.turbo`, `.cache`, at any depth) with `git clean -fdX` on
  literal paths (a glob pathspec would also delete the ignored `.jj/`), then runs the strict `destroy`. Any other ignored
  file (`.env`) or uncommitted work still blocks it, and the `agent/<execution-id>` branch stays in the mirror: it is the
  execution's output. A completed execution is published as a PR (section 5.10).
