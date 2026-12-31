# Nirvana v0 verification

Line references use the frozen [design](../../../docs/design/v0.md) working copy. The [wire contract](../../../docs/design/wire-v0.md) defines forge collisions and lookup. Both documents and all ten Quint files are identified by SHA-256 below.

All ten files typechecked. The five deterministic suites passed **157 named tests** and reached **41 observations**. TLC checked **20 safety invariants** across five independent finite models. Publication exhausted its queue before and after the collision mutation. The other four searches are retained from the previous verification: only citation comments changed in control plane, connection and supervision, and dispatch is unchanged.

| Model                              |   Generated |  Distinct | Depth | Queued | Violations | Search time | Tests | Suite time | Observations |
| ---------------------------------- | ----------: | --------: | ----: | -----: | ---------: | ----------: | ----: | ---------: | -----------: |
| [control_plane](control_plane.qnt) |  17,025,151 | 3,096,760 |    22 |      0 |          0 |    39.408 s |    27 |    2.247 s |            5 |
| [publication](publication.qnt)     |  11,303,316 | 1,448,986 |    27 |      0 |          0 |        12 s |    39 |    3.443 s |           10 |
| [connection](connection.qnt)       | 128,290,881 | 9,553,582 |    35 |      0 |          0 |    64.511 s |    27 |    1.462 s |            6 |
| [supervision](supervision.qnt)     |  18,269,202 | 2,143,796 |    40 |      0 |          0 |    19.178 s |    55 |    9.675 s |           14 |
| [dispatch](dispatch.qnt)           |     137,242 |    26,561 |    16 |      0 |          0 |     8.913 s |     9 |    0.276 s |            6 |

The 16,269,685 distinct states are a sum, not a combined graph. Depth is the reported search depth, not a cutoff. Publication uses TLC's elapsed time. Retained search times include translation. The 120-second limit applies to each search, not the suite dependency. Suite times are Quint's reported durations from the final clean run.

## Scope and method

- **Checked** means TLC exhausted the reachable graph from `init` through `step` with no violation. There are no open constants or depth cutoffs. This relies on Quint 0.35.1, Apalache 0.62.4 translation, the JVM and TLC fingerprinting. The largest final estimate based on actual fingerprints was 2.2e-6 for connection.
- **Reached** means a named deterministic run expected an observation. **Tested** covers specific schedules and pure function inputs under Quint's Rust evaluator. These results do not establish inevitability or general function theorems.
- The models assume atomic store operations, whole checkpoint writes, durable worker records, resumable sessions, stoppable process boundaries and the delivery assumptions on lines 88–114. A displaced worker may act until it learns of reassignment. Deadlines are events. The checks do not cover unbounded populations, cross-model interleavings, liveness, real timing, message framing, storage services, process identification or implementation conformance.
- Dispatch has two workers with capacities 4 and 2, three matching jobs with weights 1, 2 and 3 and priorities 50, 100 and 100, four grants and all three roles. Matching is fixed. A batch must fit the remaining identity pool. Equal-weight ties are outside this instance.

## C. Control plane

[Model](control_plane.qnt) · [Tests](control_plane_test.qnt) · §§5.2, 5.3, 5.4, 5.8, 5.10, 5.11, 5.15

A and B share two job slots, four lease/execution pairs and one PR. One retained answer may predate this window. Its checkpoint occupies G1. The initial job either starts on a branch or resumes with or without a PR. An untargeted job represents a non-null target branch, so clearing it is observable. Grants use equality only. The slots allocate from opposite ends of the pool to avoid permutations. The first accepted report key per operation and execution is Original. Other differs. Fresh probes admission beyond the two live creation keys. Connection membership changes independently.

| Invariant             | Checked claim                                                                                                                                                                                                                                                                                               | Design lines                                             |
| --------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------- |
| `exclusivePr`         | At most one unfinished job holds the PR, including a continuation.                                                                                                                                                                                                                                          | 82, 521, 631–632, 1387–1391                              |
| `pairedGrants`        | Every current grant names an allocation for that job. Historical allocations can be stale.                                                                                                                                                                                                                  | 252–270, 357, 380, 403–405                               |
| `lifecycle`           | A terminal job has a released lease and vice versa. Expired work stays publishing only after acceptance. Cancelling requires a live lease. A revoked lease is cancelled.                                                                                                                                    | 342–412, 823–828, 1213–1233                              |
| `publicationEvidence` | Every stored object belongs to an issued grant. Publishing, completed and input-required jobs identify started work with a stored checkpoint. Cancellation cannot change publication.                                                                                                                       | 291–312, 349–351, 368–383, 626–630                       |
| `continuation`        | An answer retains the asking execution and PR. It cannot be answered twice. Continuations inherit the PR instead of a branch, or keep the branch. A deleted, failed or cancelled continuation permits another resume.                                                                                       | 242, 319–336, 516–521, 1149–1151, 1387–1421              |
| `startReplay`         | An active same-key replay leaves the job unchanged. Its answer reflects registration and cancellation.                                                                                                                                                                                                      | 537–556, 594–599                                         |
| `checkOrder`          | Checks 1–3 precede expiry. Settled finish replay precedes stale report refusal. Expiry precedes operation checks. Check 7 refusal preserves renewal. Batch entries distinguish active, cancelling and stale leases. Only a continuation source or the original work of a takeover can be a download target. | 494–501, 557–601, 625–635, 815–828, 1123–1128, 1412–1421 |

The storage action adds only its issued grant, even after reassignment. The control plane checks existence for the current grant, not the job. Settlement records the PR and keeps the settling grant distinct from the execution that supplied the question. The model checks commit presence, not its identity. The publication model checks identity.

The batch decision takes a nonempty set and a set of due deadlines. It returns the entire next queue and one entry per lease, or no entries and the original queue on refusal. Check 4 runs after ownership. Time is abstract. An active extension is observable in the answer, not a new timestamp. The graph explores state-changing subsets of a worker's grants, including released entries. The invariant probes full owned batches and mixed ownership. Directed runs check unknown grants, individual field errors and deadline conflicts, not a Cartesian product of request contents.

**Reached.** `revivePriorStatusTest` reaches `revivedCandidate` and revives leased, running and publishing work. `takeoverCannotRestartTest` reaches `takeover` and rejects start and publication by the replacement. `cancelBeforeStartTest` reaches `cancellingStart`. `oneReplyTest` and `resumeDeletedReplyTest` reach `answered` and `resumed`.

**Tested.** The suite separates upload, publication, cancellation expiry and late delivery. It checks both keys, Check 7 commit and PR errors, conflicts with an unfinished target, deletion and creation-key replay. Two takeovers leave G3 as the settler and G1 as the source for G4. A continuation can lose its lease before or after publication. Only the latter changes the replacement's download target. The mixed batch revives one expired grant, confirms cancellation on another and returns stale for a third. A foreign or unknown grant blocks every update.

## D. Dispatch

[Model](dispatch.qnt) · [Regression and witness runs](dispatch_test.qnt) · Design §§5.3, 5.4, 5.7, 5.8.

### `exclusive` — checked

For each job, at most one grant has a life other than reassigned, including a finished grant. Lines 66–68, 262, 395–405, 736–741.

### `capacityRespected` — checked

The combined weight of a worker's held and unanswered grants fits its capacity; each belongs to that worker. Lines 623–624, 728–741.

### `orderedClaims` — checked

For both workers and every role with free slots, selection fits the budget and excludes a still-held last attempt. An eligible omission must not fit after earlier picks, or follow an earlier blocker for a blocking role. Neutral and heavy cannot pick past a skipped eligible job. The ordering relation is shared with selection; the concrete order examples below test it independently. Lines 426–429, 728–761.

### Witnesses — reached

| Observation | Executable trace and observed state                                                                                                            |
| ----------- | ---------------------------------------------------------------------------------------------------------------------------------------------- |
| `blocked`   | `neutralBlocksTest`: initially Medium fits A, Large blocks Small → claim only Medium → finish it → Large and Small fit together.               |
| `bypass`    | `lightBypassesTest`: in that same initial queue Light skips Large and selects Small after Medium.                                              |
| `batch`     | Same run: a single claim leaves both grants pending before delivery.                                                                           |
| `oversize`  | `oversizeNeverBlocksTest`: B finishes Medium → Large exceeds total capacity → B can take Small.                                                |
| `displaced` | `excludeHeldExecutionTest`: expire A's Medium → A cannot reclaim its held attempt → B gets Medium while A's old grant still occupies capacity. |
| `lost`      | `lostBatchTest`: lose the batch answer → active leases have no held or pending local copy → expire both → reallocate together.                 |

### Regression claims — tested

`heavyBlocksTest` selects Large first and blocks Small behind Medium. `onePendingClaimTest` rejects a concurrent claim. `reviveBeforeReassignmentTest` renews the expired grant before a rival claim. `delayedGrantTest` lets the old answer arrive after reassignment; renewal drops only the stale grant. Lines 426–429, 623–624, 736–761, 823–828.

## N. Connection

[Model](connection.qnt) · [Tests](connection_test.qnt) · §§5.4–5.9, 5.14

A starts with jobs X and Y. Each worker has two unit slots. Job and holder stand for a grant. A worker cannot claim the same job while its old slot remains occupied. Socket names are relative to the current registration. On disconnection, any remaining server socket becomes Left. A new registration replaces Left with Right. A delayed close only affects the named socket. See lines 641–654, 728–741, 797–805 and 1355–1364.

- **`confirmationGate`** checks that confirmation has a nonempty pending batch. A disconnected or stopped client has none. Only connected clients can claim, report a start or confirm cancellation. One delivery applies all held lease entries before the client leaves confirmation. See lines 495, 578–588, 652–654, 692, 797–805 and 835–854.
- **`cleanup`** checks that a child retains a slot until it stops. Discarded work has no report or renewal pending. A child represents the entire process boundary. See lines 505–507, 732–733, 852, 891–912 and 924–930.

**Reached.** `supersededCloseTest` witnesses `confirmingBoth` and `superseded`. The cancellation tests reach `cancelFanout`. `missingSocketTest` reaches `serverDrop`. `stopBeforeReleaseTest` witnesses `displaced` and `stopping` before destruction.

**Tested.** Confirmation, periodic renewal, a cancel notification and an expired report all renew the held set. An expired lease revives alongside stale or cancelling work. A closed socket changes no lease. A duplicate can extend leases before the worker processes an answer. A lost answer disconnects the worker without undoing renewal. Startup drains residual children first and starts only confirmed non-cancelling work. An ordinary reconnect retains running children. Unanswered claims, control-plane restart and superseded closes do not bypass confirmation. See lines 616–624, 641–654, 685–692, 797–854, 924–930 and 1223–1246.

## S. Supervision

[Model](supervision.qnt) · [Tests](supervision_test.qnt) · §§5.3, 5.4, 5.8–5.11, 5.13, 5.14

Two workers share one job and three grants. A starts preparing G1. Each worker retains one workspace record and one process boundary. Startup must drain residual processes and confirm the lease. An ordinary disconnected worker can still recover hangs. The concurrent resume limit is two. A pure function test allows counts 0 through 4 and rejects 5 and 6 at the production limit. See lines 829–838, 891–930 and 943–969.

- **`processSafety`** checks that running and stopping processes retain a workspace and grant. Only execution and steering have a running child. Checkpoint handling requires a stopped child. A current publication recovery cannot run an execution agent. See lines 902–912, 975–1013 and 1340–1347.
- **`resumeSafety`** checks the resume cap, session and steering preconditions, and online crash confirmation. Losing the connection invalidates confirmation. See lines 924–930, 943–969 and 983–999.
- **`durableOutcome`** checks that release and settlement agree. Unusable outcomes and unsolicited errors fail. A usable outcome can fail on a required transfer error. Successful cleanup requires acknowledged publication. A failed or cancelling execution with a session can clean up after either transfer outcome. Discard drops the outcome. See lines 421–424, 616–622, 932–941, 1001–1013 and 1216–1248.

**Reached.** Hang and crash tests reach `offlineHang`, `offlineSteer`, `exhausted`, `waiting`, `confirmedCrash` and `missingSession`. Restart and cancellation tests reach `durable` and `cancelRace`. Lease loss and recovery reach `displaced`, `staleStop` and `takeover`. The transfer tests witness `storedBeforePublication`, `failedWithoutCheckpoint` and `cancelledWithoutCheckpoint`.

**Tested.** The two best-effort failures preserve the original failed or cancelled settlement. A required upload failure fails publication. Storage alone does not admit cleanup or takeover. A lost publication answer preserves acceptance and blocks cancellation. Recovery can succeed, lack its prerequisite base, or fail its required download. Those transfer results abstract the retry sequence in the publication model. Other tests cover daemon loss during preparation, execution, steering, cancellation and discard, stale reports, and late outcomes during a stop. See lines 349–383, 591–622, 957–969, 1118–1147 and 1355–1364.

## P. Publication

[Model](publication.qnt) · [Tests](publication_test.qnt) · §§5.2, 5.4, 5.10, 5.15

Two workers share a continuation, one archived question, three grants and one current PR. The model does not track historical PR identities. The question starts at Base or Draft. The intent stays fixed across attempts. Each grant has one original commit identity and one merge identity. The remote can receive one competing external push and a later external advance after a merge. The model distinguishes absent, empty and nonempty checkpoints. It tracks the current candidate and the durable checkpoint, not orphan objects from earlier attempts. The control-plane model retains those keys. See lines 291–328, 1052–1072 and 1110–1151.

| Invariant          | Checked claim                                                                                                                                                                                                                                                                                                          | Design lines                                      |
| ------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------- |
| `preservedHistory` | The branch tip and its ancestors account for every known commit. Before branch creation only the base is present.                                                                                                                                                                                                      | 107, 1086–1094, 1180–1201                         |
| `safeDeletions`    | Every pushed revision with a work trailer preserves the execution agent's deletion and adds no other modeled deletion.                                                                                                                                                                                                 | 1058–1068, 1077–1081, 1185–1187                   |
| `evidence`         | Durable work retains its original checkpoint, including after failure. Changed work requires a clean revision, original trailer and message. Recovery selects the newest match in the inspected history. Settlement agrees with intent and the validated PR receipt, or omits PR and commit for empty untargeted work. | 294–312, 628–634, 1086–1116, 1123–1151, 1169–1191 |
| `continuation`     | Normal work restores the answering session at the question commit before preparing or uploading. Takeover does not resume that session.                                                                                                                                                                                | 1123–1128, 1387–1391, 1412–1421                   |
| `retryBound`       | Neither worker exceeds one consecutive retry in the graph. The production threshold is tested separately.                                                                                                                                                                                                              | 609–622, 1157–1201                                |

The PR receipt must be open on the intended branch, match the requested draft state and normalized message, and contain the final commit or unchanged target base in its history. A new PR must also have the intended destination. An existing target keeps its destination. The invariant checks the returned object, not a guarantee that the remote PR stays open. Equivalent body variants represent line-ending and trailing-whitespace normalization, not a text parser.

**Reached.** Normal publication reaches `pushedStage` and `finished`. Lost claims and replacement runs reach `takeover` and `twice`. A refused push reaches `competing`. Concurrent attempts to open the same PR reach `collision`. The newest-merge test reaches `recovered`. Publisher and transfer failures reach `exhausted`, `baseUnavailable` and `storageExhausted`.

**Tested.** A failed transfer does not disconnect a healthy worker. A non-retryable storage error fails immediately. An exhausted transport call spends one publication retry. The initial attempt is separate. `productionPublicationRetriesTest` checks counts 0, 1 and 2 against 3 and 4. A competing refusal below the cap preserves the count. A clean merge resets it and returns to push without a new upload or publication call. See lines 609–622 and 1157–1201.

`lostPrReplyTest` loses the reply after the forge creates the PR. A stays in `OpenPr` with one retry spent. The `already_open` collision moves A to `UpdatePr` without spending or resetting that retry. A reuses the open PR and settles C1. `identicalPushRaceTest` checks the same transition with zero retries spent. See lines 1096–1108, 1189–1191 and 1197–1198, and wire lines 154 and 241–248.

`takeoverRecreatesClosedPrTest` closes the untargeted PR after expiry. B recovers C1 and creates a new PR on the same branch. `closedTargetPrFailsTest` closes the designated draft before the push. The worker exhausts its publication retries and settles `failed` without replacing the target. Closing a PR does not request cancellation. See lines 928–930, 1110–1116 and 1213–1214.

An absent branch requires exact bundle import if changes exist. Missing base fails before push. A matching trailer instead skips import even when the base is unavailable. In `replacementRejectsItsOwnTrailerTest`, B rejects its own trailer and pushes M2 with G1's trailer before any PR is created. In `recoversNewestMergeBelowExternalTipTest`, the competing commit diverges from C1. B merges both into M2. A's delayed push finds C1 already included and leaves M2 in place. After another external push, A claims G3, recovers M2 by ancestry and updates the PR with M2's message. The checkpoint still contains C1. See lines 1086–1094, 1123–1151 and 1197–1206.

## Reproduction and evidence

Run from the repository root:

```sh
mise run quint
mise run quint:tlc publication
mise exec -- bun test verification/tests/quint-*.test.ts
mise exec -- sha256sum docs/design/v0.md docs/design/wire-v0.md .quint/specs/nirvana/*.qnt
```

Both Quint tasks exited 0. Both publication searches reported `Model checking completed. No error has been found.` and `0 states left on queue.` The five Quint Connect drivers replayed 155 named stateful cases with no failures. The two pure retry-limit tests run only in Quint. Replay checks selected effects and outcomes, not every implementation interleaving.

Raw logs under `.quint/verification/`:

- `2026-12-27-223232/tlc-control_plane.log`
- `2026-12-30-233223/tlc-publication.log` (final) and `2026-12-30-233023/tlc-publication.log` (before mutation)
- `2026-12-27-223232/tlc-connection.log`
- `2026-12-27-223232/tlc-supervision.log`
- `2026-12-27-gate4/tlc-dispatch.log` (retained)
- `xpnxttuk-sync/` contains the historical suite results and search timings for the previous sync.

### Negative controls

Charging a retry on the `OpenPr` collision instead of preserving the counter typechecked but failed `identicalPushRaceTest` and `lostPrReplyTest`. Restoring the rule restored the original model digest and the clean search counts.

The previous sync rejected the 36 temporary changes below. `xpnxttuk-sync/mutations.tsv` records the substitutions and detectors. Individual logs use `xpnxttuk-sync/mutant-<model>-<rule>.log`.

| Model         | Rejected | Rules exercised                                                                                                                                                                                                     |
| ------------- | -------: | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Control plane |       14 | Storage key, existence and start, replay, expiry and cancellation, commit and PR checks, failure payloads, provenance, branch clearing, download scope, whole-batch ownership and revival                           |
| Connection    |        5 | Partial renewal, lost answers, early startup, ignored cancellation and superseded close                                                                                                                             |
| Supervision   |        3 | Blocking optional failure, publishing without storage and cleaning up before acknowledgement                                                                                                                        |
| Publication   |       14 | Ancestry, PR validation, conflict path, retry reset, missing base, transport and storage errors, clean work, deletion, trailer, empty target, import identity, checkpoint retention and publication acknowledgement |

### Historical induction limits

Veil induction **cannot be checked yet**. Gate 3 stopped at the first unsupported fold dependency per model: `with` for control plane, connection and supervision, `keys` for dispatch, and `matchVariant` for publication. These were encoding refusals before the initial obligation, not counterexamples. No new induction results are claimed. Historical logs are in `2026-12-27-gate3-reset/induction-<module>-<invariant>.log`.

### SHA-256

```text
d90364e50655ca15bf40db578b4c5232a1663cf7b1b26c916cd36e7227eedab1  docs/design/v0.md
106d3f4134c25a318a58939a0ed57c37084f971a608341afd6d9ecc14bdb7e3c  docs/design/wire-v0.md
bf584acc5a04527309580dc6eb1b5246cff41d425b1f5ea341a88fec012f7426  .quint/specs/nirvana/connection.qnt
c30573c06a0dbcaa25b95d7ec4a641c96315e0e3f0a506058672ed097156f14c  .quint/specs/nirvana/connection_test.qnt
47a8521bd6d270943f6f5eec27822b6f6f21f43ada44958002c9a0597b6d5381  .quint/specs/nirvana/control_plane.qnt
d672d67440b5b249810b55ac5d9421cf3b51f5bc05da546bdb65653e2c0aa0d2  .quint/specs/nirvana/control_plane_test.qnt
43d3bb3f0a9273ea8b018d464117414f699d2eaac52477b48f2a2d8c562276fe  .quint/specs/nirvana/dispatch.qnt
8573fd95ebc6b53bf7b7d5930aab19595e6f8ec589989fab2c76d1ee6d38fd1b  .quint/specs/nirvana/dispatch_test.qnt
16bfcc47eb76e924bbbf27feaf2a64c9b32e2f69c4a762c2321e91ff27eeb826  .quint/specs/nirvana/publication.qnt
b143b5c773eb3575ab381bada3bf6c91709ad20d2fba22495837e5268e01b76d  .quint/specs/nirvana/publication_test.qnt
da3836463d4f286094950854959f86d899461b03ab5e93b65c8e2332177e01a4  .quint/specs/nirvana/supervision.qnt
511c7e405c2de9a9e512a70ca0e33fabf8a60f9368abe9e66486dc78a095da0b  .quint/specs/nirvana/supervision_test.qnt
```
