# Multi-worker failover

## Sub-features

- The job of a worker that is cut off or killed while its agent works is queued again when the lease expires, and another worker does it from the start.
- The first worker learns on its next `lease_renew` that the lease is `stale`. It stops the agent with all its processes, removes the workspace and reports nothing.
- After that it takes fresh work.

## How to get to it (user POV)

Two workers match a job, and the machine of the one that has it loses its network or its daemon. `job_get` then shows two executions: the first without a result, the second with the result.

## Driving it with FaultProxy

```sh
mise run verify layer3-failover
```

The four tests combine a partition (`proxy.goOffline()`, later `goOnline()`) or SIGKILL (`daemon.kill()`, later `restart()`) with both orders of the drivers. The first worker is behind a proxy, whose `callsOf("lease_renew")` shows the `stale` leases. The second one is started with `startDirect`.

## Gotchas

- Start the second worker only when the first one has the job. Otherwise either can get it.
- While a worker is cut off, its agent goes on, because the lease can still be revived. Its processes end when the worker is told that the lease is stale.
- After SIGKILL of the daemon the processes of the agent stay until the daemon is started again.
- When nobody else has claimed the job, `lease_renew` revives the expired lease, and the first worker finishes the job.
