# nirvana

nirvana runs coding jobs on machines the owner controls, with existing coding agents (Claude Code and Pi). An admin creates
a job, a worker claims it, runs an agent on it in a workspace of its own, and publishes the outcome as a pull request.

The design is [docs/design/v0.md](docs/design/v0.md).

| Package                                                | Contents                                                    |
| ------------------------------------------------------ | ----------------------------------------------------------- |
| `packages/control-plane`                               | All decisions of the control plane, as a library            |
| `packages/worker`                                      | All decisions of a worker, as a library                     |
| `packages/runtime`                                     | The environment, clock, server and sockets of a process     |
| `packages/local-execution`                             | Agents, workspaces and files on the worker machine          |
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
bun run nirvana questions                    # answer one with: nirvana job reply <job-id> --text "..."
```

## Deploying the control plane

`bun run --cwd packages/nirvanad deploy` deploys the mode `smoke`, a Worker of its own, runs the smoke test against it, and deploys the
version that receives traffic only if the test has passed. It needs `NIRVANA_SMOKE_URL` and `NIRVANA_SMOKE_ADMIN_TOKEN`. Both
Workers need their R2 bucket (`packages/nirvanad/wrangler.jsonc`) and the secret `ADMIN_TOKEN`.

## Development

Activate mise in your shell (`mise activate`) or prefix commands with `mise exec --`, otherwise the installed tools are not on PATH.

```sh
mise install              # bun, jj, hk, pkl, betterleaks, pinned in mise.toml and mise.lock
bun install
hk install --mise         # git hooks: fix on commit, check on push
mise run verify           # everything below except test:integration. It takes no filter
mise run check            # oxfmt, oxlint, bun check, betterleaks, pkl (hk check --all)
mise run test             # workflows, wire, libraries, real adapters and daemon smoke tests
bun test verification     # deterministic workflows only
mise run quint:tlc all    # the Quint models: typechecks, tests, and every state with TLC
mise run test:integration # billed: real Claude Code and Pi on OpenRouter (see packages/agents/README.md)
```
