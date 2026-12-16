# Lease lock (Quint)

A lease is a named lock with an expiry. These specs model only the lock and the resource
it protects. One lock stands in for a map of independent locks. Tokens are compared for
equality only; the grant log gives them an order by position.

Two clocks. `now` is real time and is read only by the lock server and the resource. Each
client has a local clock that may lag `now` by at most `DRIFT` (or stop while the client
is paused) and never runs ahead. A client sets its local expiry as local clock + `TTL` when
it acquires or renews, and stops writing once its own clock passes it. Sending and granting
are one step; this is safe because a client expiry stamped at send time is never later than
the server's. A paused client is one that is not scheduled while `now` moves on.

| File                  | Write rule                                                                                                    | Expected                   |
| --------------------- | ------------------------------------------------------------------------------------------------------------- | -------------------------- |
| `LeaseLockBroken.qnt` | Resource accepts a write on the client's belief and its local clock check.                                    | Write-log invariants fail. |
| `LeaseLockFixed.qnt`  | Resource accepts a write only if token == current token and the lease is live on real time, in the same step. | All invariants hold.       |

Actions: `acquire` (free or expired), `renew` (own current token, live), `release` (frees the lock; the client's belief stays, as if the reply was lost), `tick`
(real time), `clockTick` (one client's clock), `write`.

Ghost state: `grants` (each acquire appends token, real time, expiry and `endWrite`, a large
number; each renew updates the latest expiry; each release sets `endWrite` to the number of writes so far) and `writes` (client, token, real time accepted). The invariants below
read only these two logs, never `lock`, so they do not follow from the write guard:

- `writesWereLive`: each accepted write's token was granted and the write happened before
  that grant's latest expiry.
- `writesInGrantOrder`: no write with an earlier-granted token is accepted after a write
  with a later-granted token. Order is position in `grants`.
- `noWriteAfterRelease`: a write at log index i with token t needs i < `endWrite` of t's grant.
  No time comparison.
- `singleLiveHolder` (reads `lock`): at most one client holds the current token on a live lease.

## Run

```
mise run verify:lease
```

Typechecks both, then for each invariant runs `quint run` (12 steps, 20000 samples) and
`quint verify` (10 steps, Apalache, needs Java; takes a few minutes). Passes only when
Broken violates `writesWereLive`, `writesInGrantOrder` and `noWriteAfterRelease` and everything else holds.
Bounds: clients 1..2, `TTL` 2, `DRIFT` 2, real time up to 5, at most 3 grants.

## The broken trace (`writesInGrantOrder`)

1. Client 1 acquires token 1 (expires at 2). Its local clock never advances (it is paused).
2. Real time reaches 2. The lease has expired; client 1's clock still reads 0.
3. Client 2 acquires token 2.
4. Client 2 writes with token 2. Accepted.
5. Client 1 passes its local check and writes with stale token 1. Accepted after a later-granted token.

The Fixed resource rejects step 5.

## Not covered

- Network delay and loss; a rejected write is a disabled action, not a reply.
- Clocks only lag. Rate drift is a bounded lag, not a ratio.
- Multiple named locks, liveness, and proofs. Bounds are small.
- `singleLiveHolder` holds in both versions because tokens are fresh.
