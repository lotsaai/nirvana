# @nirvana/workspace

Workspace drivers. See `docs/design/v0.md` section 5.13.

- `createWorkspaceDriver({ root, prefer? })`: uses the **jj driver** when jj >= 0.46 and git >= 2.42 are installed and
  `repoPath` is a bare mirror, and otherwise the **worktree driver**. `prefer` forces one of them.
- `reconstructWorkspace` rebuilds the handle of a `create` that was interrupted before its handle was saved.
- `run`, `runChecked` and `safeEnv` run a command with an allowlisted environment.

The tests run with an isolated `HOME`, and skip the jj suites with a warning when jj or git is missing or too old.

## Driver notes

`create`, `checkpoint` and `destroy`. A `Workspace` is plain JSON tagged with its `driver`, which the other two route on.

**Driver choice** (`createWorkspaceDriver`, package `@nirvana/workspace`):

- **jj (default).** One jj repo ("hub") per source repo, backed by the local bare mirror
  (`jj git init --git-repo`, under `<root>/.hub/<hash>`), and one _colocated_ jj workspace per execution
  (`jj workspace add --colocate`, named `exec-<execution-id>`). Each workspace is also a real git worktree of the
  mirror, so agents can use plain `git` (and git hooks run) inside it; git HEAD is attached to branch
  `nirvana-execution-<execution-id>`. The mirror gains `refs/jj/keep/*` and `refs/heads/nirvana-execution-*`: fine for a mirror, never point
  the driver at a developer checkout.
- **git worktree (fallback).** `git worktree add -b nirvana-execution-<execution-id>`. Used when jj is missing or older than
  0.46, git is older than 2.42, the repo is not a bare mirror, or `prefer: "worktree"` is passed. An explicit
  `prefer: "jj"` never falls back silently: it fails if jj cannot be used.
- Tested with **jj 0.48.0** and **git 2.47.3**. Minimums: jj 0.46 (`workspace add --colocate`), git 2.42
  (colocated add uses `git worktree add --orphan`). Versions are probed once per dispatcher.

**Configuration and identity.** Git and jj both run with the worker user's own configuration and identity, in
the drivers' own commands and in the commands an agent runs. The drivers set no identity and no config file of their
own. Tests run with an isolated `HOME`, so no test reads or writes the developer's configuration.

**Never lose agent work.** `destroy` without `discardChanges` throws, deleting nothing, unless everything is
safely reachable from a ref. Both drivers refuse for: uncommitted, staged, untracked, large or ignored files;
assume-unchanged/skip-worktree edits; a rebase/merge/cherry-pick/revert/am in progress (its state, including a
rebase autostash, lives in the worktree and dies with it); commits that only the worktree's HEAD reflog reaches;
and HEAD not on the branch. `deleteBranch` without `discardChanges` only deletes `nirvana-execution-<id>` when its tip is
reachable from another branch, tag or remote. Stashes live in the shared `refs/stash` and survive `destroy`, so
they never block it.

**`checkpoint`** (jj): jj-made commits do not move the bookmark, so after an execution ends the daemon calls
`checkpoint`, which fast-forwards `nirvana-execution-<id>` to the newest non-empty finalized commit below `@` (computed from
the workspace's base, never a literal `main`), and re-attaches git HEAD only when the branch already equals HEAD.
`destroy` runs it too. A no-op for git-worktree handles. After a bookmark change the driver checks the exported
git ref has the expected value instead of trusting jj's exit code.

**Precondition.** `destroy` and `checkpoint` require that no live execution process is running in the workspace;
the daemon kills the execution's process group first (section 5.9). Not enforced by the driver.

**Known limits (jj driver).** A base commit that no imported ref reaches (only in `FETCH_HEAD`, or only in refs jj
does not import such as `refs/pull/*`) fails `create` with a clear error; the worker daemon resolves bases to real
branch or tag commits in the mirror (below). Mirrors using the reftable ref backend are not supported by the jj driver (jj rejects
them at hub init, so `create` fails clearly); use the default files backend. A stash made on a detached commit can make a
non-discard `destroy` refuse; that is a safe false refusal (pass `discardChanges`). A bookmark with several targets
(git moved the branch while an export was blocked) makes `checkpoint` throw and non-discard `destroy` refuse until it is
resolved. A merge commit made with jj whose tree is the clean merge of its parents counts as empty, so checkpoint does
not publish it and a non-discard `destroy` refuses (safe false refusal; move the bookmark or pass `discardChanges`).
