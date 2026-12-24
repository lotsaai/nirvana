# @nirvana/workspaced

The worker daemon (`docs/design/v0.md`, sections 5.4 to 5.15). It claims jobs, runs an agent on each in a workspace of its
own, publishes the work as a PR and reports the result. Linux only.

## Configuration

The environment only. An error names the variable, never its value.

| Variable                     | Default                 | Meaning                                                                                           |
| ---------------------------- | ----------------------- | ------------------------------------------------------------------------------------------------- |
| `NIRVANA_WORKER_TOKEN`       | required                | From `nirvana worker add`                                                                         |
| `NIRVANA_URL`                | `http://127.0.0.1:7878` | The control plane                                                                                 |
| `NIRVANA_WORKER_NAME`        | the host name           | Names the state directory; set it to run several workers on one machine                           |
| `NIRVANA_WORKER_CAPACITY`    | `1`                     | Number of slots                                                                                   |
| `NIRVANA_WORKER_AGENTS`      | `claude,pi`             | The agents this worker has                                                                        |
| `NIRVANA_WORKER_TYPE`        | `host`                  | `host`, `sandbox` or `cloudsandbox`                                                               |
| `NIRVANA_WORKER_ROLE`        | `neutral`               | `heavy`, `neutral` or `light`                                                                     |
| `NIRVANA_WORKER_GPU`         | none                    | The `gpu` tag                                                                                     |
| `NIRVANA_REQUEST_BODY_LIMIT` | `100000000`             | Largest request the control plane accepts, in bytes. A larger checkpoint is sent without its diff |
| `NIRVANA_RETRY_DELAY`        | `1`                     | Seconds before the first retry                                                                    |
| `NIRVANA_CREDENTIAL_ENV`     | none                    | Names of variables that the agents need to sign in, e.g. `CLAUDE_CODE_OAUTH_TOKEN`                |

An agent gets an allowlisted environment and these credentials, never the worker's token.

| Directory                              | Contents                                              |
| -------------------------------------- | ----------------------------------------------------- |
| `$XDG_DATA_HOME/nirvana/worker-<name>` | `worker.db`, and the files of the running agents      |
| `~/nirvana/checkouts/<name>`           | One bare mirror per repository                        |
| `~/nirvana/worktrees`                  | One workspace per job execution, deleted when it ends |

## Code

`src/daemon.ts` connects the features. A feature is used only through its folder, never through a file in it.

| Feature         | Does                                                                                    |
| --------------- | --------------------------------------------------------------------------------------- |
| `record`        | `worker.db`: job executions, their agents, and the reports that have not been answered  |
| `control-plane` | The socket, claims, leases, reports, and the transfer of checkpoints                    |
| `checkpoints`   | The archive with an execution's session files, its result and the diff of its workspace |
| `workspaces`    | The mirrors, the base of a job, the workspaces, and pushing the PR branch               |
| `processes`     | The identity of an agent's process, and stopping everything an agent has started        |
| `agent-runs`    | Runs one agent to its end in a process of its own: hangs, crashes, resumes              |
| `forge`         | PRs, through `gh` and `gt`                                                              |
| `executions`    | A job execution from its claim to its result. Each completed step is in the record      |

A restart of the daemon does not stop agents: it follows them again and continues after the last completed step.

The mirror has every branch and tag of the repository. The workspaces' own branches in it are `nirvana-execution-<id>`.

`test/daemon.test.ts` runs whole jobs against the real control plane, with stand-ins for the agents and the forge.
