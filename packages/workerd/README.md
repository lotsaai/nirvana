# @nirvana/workerd

The worker daemon (design `docs/design/v0.md`, sections 3 and 7). So far it holds the workspace side only:

- `createWorkspaceManager({ dataDir })`: `create` (mirror, fetch, resolve the base to a commit id, driver `create`;
  `recover: true` first removes what a create that died before saving its handle left), `checkpoint`, and `cleanup`
  (the only way a workspace is removed; state must be `closed` or `interrupted`).
- `ensureMirror`, `fetchMirror`, `resolveBase`: the daemon-owned bare mirror and base-ref resolution.
- `quiesceGroup`, `liveGroupMembers`: SIGKILL a session's process group and wait until nothing live is left (Linux).
- `createRedactor`: replaces secrets in nested payloads; the future `enqueue` boundary applies it to every event.

Tests need real git (and jj for the jj driver) and skip with a warning without them. They are offline: upstreams are
local bare repositories and nothing is pushed anywhere.
