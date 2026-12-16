# nirvana

A control plane (`nirvanad`) and a workspace provider that drive existing coding agents (through the Claude Agent SDK and
the Pi SDK) on machines the owner controls. State is kept in SQLite and managed with Drizzle.

Status: early design. See [docs/design/v0.md](docs/design/v0.md).

## Running it

Requires Bun, git and (for the default workspace driver) jj >= 0.46. Linux only. Everything is configured through the
environment; each process prints nothing secret.

```sh
bun install

# 1. the control plane, `nirvanad` (listens on 127.0.0.1:7878, control.db in NIRVANA_DATA_DIR, default ./.data)
NIRVANA_ADMIN_TOKEN=<secret> bun run nirvanad

# 2. register a worker; the CLI prints its token once
export NIRVANA_ADMIN_TOKEN=<secret>            # NIRVANA_URL defaults to ws://127.0.0.1:7878/ws
bun run nirvana worker add --runner claude --runner pi

# 3. the worker daemon, `workspaced` (one per data directory; its data lives in $NIRVANA_DATA_DIR/worker-<name>)
NIRVANA_WORKER_NAME=w1 NIRVANA_WORKER_TOKEN=<token from step 2> NIRVANA_WORKER_RUNNERS=claude,pi \
  NIRVANA_CREDENTIAL_ENV=CLAUDE_CODE_OAUTH_TOKEN bun run workspaced

# 4. a task, and its transcript
bun run nirvana task create --title T --prompt "..." --repo /path/to/repo.git --base-ref main
bun run nirvana transcript <task-id> [--follow]
bun run nirvana task get <task-id>
```

The agent's output is the branch `agent/<task-id>` in the daemon's mirror of the repository
(`$NIRVANA_DATA_DIR/worker-<name>/mirrors/`). Nothing is pushed anywhere. Workspaces are kept after every outcome; once a
task's session is finished, remove its workspace (the branch stays) with

```sh
NIRVANA_WORKER_NAME=w1 bun run workspaced cleanup <task-id>    # same NIRVANA_DATA_DIR as the daemon
```

It refuses a task whose session is still running or not yet settled, and an unknown task. See
[packages/workspaced/README.md](packages/workspaced/README.md) for the daemon's variables.

`bun run demo` runs all of this offline in a few seconds: `nirvanad` and `workspaced` on temp directories with a fake
agent that commits a file, a task created through the CLI, then the transcript and the resulting branch, and everything
is stopped and removed.

## Development

Activate mise in your shell (`mise activate`) or prefix commands with `mise exec --`, otherwise the installed tools are not on PATH.

```sh
mise install              # bun, jj, hk, pkl, betterleaks, pinned in mise.toml and mise.lock
bun install
hk install --mise         # git hooks: fix on commit, check on push
mise run check            # oxfmt, oxlint, tsc, betterleaks, pkl (hk check --all)
mise run verify           # check + bun test
mise run clean            # remove build and test artifacts from this checkout (see below), then `bun install` again
bun test                  # offline, includes the end-to-end test; suites skip with a warning without git/jj
bun run test:m3           # the M3 check (daemon SIGKILLed three times mid-stream) 20 times in a row
bun run test:integration  # opt-in, real Claude and Pi, costs money (see packages/agents/README.md)
```

`test:integration` runs the agent adapter tests and the end-to-end flow with the real agents
(`packages/workspaced/test/e2e.integration.test.ts`; Claude needs `CLAUDE_CODE_OAUTH_TOKEN` or a `claude` login, Pi needs
`~/.pi/agent/auth.json`; a runner without credentials is skipped with a warning there).

`mise run clean` removes the build and test artifacts in the checkout it runs in, and nothing outside it (not `/tmp`, not
`~/.claude`, `~/.pi` or `~/.cache`, not another checkout). It prints one line per removed path and nothing when there is
nothing to remove. It removes, at any depth, every `node_modules`, `dist`, `coverage`, `_apalache-out`, `.quint`, `.lake`
and `with space-*` directory (the last is left by `packages/db/test/path.test.ts` if it is interrupted), `verification/**/tmp`
(left by `quint verify`), and `*.tsbuildinfo`, `*.db`, `*.db-wal` and `*.db-shm` files. A `packages/` directory that this run
empties goes too. It never touches tracked files, `.git`, `.env*`, `.data/` (the control plane's runtime state) or
untracked source. Run `bun install` afterwards: `node_modules` is gone.
