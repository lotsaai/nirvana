# Lease lock (Quint)

A lease is a named lock with an expiry. These specs model only the lock and the resource
it protects. One lock stands in for a map of independent locks. Tokens are compared for
equality only. A fresh token comes from a counter (`minted`).

Clients keep their own belief (the token they think they hold). A client "pauses" by not
being scheduled while time passes, so its belief goes stale.

| File                  | Write rule                                                                                       | Expected               |
| --------------------- | ------------------------------------------------------------------------------------------------ | ---------------------- |
| `LeaseLockBroken.qnt` | Resource accepts a write on the client's own belief.                                             | Write invariants fail. |
| `LeaseLockFixed.qnt`  | Resource accepts a write only if token == current token and the lease is live, in the same step. | All invariants hold.   |

Actions: `acquire` (free or expired), `renew` (own current token, live), `release` (own current token), `tick`, `write`.
Each accepted write stores a snapshot of the lock and clock taken in the accepting step,
so the invariants judge the write against what was true at that moment.

Invariants:

- `singleLiveHolder`: at most one client holds the current token on a live lease.
- `writeWasLive`: every accepted write used the current, live token.
- `noOverlappingWriters`: no accepted write from one client with a stale token while
  another client's accepted write used the current token (the split-brain shape).

## Run

```
mise run verify:lease
```

Typechecks both, then for each invariant runs `quint run` (12 steps, 20000 samples) and
`quint verify` (10 steps, Apalache, needs Java). Passes only when Broken violates
`writeWasLive` and `noOverlappingWriters` and everything else holds. Clients 1..2, TTL 2, clock up to 5, at most 3 tokens.

## The broken trace

1. Client 2 acquires token 1 (expires at 2), then pauses.
2. Time passes to 2. The lease has expired.
3. Client 1 acquires token 2.
4. Client 2 writes with its stale token 1. The resource accepts it.
5. Client 1 writes with token 2. Also accepted.

Two clients' writes landed under overlapping leases. The Fixed resource rejects step 4.

## Not covered

- Real clocks, skew, and drift. Time is one shared counter.
- Network delay, lost messages. A rejected write is a disabled action, not a reply.
- Multiple named locks, liveness, and proofs. Bounds are small by design.
- `singleLiveHolder` holds in both versions: tokens are fresh, so it checks the lock
  bookkeeping, not the resource.
