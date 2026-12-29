# Cancellation and supervision

## Sub-features

- `job_cancel` of a running job stops the agent, drops its work, and frees the slot. Its transcript is stored if that is possible. No other worker gets the job.
- A worker stops honoring a cancel once it has durably recorded how the agent of the job ended. It then goes on to publish that outcome. For the control plane, the job is immune only once it has accepted `job_publishing`: if the lease of a `cancelling` job expires before that, the job is `cancelled`.
- That a cancel is ignored does not mean that the job is `completed`. The publication can still fail, and the recorded outcome can be a question.
- A crashed or hung agent is resumed in its session, at most five times in a row without progress.
- Everything that an agent has started ends with it: when the agent ends or crashes, when its worker stops it, and when the worker itself is killed. That includes a detached process, and one without `NIRVANA_EXECUTION_ID`.

## How to get to it (user POV)

`job_cancel` answers with the status: `cancelled` for a queued job, `cancelling` for one that a worker has, and `publishing` when it is too late. `idle_timeout` of `job_create`, in seconds, says after how long without output an agent counts as hung.

## Driving it with SCRIPTED_AGENT

```sh
mise run verify layer3-cancellation
mise run verify layer2-supervision
mise run verify layer2-cancellation
```

`{ kind: "hang" }` and `{ kind: "sigkill" }` end a run of the agent. The steps `spawn_detached`, `spawn_unmarked` and `spawn_stripped` leave processes behind, which `leftBehind(run)` gives. `isAlive()` asks one of them whether it lives, and `end()` ends it.

## Gotchas

- A failed or cancelled execution is over for good, and is never resumed. What is resumed is the session of an agent, within an execution that goes on.
- The checkpoint that a worker makes because an execution failed or was cancelled has only `transcript/` and `base`: no `result.json` and no `workspace.bundle`. Without a saved session there is no checkpoint at all.
- A checkpoint that was uploaded to publish finished work is never replaced. It keeps its `result.json` and `workspace.bundle` when the push or the pull request then fails, although the job is `failed`.
- A job is `cancelling` until its worker has reported the end, or `job_publishing` when the agent had already ended. If the lease expires first, the job is `cancelled`.
- `run.watch.processes` has every agent and everything that one has left behind, `run.watch.alive()` those that still live. An agent announces itself there before it does anything.
- A process that neither the scripted agent nor its steps have started does not announce itself, so nothing finds it.
- After the daemons have stopped, a process that is left fails the test, and is ended.
