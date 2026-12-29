---
name: verify
description: Verify Nirvana - the workflow of the control plane and the worker as libraries, deterministically and in about a second, and the packages with real processes, files, Git and jj. Use after a change to packages/control-plane, packages/worker, packages/runtime, packages/local-execution, packages/workspace, packages/juggler, packages/wire or verification, to reproduce a job, lease, failover, publication, question or cancellation bug, or whenever someone asks for proof that Nirvana works.
---

# Verify Nirvana

| Command | What it does |
| --- | --- |
| `mise run verify` | all checks, tests and models below except the paid contracts |
| `mise run check` | the linters, the formatter, the types and the search for secrets |
| `mise run test` | `bun test`: workflows, wire, libraries, adapters and daemon smoke tests |
| `bun test verification` | deterministic workflows on `@nirvana/control-plane` and `@nirvana/worker` |
| `mise run quint:tlc all` | the Quint models: typechecks, tests, and every state with TLC |
| `mise run test:integration` | real Claude Code and Pi models. Its requests are billed, so `verify` does not include it |

Run `mise run verify` before you say that a change works. It takes no arguments.

While you work, run `bun test verification`. It is in `verification/`: `control-*` plays the workers against the control plane, `worker-*` has one worker, `fleet-*` several. `startWorld` in `verification/src/world.ts` gives a scenario all it needs. Nothing starts the real `nirvanad` and `workspaced` together.

```sh
bun test verification/tests/fleet-failover.test.ts
bun test verification -t 'is killed'
```

Check the Bun summary for failures and skips. Only `packages/agents/test/integration` should be skipped without the paid opt-in.

Workflow behavior is tested once, in `verification/`. A test with a real process, file, repository or socket belongs to the package that has the adapter, and shows only what the real thing does.
