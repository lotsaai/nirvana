---
name: verify
description: Verify Nirvana end to end with its real binaries - the nirvanad control plane (JSON-RPC over HTTP and WebSocket on /rpc) and workspaced worker daemons - driven only from outside. Use after a change to packages/nirvanad, packages/workspaced, packages/wire or verification, to reproduce a job, lease, failover, publication, question or cancellation bug, or whenever someone asks for proof that Nirvana works.
---

# Verify Nirvana

| Command | What it does |
| --- | --- |
| `mise run verify` | the full verification |
| `mise daemons start verify-stack` | starts a stack of the real daemons that does jobs |
| `mise run verify:doctor` | checks that the running stack is healthy |

The daemons, the checkpoints, `git` and `jj` are real. The coding agent is scripted and the forge is a fake, so this says nothing about real Claude or Pi sessions, or about GitHub or Gitea. It has only been run on Linux so far.

## Launch

`mise run verify` needs no launch: every test starts the daemons that it needs, from empty directories, on free ports. Tests never share anything.

For a stack that stays, mise has the daemon `verify-stack`: one `nirvanad`, two `workspaced` with the `jj` and the `worktree` driver, a Git remote with the branch `main`, and a forge.

```sh
mise daemons start verify-stack
mise daemons logs verify-stack
mise daemons stop verify-stack
```

`mise daemons start` returns when the doctor finds nothing wrong. Every job on the stack adds `work.txt`, and is published with one commit and one pull request. While it runs, `.tmp/verify-stack.json` has `run_id`, `evidence_dir`, `url`, `admin_token`, `repo`, `forge_url`, and the `pid` and `started_at` of `nirvanad` and of each of the `workers`.

`NIRVANAD_BIN` and `WORKSPACED_BIN` name other binaries than those in `packages/*/bin/`.

### One daemon by hand

Each needs an empty data directory of its own. With port 0, `nirvanad` binds a free port, so that several can run at the same time.

```sh
export NIRVANA_ADMIN_TOKEN=admin
DATA=$(mktemp -d)
NIRVANA_LISTEN_ADDR=127.0.0.1:0 NIRVANA_DATA_DIR="$DATA" packages/nirvanad/bin/nirvanad
```

It prints `nirvanad listens on <url>`, and is ready when `GET <url>/healthz` answers 200 with `{"status":"ok"}`. A worker needs a token from `worker_add`:

```sh
URL=http://127.0.0.1:12345 # what nirvanad has printed
TOKEN=$(curl -sS "$URL/rpc" -H "Authorization: Bearer $NIRVANA_ADMIN_TOKEN" -H 'Content-Type: application/json' \
  -d '{"jsonrpc":"2.0","id":1,"method":"worker_add","params":{"host":"by-hand"}}' | jq -r .result.token)
DATA=$(mktemp -d)
NIRVANA_CONTROL_URL="$URL" NIRVANA_WORKER_TOKEN="$TOKEN" NIRVANA_DATA_DIR="$DATA" \
  NIRVANA_TAGS='{"os":"linux","arch":"x64","agents":["claude"],"type":"host"}' \
  NIRVANA_WORKSPACE_DRIVER=worktree \
  NIRVANA_FORGE_RPC_URL=http://127.0.0.1:9 \
  NIRVANA_AGENT_BIN="$PWD/verification/src/scripted-agent.ts" \
  NIRVANA_AGENT_CONFIG="{\"state_dir\":\"$DATA/agent\",\"scripts\":[]}" \
  packages/workspaced/bin/workspaced
```

It is ready when `worker_list` shows it with `active: true`. `NIRVANA_WORKSPACE_DRIVER` is `jj` or `worktree`. This one has no forge and an agent without a script, so a job on it fails: use `verify-stack` for jobs.

## Doctor

`mise run verify:doctor` only reads. It never starts or stops the stack, and fails when none runs. It checks that:

- `nirvanad` and both `workspaced` live, by process id and start time: a zombie does not count, nor another process that has got the id
- `nirvanad` is the process that listens on the port of `url`
- `GET /healthz` answers 200 with `{"status":"ok"}`
- a wrong token is refused with `-32000`
- `worker_list` shows both workers with `active: true`

It has to see the processes of the stack. In a sandbox with process ids of its own it fails.

## Drive

`mise run verify` takes what `bun test` takes. `mise run test` runs these tests together with those of the packages, and takes the same.

```sh
mise run verify layer3-failover
mise run verify -t 'is killed'
mise run test verification/tests/layer1-leases.test.ts
mise run test
```

| Tests | What is real |
| --- | --- |
| `layer1-*` | `nirvanad`; the test plays the workers |
| `layer2-*` | both, one `workspaced` behind `FaultProxy` |
| `layer3-*` | both, two or three `workspaced` together |
| the others | the harness itself |

A job on the running `verify-stack`:

```sh
STACK=.tmp/verify-stack.json
rpc() { curl -sS "$(jq -r .url $STACK)/rpc" -H "Authorization: Bearer $(jq -r .admin_token $STACK)" -H 'Content-Type: application/json' -d "$1"; }

JOB=$(rpc "$(jq -c '{jsonrpc: "2.0", id: 1, method: "job_create", params: {title: "Try it", prompt: "Do it", repo, base_ref: "main"}}' $STACK)" | jq -r .result.job_id)
rpc "{\"jsonrpc\":\"2.0\",\"id\":2,\"method\":\"job_get\",\"params\":{\"job_id\":\"$JOB\"}}" | jq '.result | {status: .job.status, execution: .executions[-1]}'
```

Repeat the last call until `status` is `completed`. A worker claims the job within the notify interval of 5 seconds. Then compare the `commit`, `branch` and `pr` of the execution with the remote and the forge:

```sh
git --git-dir "$(jq -r '.repo | sub("^file://"; "")' $STACK)" log --all --format='%H %D%n%B'
curl -sS "$(jq -r .forge_url $STACK)" -d "{\"jsonrpc\":\"2.0\",\"id\":3,\"method\":\"forge_read_pr\",\"params\":{\"url\":\"<pr>\"}}"
```

[features/README.md](features/README.md) says which file covers what. A new scenario is a new test: `startWorld` in `verification/tests/layer2-helpers.ts` gives the control plane, `admin` (`HttpClient`), `remote` (`GitRemote`), `forge` (`FakeForge`), `startWorker` (behind a `FaultProxy`) and `startDirect` (without one). `SCRIPTED_AGENT` does what the script of the worker says.

Never import from `packages/nirvanad` or `packages/workspaced`, and never read their data directories to decide a result. Do not wait with a fixed sleep: wait for a condition with `until`, or hold an answer with `failNext(method, { kind: "hold_response", until })`.

## Evidence

Evidence is in `.tmp/verify-evidence/<run id>/`. `RUN_ID` starts the run id, and each test and each start of the stack adds an id of its own, so nothing is ever overwritten.

| Who | Run id | Kept |
| --- | --- | --- |
| a test of layer 1, 2 or 3 | `$RUN_ID-<uuid>` | only with `RUN_ID` |
| `verify-stack` | `$RUN_ID-<uuid>`, or `live-<uuid>` without | always |

`mise daemons logs verify-stack` and `evidence_dir` in `.tmp/verify-stack.json` name the folder of the stack. The doctor adds its calls to it.

| File | Content |
| --- | --- |
| `rpc-trace.jsonl` | every frame of the admin, the proxied workers and the forge, with the `connection` that it came through |
| `nirvanad-1.*.log`, `workspaced-<n>.*.log` | stdout and stderr of each daemon, when it wrote any |
| `checkpoint-transfers.log` | each checkpoint `PUT` and `GET` through a proxy, with the proxy and its status. Layer 1 has no proxy |

The connection `fault-proxy-2#3` is the third connection of the second proxied worker. In a test that worker has the host `fault-proxy-2` in `worker_add` and `worker_list`, and one without a proxy has the host `direct-<n>`, of which only the effects are in the trace. In the stack both workers have a proxy, and their hosts are `jj` (`fault-proxy-1`) and `worktree` (`fault-proxy-2`).

Tokens and the query of every URL, which holds the signature of a checkpoint URL, are `[redacted]`.

A claim is proven by three things together: the call and its answer, the state in `job_get`, and the effects on the Git remote, the forge and the processes. `completed` alone is not proof.

## Cleanup

Each test, and the stack when mise stops it, stops its daemons and removes `nirvana-verify-<run id>/` from the temporary directory. A test also fails when an agent or something that it has left behind is still there, and when the control plane has refused a call that only a defective worker sends. The evidence stays.

Agents hold a connection to the harness for as long as they live, and end when it is gone. The daemons end with the test runner or the stack that has started them, because both run with `bun --no-orphans`.

To check by hand that nothing is left, on Linux and macOS:

```sh
pgrep -fl 'bin/(nirvanad|workspaced)$|--no-orphans --silent launch|scripted-agent\.ts|left-behind\.ts'
ls -d "${TMPDIR:-/tmp}"/nirvana-verify-*
```

A directory whose run is over, because its runner was killed, can be removed: `rm -r "${TMPDIR:-/tmp}/nirvana-verify-<run id>"`. Look first whether a test or the stack still runs, and never remove them all with a pattern.

## Helpers

| File | What it is | Run it with |
| --- | --- | --- |
| `.mise/tasks/verify/_default` | `bun test` in `verification/` | `mise run verify [arguments of bun test]` |
| `.mise/tasks/verify/doctor.ts` | the checks of the doctor, also what tells mise that the stack is ready | `mise run verify:doctor` |
| `verification/src/live-stack.ts` | the stack, until SIGTERM | `mise daemons start verify-stack` |
