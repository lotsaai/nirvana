# nirvana

nirvana runs coding jobs on machines the owner controls, with existing coding agents (Claude Code and Pi). An admin creates
a job, a worker claims it, runs an agent on it in a workspace of its own, and publishes the outcome as a pull request.

The design is [docs/design/v0.md](docs/design/v0.md).

| Package                                              | Contents                                                |
| ---------------------------------------------------- | ------------------------------------------------------- |
| `packages/control-plane`                             | All decisions of the control plane, as a library        |
| `packages/worker`                                    | All decisions of a worker, as a library                 |
| `packages/runtime`                                   | The environment, clock, server and sockets of a process |
| `packages/local-execution`                           | Agents, workspaces and files on the worker machine      |
| `packages/cloudflare`                                | Cloudflare Worker, Durable Object, SQLite and R2        |
| `packages/nirvanad`                                  | Launcher for the local Cloudflare runtime               |
| `packages/workspaced`                                | The daemon on each worker machine                       |
| [`packages/agents`](packages/agents/README.md)       | The adapters for Claude Code and Pi                     |
| [`packages/workspace`](packages/workspace/README.md) | The workspace drivers, jj and git worktree              |
| `packages/cli`                                       | `nirvana`, the admin's command                          |

## Running it

Install Bun, Git and jj. Set `NIRVANA_WORKSPACE_DRIVER=worktree` to use Git alone.
On Windows, use a short `NIRVANA_DATA_DIR` for jj workspaces: jj's nested operation files can exceed the Windows
path limit. If that limit applies and you cannot shorten the path, use the worktree driver.
Sign in to the agents you advertise. Configure Git credentials separately for fetch and push.
Set `NIRVANA_GITHUB_TOKEN` for GitHub. For GitHub Enterprise, also set `NIRVANA_GITHUB_URL` to its HTTPS origin.
For Gitea, set `NIRVANA_GITEA_URL` to the installation URL and set `NIRVANA_GITEA_TOKEN`.
If the server uses custom draft prefixes, set `NIRVANA_GITEA_DRAFT_PREFIXES` to its comma-separated list.

```sh
bun install

# Start the control plane in one terminal. Supply NIRVANA_ADMIN_TOKEN in the admin terminals only.
NIRVANA_DATA_DIR="$PWD/.data/control" bun run nirvanad

# In a second terminal, register the worker. Save its token now.
export NIRVANA_CONTROL_URL=http://127.0.0.1:8787
bun run nirvana worker_add "$(hostname)"

# In the worker terminal, set NIRVANA_CONTROL_URL and NIRVANA_WORKER_TOKEN.
export NIRVANA_TAGS='{"agents":["pi"],"os":"linux","arch":"x64","type":"host"}'
NIRVANA_DATA_DIR="$PWD/.data/worker" bun run workspaced

# In the admin terminal, submit a JobCreateParams file and inspect the result.
bun run nirvana job_create job.json
bun run nirvana job_get <job-id>
bun run nirvana question_list
bun run nirvana question_reply <job-id> "Your answer"
bun run nirvana --help
```

Keep both data directories across restarts. The worker stores pending reports and process identities in `worker.db`.
See [the wire contract](docs/design/wire-v0.md) for job fields and settings.

## Deploying the control plane

Create the two R2 buckets named in `packages/cloudflare/wrangler.json`. Configure each Worker with
`NIRVANA_ADMIN_TOKEN`, `R2_ACCOUNT_ID`, `R2_ACCESS_KEY_ID` and `R2_SECRET_ACCESS_KEY` as Wrangler secrets.
Scope each R2 key to its own bucket. Never share the production admin token with the smoke Worker.

Set `NIRVANA_SMOKE_URL` to the smoke Worker's HTTPS origin and `NIRVANA_SMOKE_ADMIN_TOKEN` to its admin token.
Run `bun run --cwd packages/cloudflare deploy`. It deploys the smoke Worker first and checks its release ID.
Two local workers then ask and answer a question through that deployment. Production deploys only after the check passes.

## Development

Activate mise in your shell (`mise activate`) or prefix commands with `mise exec --`, otherwise the installed tools are not on PATH.
The archive tests require GNU tar. On macOS, run `brew install gnu-tar` to put `gtar` on PATH. On Windows, put the
`usr/bin` directory from Git for Windows on PATH so the tests can find GNU tar alongside the system's BSD tar.

```sh
mise install              # bun, jj, hk, pkl, betterleaks and Quint, pinned in mise.toml and mise.lock
bun install
hk install --mise         # git hooks: fix on commit, check on push
mise run verify           # everything below except test:integration. It takes no filter
mise run check            # oxfmt, oxlint, bun check, betterleaks, pkl (hk check --all)
mise run test             # workflows, wire, libraries, real adapters and daemon smoke tests
bun test verification     # deterministic workflows and Quint Connect replays
bun test verification/tests/quint-  # only the model replays
mise run quint:tlc all    # the Quint models: typechecks, tests, and every state with TLC
mise run test:integration # billed: real Claude Code and Pi on OpenRouter (see packages/agents/README.md)
```

Quint Connect generates traces with seed `42` and replays them against the control plane and worker libraries.
Each driver compares the model with observed results after each step. A mismatch reports the trace, step, action,
and expected and actual values. These schedules sample the implementation. TLC checks the models separately.
