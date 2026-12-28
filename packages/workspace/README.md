# @nirvana/workspace

Workspace drivers. See `docs/design/v0.md` section 5.13.

- `createWorkspaceDriver({ root, prefer? })`: uses the **jj driver** when jj >= 0.46 and git >= 2.42 are installed and
  `repoPath` is a bare mirror that jj can read, and otherwise the **worktree driver**. `prefer` forces one of them.
- `reconstructWorkspace` rebuilds the handle of a `create` that was interrupted before its handle was saved.
- `run`, `runChecked` and `safeEnv` run a command with an allowlisted environment, to its end and with its whole output.
- `createVersionControl(ws)` is what the publishing agent has instead of a shell: status, diff, log, commit, merge and
  the resolution of conflicts, with jj in a jj workspace and git in a worktree. It cannot push, and it deletes a file only
  where one side of a merge has deleted it.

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
  0.46, git is older than 2.42, the repo is not a bare mirror, it has SHA-256 objects or the reftable ref backend, or
  `prefer: "worktree"` is passed. An explicit
  `prefer: "jj"` never falls back silently: it fails if jj cannot be used.
- Tested with **jj 0.48.0** and **git 2.47.3**. Minimums: jj 0.46 (`workspace add --colocate`), git 2.42
  (colocated add uses `git worktree add --orphan`). Versions are probed once per dispatcher.

**Configuration and identity.** Git and jj both run with the worker user's own configuration and identity, in
the drivers' own commands and in the commands an agent runs. The drivers set no identity and no config file of their
own. Tests run with an isolated `HOME`, so no test reads or writes the developer's configuration.

**`destroy(ws)` always discards the workspace and its private branch.** Push any work you need to keep first.
Both drivers remove uncommitted, untracked and ignored files. You can repeat cleanup after an interruption.

**`checkpoint`** (jj): jj-made commits do not move the bookmark, so after an execution ends the daemon calls
`checkpoint`, which fast-forwards `nirvana-execution-<id>` to the newest non-empty finalized commit below `@` (computed from
the workspace's base, never a literal `main`), and re-attaches git HEAD only when the branch already equals HEAD.
The worktree driver needs no checkpoint. After a bookmark change the jj driver checks the exported
ref instead of trusting jj's exit code.

**Precondition.** `destroy` and `checkpoint` require that no live execution process is running in the workspace;
the daemon kills the execution's process group first (section 5.9). Not enforced by the driver.

**Any commit in the mirror can be the base**, also one that no branch or tag reaches: `create` makes the workspace's own
branch first, so that jj can import it.

**Known limits (jj driver).** jj cannot read a mirror with SHA-256 objects or the reftable ref backend, so an explicit
`prefer: "jj"` fails for one. A conflicted bookmark makes `checkpoint` throw until it is resolved.
A merge commit whose tree is the clean merge of its parents counts as empty, so `checkpoint` does not publish
it. `createVersionControl` moves the bookmark itself.
