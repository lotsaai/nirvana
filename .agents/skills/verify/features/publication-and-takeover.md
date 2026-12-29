# Publication and takeover

## Sub-features

- The checkpoint is uploaded, and `job_publishing` accepted, before anything is pushed.
- A job in `publishing` keeps that status when its lease expires. Another worker completes the publication from the checkpoint, and does not run the job agent again.
- Work that was not pushed is pushed from the bundle with the same commit ids, messages and trailers, also between `jj` and `worktree`. Only when someone else has pushed to the branch, a publishing agent merges first.
- Work that was pushed is found by its trailer, and not pushed again.
- The result names the agent and agent session of the first execution. The execution that settles the job is that of the second worker.

## How to get to it (user POV)

A worker is lost after `job_get` shows `publishing`. Another matching worker completes the pull request, and `job_get` shows a second execution with the commit and the pull request, if there were changes.

## Driving it with FaultProxy and FakeForge

```sh
mise run verify layer3-takeover
```

- **Before the push:** `proxy.failNext("job_publishing", { kind: "hold_response", until })` stops the worker between the accepted checkpoint and the push.
- **After the push:** `forge.failNext({ method: "forge_create_pr", reason: "transient_error" })` with a long `retryDelayMs` leaves time to lose the worker before it tries again.

`recordPushes` counts the pushes of each worker, and `remote.verifyBundle` shows that the remote has the very commit of the bundle. Competing pushes, target pull requests and work without changes are in `layer2-takeover.test.ts` and `layer2-publication.test.ts`.

## Gotchas

- With `hold_response`, the worker sends the call again after `httpTimeoutMs`, and gets an answer. Set it well above the time that the test needs.
- A second worker with `script: []` proves that no agent ran: any run would fail.
- The execution of the replacement has no `workspace`, `agent` or `publishing_at`. Look at the first execution for these.
