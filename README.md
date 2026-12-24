# nirvana

nirvana runs coding jobs on machines the owner controls, with existing coding agents (Claude Code and Pi). An admin creates
a job, a worker claims it, runs an agent on it in a workspace of its own, and publishes the outcome as a pull request.

The design is [docs/design/v0.md](docs/design/v0.md).

| Package                                                | Contents                                                    |
| ------------------------------------------------------ | ----------------------------------------------------------- |
| `packages/nirvanad`                                    | The control plane, on Cloudflare: jobs, leases, checkpoints |
| [`packages/workspaced`](packages/workspaced/README.md) | The daemon on each worker machine                           |
| [`packages/agents`](packages/agents/README.md)         | The adapters for Claude Code and Pi                         |
| [`packages/workspace`](packages/workspace/README.md)   | The workspace drivers, jj and git worktree                  |
| `packages/cli`                                         | `nirvana`, the admin's command                              |

## Running it

A worker requires Linux, Bun, git, and jj >= 0.46 for the default workspace driver. Its user is signed in to the agents, and
to the forge with `gh` (GitHub) or `gt` (Gitea).

```sh
bun install

# 1. the control plane in Cloudflare's local runtime, on 127.0.0.1:7878
bun run nirvanad --var ADMIN_TOKEN:<admin token>

# 2. register a worker: prints its token once
export NIRVANA_ADMIN_TOKEN=<admin token>     # NIRVANA_URL defaults to http://127.0.0.1:7878
bun run nirvana worker add --host "$(hostname)"

# 3. the worker
NIRVANA_WORKER_TOKEN=<worker token> bun run workspaced

# 4. a job, and what became of it
bun run nirvana job create --title T --prompt "..." --repo git@github.com:owner/repo.git --base-ref main
bun run nirvana job get <job-id>
bun run nirvana transcript <job-id>
bun run nirvana questions                    # answer one with: nirvana job reply <job-id> --text "..."
```

## Deploying the control plane

`bun run --cwd packages/nirvanad deploy` deploys to the `smoke` environment, runs the smoke test against it, and deploys the
version that receives traffic only if the test has passed. It needs `NIRVANA_SMOKE_URL` and `NIRVANA_SMOKE_ADMIN_TOKEN`. Both
environments need their R2 bucket (`wrangler.jsonc`) and the secret `ADMIN_TOKEN`.

## Development

Activate mise in your shell (`mise activate`) or prefix commands with `mise exec --`, otherwise the installed tools are not on PATH.

```sh
mise install              # bun, jj, hk, pkl, betterleaks, pinned in mise.toml and mise.lock
bun install
hk install --mise         # git hooks: fix on commit, check on push
mise run check            # oxfmt, oxlint, tsc, betterleaks, pkl (hk check --all)
mise run verify           # check + bun test + v0 design verification and strict application replay
mise run test:design      # v0 design verification and application replay; add "design" for design only
bun test                  # offline, whole jobs included; suites skip with a warning without git or jj
bun run test:integration  # the real Claude and Pi, costs money (see packages/agents/README.md)
```
