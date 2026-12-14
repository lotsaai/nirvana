# @nirvana/workspace

Workspace drivers. See `docs/design/v0.md` section 7.

- `createWorkspaceDriver({ root, prefer? })`: the default. Uses the **jj driver** when jj >= 0.46 and git >= 2.42 are
  installed and `repoPath` is a bare mirror; otherwise the **git-worktree driver**. `prefer: "worktree"` forces the
  fallback; `prefer: "jj"` fails instead of falling back. Handles carry `driver`, so `destroy`/`checkpoint`/`exec`
  go to the driver that created them.
- `createJjDriver`: one hub jj repo per mirror (`<root>/.hub/<hash>`), one colocated jj workspace per task
  (`task-<taskId>`), also a real git worktree on `agent/<taskId>`. Agents may use plain git inside it.
- `createWorktreeDriver`: `git worktree add -b agent/<taskId>`; works with any local repo.

Tested with jj 0.48.0 and git 2.47.3. Minimums: jj 0.46, git 2.42. The tests isolate git and jj config (HOME, a
driver-owned empty `JJ_CONFIG`, fixed identity) and skip the jj suites with a warning when jj/git is missing or too old.

`destroy` without `discardChanges` refuses (throws, deletes nothing) on: uncommitted/staged/untracked/ignored files,
assume-unchanged or skip-worktree edits, a git operation in progress, commits only reachable from the HEAD reflog, HEAD
not on the branch (jj: commits below `@` not on the branch), and, with `deleteBranch`, a branch tip no other ref holds.
It requires that no live session process is running in the workspace (the daemon kills the session's process group
first). `checkpoint` publishes jj-made commits to the branch; call it after a session ends.

Ignored files such as `node_modules` make a non-discard `destroy` refuse in both drivers. The daemon (`@nirvana/workspaced`)
deletes allowlisted ignored build output first and then calls the strict `destroy`; see `docs/design/v0.md` section 7.

`jjHubPath` and `reconstructWorkspace` let a caller find a hub and rebuild a handle without a saved one (the driver derives
its hub path through the same function); `withRepoLock` is the per-repository mutex `destroy({ deleteBranch })` takes.

## Deferred from review

Findings from the GPT review of the worktree driver that belong to the daemon milestone (M3), not this package:

- **Generation ID**: persist a generation ID in worker-owned state so a stale serialized handle cannot `destroy` or `exec` in a replacement workspace with the same path and branch.
- **Cross-process lifecycle lock**: validate the generation and serialize create/destroy/exec across processes under one lock.
- **Operation journal**: journal create/destroy before invoking Git and reconcile on retry, so an interrupted create (orphan branch or complete worktree with no saved handle) does not block retries.

Also not addressed here: the worktree driver is not an isolation boundary for untrusted code (same user, shared Git metadata); use it for trusted workloads only. Quiescing the session before `destroy` is the caller's job.

Also deferred (both drivers): lifecycle git inherits the worker's git config, hooks and filters, and `destroy` runs a repo-wide `git worktree prune`. Revisit with container/VM drivers.

`destroy` without `discardChanges` also refuses worktrees with tracked files marked assume-unchanged or skip-worktree (git status cannot see edits to them). `exec`/`run` on timeout: `timedOut` is authoritative; `code` can be 0 if a process outside the group kept the pipes open.
