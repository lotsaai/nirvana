# @nirvana/workspace

Workspace drivers. See `docs/design/v0.md` section 5.13.

- `createWorkspaceDriver({ root, prefer? })`: the default. Uses the **jj driver** when jj >= 0.46 and git >= 2.42 are
  installed and `repoPath` is a bare mirror; otherwise the **git-worktree driver**. `prefer: "worktree"` forces the
  fallback; `prefer: "jj"` fails instead of falling back. Handles carry `driver`, so `destroy`/`checkpoint`/`exec`
  go to the driver that created them.
- `createJjDriver`: one hub jj repo per mirror (`<root>/.hub/<hash>`), one colocated jj workspace per task
  (`task-<taskId>`), also a real git worktree on `agent/<taskId>`. Agents may use plain git inside it.
- `createWorktreeDriver`: `git worktree add -b agent/<taskId>`; works with any local repo.

Tested with jj 0.48.0 and git 2.47.3. Minimums: jj 0.46, git 2.42. The tests run with an isolated `HOME` that holds a
test jj identity, and skip the jj suites with a warning when jj/git is missing or too old.

`destroy` without `discardChanges` refuses (throws, deletes nothing) on: uncommitted/staged/untracked/ignored files,
assume-unchanged or skip-worktree edits, a git operation in progress, commits only reachable from the HEAD reflog, HEAD
not on the branch (jj: commits below `@` not on the branch), and, with `deleteBranch`, a branch tip no other ref holds.
It requires that no live session process is running in the workspace (the daemon kills the session's process group
first). `checkpoint` publishes jj-made commits to the branch; call it after a session ends.

Ignored files such as `node_modules` make a non-discard `destroy` refuse in both drivers. The daemon (`@nirvana/workspaced`)
deletes allowlisted ignored build output first and then calls the strict `destroy`; see the `@nirvana/workspaced` README.

`jjHubPath` and `reconstructWorkspace` let a caller find a hub and rebuild a handle without a saved one (the driver derives
its hub path through the same function); `withRepoLock` is the per-repository mutex `destroy({ deleteBranch })` takes.

## Deferred from review

Findings from the GPT review of the worktree driver that belong to the daemon milestone (M3), not this package:

- **Generation ID**: persist a generation ID in worker-owned state so a stale serialized handle cannot `destroy` or `exec` in a replacement workspace with the same path and branch.
- **Cross-process lifecycle lock**: validate the generation and serialize create/destroy/exec across processes under one lock.
- **Operation journal**: journal create/destroy before invoking Git and reconcile on retry, so an interrupted create (orphan branch or complete worktree with no saved handle) does not block retries.

Also not addressed here: the worktree driver is not an isolation boundary for untrusted code (same user, shared Git metadata); use it for trusted workloads only. Quiescing the session before `destroy` is the caller's job.

Also deferred (both drivers): lifecycle git inherits the worker's git config, hooks and filters. Revisit with the microVM sandbox driver.

`destroy` without `discardChanges` also refuses worktrees with tracked files marked assume-unchanged or skip-worktree (git status cannot see edits to them). `exec`/`run` on timeout: `timedOut` is authoritative; `code` can be 0 if a process outside the group kept the pipes open.

## Driver notes

`create(task) → Workspace`, `destroy(ws)`, `checkpoint(ws)`, `exec`. `Workspace` is plain JSON tagged with its
`driver`; `destroy`/`checkpoint`/`exec` route on it.

**Driver choice** (`createWorkspaceDriver`, package `@nirvana/workspace`):

- **jj (default).** One jj repo ("hub") per source repo, backed by the local bare mirror
  (`jj git init --git-repo`, under `<root>/.hub/<hash>`), and one _colocated_ jj workspace per execution
  (`jj workspace add --colocate`, named `exec-<execution-id>`). Each workspace is also a real git worktree of the
  mirror, so agents can use plain `git` (and git hooks run) inside it; git HEAD is attached to branch
  `agent/<execution-id>`. The mirror gains `refs/jj/keep/*` and `refs/heads/agent/*`: fine for a mirror, never point
  the driver at a developer checkout.
- **git worktree (fallback).** `git worktree add -b agent/<execution-id>`. Used when jj is missing or older than
  0.46, git is older than 2.42, the repo is not a bare mirror, or `prefer: "worktree"` is passed. An explicit
  `prefer: "jj"` never falls back silently: it fails if jj cannot be used.
- Tested with **jj 0.48.0** and **git 2.47.3**. Minimums: jj 0.46 (`workspace add --colocate`), git 2.42
  (colocated add uses `git worktree add --orphan`). Versions are probed once per dispatcher.

**Configuration and identity.** **[D]** Git and jj both run with the worker user's own configuration and identity, in
the drivers' own commands and in the commands an agent runs. The drivers set no identity and no config file of their
own. Tests run with an isolated `HOME`, so no test reads or writes the developer's configuration.

**Never lose agent work.** `destroy` without `discardChanges` throws, deleting nothing, unless everything is
safely reachable from a ref. Both drivers refuse for: uncommitted, staged, untracked, large or ignored files;
assume-unchanged/skip-worktree edits; a rebase/merge/cherry-pick/revert/am in progress (its state, including a
rebase autostash, lives in the worktree and dies with it); commits that only the worktree's HEAD reflog reaches;
and HEAD not on the branch. `deleteBranch` without `discardChanges` only deletes `agent/<id>` when its tip is
reachable from another branch, tag or remote. Stashes live in the shared `refs/stash` and survive `destroy`, so
they never block it.

**`checkpoint`** (jj): jj-made commits do not move the bookmark, so after an execution ends the daemon calls
`checkpoint`, which fast-forwards `agent/<id>` to the newest non-empty finalized commit below `@` (computed from
the workspace's base, never a literal `main`), and re-attaches git HEAD only when the branch already equals HEAD.
`destroy` runs it too. A no-op for git-worktree handles. After a bookmark change the driver checks the exported
git ref has the expected value instead of trusting jj's exit code.

**Precondition.** `destroy` and `checkpoint` require that no live execution process is running in the workspace;
the daemon kills the execution's process group first (section 5.9). Not enforced by the driver.

**Known limits (jj driver).** A base commit that no imported ref reaches (only in `FETCH_HEAD`, or only in refs jj
does not import such as `refs/pull/*`) fails `create` with a clear error; the worker daemon resolves bases to real
branch or tag commits in the mirror (below). Mirrors using the reftable ref backend are not supported by the jj driver (jj rejects
them at hub init, so `create` fails clearly); use the default files backend. A stash made on a detached commit can make a
non-discard `destroy` refuse; that is a safe false refusal (pass `discardChanges`). A task bookmark with several targets
(git moved the branch while an export was blocked) makes `checkpoint` throw and non-discard `destroy` refuse until it is
resolved. A merge commit made with jj whose tree is the clean merge of its parents counts as empty, so checkpoint does
not publish it and a non-discard `destroy` refuses (safe false refusal; move the bookmark or pass `discardChanges`).
