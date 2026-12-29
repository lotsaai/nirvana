# Job lifecycle

## Sub-features

- A job is queued, announced with `job_available`, claimed, run, published and settled as `completed`.
- Changes become a commit by the user of the worker, with the trailer `Nirvana-Execution: <execution id>`: on a new branch, or on that of `target_pr`.
- A new pull request is opened, ready for review, whose body is the final message. That of `target_pr` is updated instead.
- A job goes only to a worker whose tags match its `required_tags`. Without one it stays `queued`.

## How to get to it (user POV)

An admin adds a worker with `worker_add`, starts `workspaced` with that token, and calls `job_create` with `title`, `prompt`, `repo` and `base_ref`. `job_get` shows the status, each execution, and in the end the commit and the pull request.

## Driving it with SCRIPTED_AGENT

```sh
mise run verify layer3-lifecycle
mise run verify layer2-publication
```

`proxy.notifications` and `proxy.waitForNotification("job_available")` show what the worker was told, and after how many of its calls. `layer2-publication` has the jobs with a `target_pr`, and those without changes.

## Gotchas

- A claim follows an announcement only after the notify interval: 5 seconds by default, 1 in the harness.
- One idle worker takes as many jobs as fit into its capacity, 5 by default. For one job on each worker, set `capacity: 1` or use `required_tags`.
- `nirvanad` keeps its state in memory. A restart loses every job and worker, although `NIRVANA_DATA_DIR` is required.
- When the agent changes nothing, no commit is made, and the job is still `completed`. Without `target_pr` there is no pull request either. With it, the body and the draft state of that pull request are updated.
