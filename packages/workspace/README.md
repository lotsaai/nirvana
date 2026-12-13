# @nirvana/workspace

Workspace drivers (v0: git worktree per task on `agent/<taskId>`). See `docs/design/v0.md` section 7.

## Deferred from review

Findings from the GPT review of the worktree driver that belong to the daemon milestone (M3), not this package:

- **Generation ID**: persist a generation ID in worker-owned state so a stale serialized handle cannot `destroy` or `exec` in a replacement workspace with the same path and branch.
- **Cross-process lifecycle lock**: validate the generation and serialize create/destroy/exec across processes under one lock.
- **Operation journal**: journal create/destroy before invoking Git and reconcile on retry, so an interrupted create (orphan branch or complete worktree with no saved handle) does not block retries.

Also not addressed here: the worktree driver is not an isolation boundary for untrusted code (same user, shared Git metadata); use it for trusted workloads only. Quiescing the session before `destroy` is the caller's job.

Also deferred: lifecycle git inherits the worker's git config, hooks and filters, and `destroy` runs a repo-wide `git worktree prune`. Revisit with container/VM drivers.

`destroy` without `discardChanges` also refuses worktrees with tracked files marked assume-unchanged or skip-worktree (git status cannot see edits to them). `exec`/`run` on timeout: `timedOut` is authoritative; `code` can be 0 if a process outside the group kept the pipes open.
