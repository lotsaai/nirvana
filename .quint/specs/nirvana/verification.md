# Nirvana v0 — Gate 4 verification

2026-12-27 · [Design](../../../docs/design/v0.md) · Five independent, finite Quint models

TLC exhausted the five finite state graphs. All **20 safety invariants** were **checked** with no violation. The five regression suites passed **119 named tests**, including witnesses that **reached all 38 declared observations**. All ten Quint files typechecked with exit 0 and no diagnostics.

The forward-only publication sync rechecked control plane, supervision and publication with TLC against the design digest at the end of this report. Dispatch retains its original Gate 4 TLC result and connection its daemon-restart result; their files are unchanged. Dispatch and connection timings are from the restart update, the others from the sync. Edited rules were also broken one at a time on temporary copies. TLC or the regression suite rejected each of the eleven breaks.

## Scope and evidence

| Instance                           | States generated | Distinct states | Search depth | Queued | Violations | TLC wall time | Tests | Suite wall time |
| ---------------------------------- | ---------------: | --------------: | -----------: | -----: | ---------: | ------------: | ----: | --------------: |
| [Control plane](control_plane.qnt) |        7,470,151 |       1,646,152 |           26 |      0 |          0 |      34.317 s |    20 |         3.142 s |
| [Dispatch](dispatch.qnt)           |          137,242 |          26,561 |           16 |      0 |          0 |       8.913 s |     9 |         0.967 s |
| [Connection](connection.qnt)       |      229,212,443 |      15,247,842 |           38 |      0 |          0 |      99.732 s |    19 |         1.676 s |
| [Supervision](supervision.qnt)     |        9,273,640 |       1,058,076 |           40 |      0 |          0 |      14.162 s |    46 |         8.604 s |
| [Publication](publication.qnt)     |        6,868,800 |       1,170,381 |           30 |      0 |          0 |      14.585 s |    25 |         2.476 s |

The 19,149,012 distinct states are a **sum**, not a combined system state space. Depth is TLC's reported search depth, not a cutoff. It can vary between parallel runs: control plane reported 26 and 27 for the same state counts. The models have no open `const` parameters. Each result applies only to the instance below and the file hashes at the end of this report. No result establishes arbitrary-size safety, cross-model interactions, implementation conformance, fairness, eventual completion, starvation freedom, or timing guarantees.

TLC also checked the imported `init`, `step` and invariants through `connection_test` (100.196 s, depth 39) and `supervision_test` (12.977 s, depth 40). Both exited 0 with zero violations, zero queued and the same generated and distinct counts as their models. These searches are not added twice. `quint test`, not TLC, exercises the directed `run` sequences.

The models abstract the assumptions in `docs/design/v0.md:87–113`: atomic control-plane changes and whole checkpoints, durable worker records and resumable sessions, stoppable processes, draft-capable PRs and competing external pushes. They do not establish those assumptions. Timeouts are transitions, not elapsed time. Requests abandoned before a later report and pushes still in flight during a recovery fetch are outside the design's delivery assumptions. A displaced worker can still act before learning of reassignment.

**Process boundary (lines 699, 874–895, 907–912, 1259–1268, 1284).** One child represents the execution's entire process boundary, including surviving tool processes. `Stopping` means termination is outstanding, not that an adapter can reattach. `stopped` may occur while down (Windows Job Object termination on close) or during startup (Linux/macOS process-group cleanup). The model assumes atomic publication and verification of process identity and accurate stop completion. It does not check PID reuse, OS signaling, descendant discovery, user-home isolation or real process APIs.

### Fixed instances

- **C — control_plane:** workers A/B, two job slots, four grant identities shared between the jobs, one modeled PR, one retained reply context. Initially a new job, or a continuation from an archived question with or without a PR; the archived checkpoint consumes G1. Each grant names a lease/execution pair. Independent jobs allocate from opposite ends of the pool; only equality matters here. `Original` and `Other` identify live creation keys; `Fresh` probes a distinct admission without adding a third job. Report keys distinguish the first accepted key from a different one per execution and operation. Socket membership can change independently. No unbounded chain of continuations is explored.
- **D — dispatch:** workers A/B with capacities 4/2, three matching jobs, four grants. Small/Medium/Large have weights 1/2/3, priorities 50/100/100 and increasing ID order. All three roles are available on each claim. A batch must fit the remaining identity pool in full. Matching is fixed; tags and worker registration are not varied. Jobs have distinct weights, so equal-weight ties between different jobs are not exercised.
- **N — connection:** A/B, jobs X/Y initially assigned to A, two unit slots per worker, two socket identities per worker plus closed. The job and current holder identify a lease here. Outstanding renewals can be answered in either order. Duplicate delivery applies one copy while retaining the outstanding call; answer loss differs from a server-side socket drop. This is not an unbounded message queue. Server presence and client belief may temporarily differ.
- **S — supervision:** A/B, one job, three grants, one process boundary and workspace record per worker. A starts preparing G1. `Restarting` distinguishes unconfirmed startup from an ordinary `Offline` worker, which can still recover hangs. The concurrent instance uses `RESUME_LIMIT = 2`; the production limit of five is tested separately. Publication is represented by acceptance, checkpoint saving and release, not by forge actions. `publishing` becomes true in one step with the saved checkpoint, so an expiry before that step requeues the job. A takeover either continues publication or fails for lack of a diff; which one is a free choice here, and `publication.qnt` models the reason.
- **P — publication:** A/B, one live continuation and one archived asking context, three grants, one PR, base or draft starting commit, at most one external commit and one successful worker push per grant. The completion or input-required intent is fixed for each run, including a replacement that starts over. Checkpoint content is absent, omitted diff, empty diff or changes. `PUBLICATION_RETRIES = 1` in the graph; the production limit of three is tested separately. No socket generations or agent supervision are included.

### How to read the property results

Each row identifies the instance, method, backend, result and time. Times are shared command wall times, **not additive per property**. The named instance's bounds, method's trust surface and corresponding command below apply to every property in its section.

- **TLC / checked:** every reachable state of the stated finite instance satisfied the named invariant, starting at `init` and taking `step` without a step limit. Trust: Quint 0.35.1, Apalache 0.62.4's translation to TLA+, OpenJDK 27.0.1.1 and TLC, including state fingerprinting. The largest actual-fingerprint collision estimates reported were 1.3e-5 for the direct model searches (connection) and 5.0e-5 for the additional test-module searches (`connection_test`). No state constraints, fairness assumptions or induction hypotheses were supplied.
- **Witness / reached:** a named `quint test` run explicitly expected the observation at a particular state. This establishes existence, not inevitability. The selected actions follow the model's initial and transition alternatives; a direct function check is not counted as a reachable transition.
- **Regression / tested:** the stated inputs and schedules passed. Trust for both witnesses and regressions: Quint's frontend, Rust evaluator and the specified actions and expectations, not a solver or an implementation. Shared run prefixes select concrete inputs. The alternatives inside supervision's `cleanup` have mutually exclusive phase guards; Quint repeats some such tests under its default sampling policy, but they have a single enabled outcome. Counts are named tests, not repetitions.
- **Induction / cannot be checked yet:** the recorded Gate 3 Veil probes refused translation before establishing the initial obligation. Their separate provenance and commands are below. Hand-written Lean proofs were excluded by owner choice.

## Property results

| Instance | Property                  | Method / backend         | Result  | Time (s) |
| -------- | ------------------------- | ------------------------ | ------- | -------: |
| C        | `exclusivePr`             | Exhaustive / TLC         | checked |   34.317 |
| C        | `pairedGrants`            | Exhaustive / TLC         | checked |   34.317 |
| C        | `lifecycle`               | Exhaustive / TLC         | checked |   34.317 |
| C        | `publicationEvidence`     | Exhaustive / TLC         | checked |   34.317 |
| C        | `continuation`            | Exhaustive / TLC         | checked |   34.317 |
| C        | `startReplay`             | Exhaustive / TLC         | checked |   34.317 |
| C        | `checkOrder`              | Exhaustive / TLC         | checked |   34.317 |
| C        | `revivedCandidate`        | Witness / Quint Rust     | reached |    3.142 |
| C        | `takeover`                | Witness / Quint Rust     | reached |    3.142 |
| C        | `requeuedPublication`     | Witness / Quint Rust     | reached |    3.142 |
| C        | `cancellingStart`         | Witness / Quint Rust     | reached |    3.142 |
| C        | `answered`                | Witness / Quint Rust     | reached |    3.142 |
| C        | `resumed`                 | Witness / Quint Rust     | reached |    3.142 |
| C        | Control-plane regressions | Regression / Quint Rust  | tested  |    3.142 |
| D        | `exclusive`               | Exhaustive / TLC         | checked |    8.913 |
| D        | `capacityRespected`       | Exhaustive / TLC         | checked |    8.913 |
| D        | `orderedClaims`           | Exhaustive / TLC         | checked |    8.913 |
| D        | `batch`                   | Witness / Quint Rust     | reached |    0.967 |
| D        | `displaced`               | Witness / Quint Rust     | reached |    0.967 |
| D        | `lost`                    | Witness / Quint Rust     | reached |    0.967 |
| D        | `blocked`                 | Witness / Quint Rust     | reached |    0.967 |
| D        | `bypass`                  | Witness / Quint Rust     | reached |    0.967 |
| D        | `oversize`                | Witness / Quint Rust     | reached |    0.967 |
| D        | Dispatch regressions      | Regression / Quint Rust  | tested  |    0.967 |
| N        | `confirmationGate`        | Exhaustive / TLC         | checked |   99.732 |
| N        | `cleanup`                 | Exhaustive / TLC         | checked |   99.732 |
| N        | `confirmingBoth`          | Witness / Quint Rust     | reached |    1.676 |
| N        | `cancelFanout`            | Witness / Quint Rust     | reached |    1.676 |
| N        | `superseded`              | Witness / Quint Rust     | reached |    1.676 |
| N        | `serverDrop`              | Witness / Quint Rust     | reached |    1.676 |
| N        | `displaced`               | Witness / Quint Rust     | reached |    1.676 |
| N        | `stopping`                | Witness / Quint Rust     | reached |    1.676 |
| N        | Connection regressions    | Regression / Quint Rust  | tested  |    1.676 |
| S        | `processSafety`           | Exhaustive / TLC         | checked |   14.162 |
| S        | `resumeSafety`            | Exhaustive / TLC         | checked |   14.162 |
| S        | `durableOutcome`          | Exhaustive / TLC         | checked |   14.162 |
| S        | `offlineSteer`            | Witness / Quint Rust     | reached |    8.604 |
| S        | `offlineHang`             | Witness / Quint Rust     | reached |    8.604 |
| S        | `waiting`                 | Witness / Quint Rust     | reached |    8.604 |
| S        | `confirmedCrash`          | Witness / Quint Rust     | reached |    8.604 |
| S        | `exhausted`               | Witness / Quint Rust     | reached |    8.604 |
| S        | `missingSession`          | Witness / Quint Rust     | reached |    8.604 |
| S        | `durable`                 | Witness / Quint Rust     | reached |    8.604 |
| S        | `cancelRace`              | Witness / Quint Rust     | reached |    8.604 |
| S        | `displaced`               | Witness / Quint Rust     | reached |    8.604 |
| S        | `staleStop`               | Witness / Quint Rust     | reached |    8.604 |
| S        | `takeover`                | Witness / Quint Rust     | reached |    8.604 |
| S        | Supervision regressions   | Regression / Quint Rust  | tested  |    8.604 |
| S        | Five-resume boundary      | Pure inputs / Quint Rust | tested  |    8.604 |
| P        | `preservedHistory`        | Exhaustive / TLC         | checked |   14.585 |
| P        | `safeDeletions`           | Exhaustive / TLC         | checked |   14.585 |
| P        | `evidence`                | Exhaustive / TLC         | checked |   14.585 |
| P        | `continuation`            | Exhaustive / TLC         | checked |   14.585 |
| P        | `retryBound`              | Exhaustive / TLC         | checked |   14.585 |
| P        | `pushedStage`             | Witness / Quint Rust     | reached |    2.476 |
| P        | `takeover`                | Witness / Quint Rust     | reached |    2.476 |
| P        | `twice`                   | Witness / Quint Rust     | reached |    2.476 |
| P        | `competing`               | Witness / Quint Rust     | reached |    2.476 |
| P        | `collision`               | Witness / Quint Rust     | reached |    2.476 |
| P        | `recovered`               | Witness / Quint Rust     | reached |    2.476 |
| P        | `exhausted`               | Witness / Quint Rust     | reached |    2.476 |
| P        | `unrecoverable`           | Witness / Quint Rust     | reached |    2.476 |
| P        | `finished`                | Witness / Quint Rust     | reached |    2.476 |
| P        | Publication regressions   | Regression / Quint Rust  | tested  |    2.476 |
| P        | Three-retry boundary      | Pure inputs / Quint Rust | tested  |    2.476 |

## C. Control plane

[Model](control_plane.qnt) · [Regression and witness runs](control_plane_test.qnt) · Design §§5.3, 5.4, 5.8, 5.10, 5.11, 5.15. Line references throughout are to `docs/design/v0.md`.

### `exclusivePr` — checked

At most one unfinished job owns the modeled PR, whether targeted, verified or inherited through a reply. Lines 81, 516, 617–620, 1312–1317.

### `pairedGrants` — checked

Every job with a nonempty current grant points to an issued allocation for that job. This is a forward reference check, not a requirement that historical allocations remain current. Lines 251–274, 338, 386–404.

### `lifecycle` — checked

Terminal status is equivalent to a settled or revoked lease. An expired job is publishing exactly when its stage is checkpoint uploaded or later, and queued otherwise. Cancelling requires an active lease. Running requires the current start; publishing requires a work execution. Cancellation leaves terminal jobs unchanged, and revocation implies cancellation. Lines 319–404, 1075–1078, 1148–1158.

### `publicationEvidence` — checked

Every publication stage has a recorded start for its work. The first stage belongs to the current grant and has no stored checkpoint; every later stage has that work's checkpoint. Completed and input-required jobs settle only from an uploaded checkpoint or a verified PR. Lines 299, 330–332, 350–375, 590, 617–623.

### `continuation` — checked

A reply in the second slot refers to the first job's question. A resume requires a retained reply. Two continuations of the same answer require at least one failed or cancelled predecessor. A stored answer rejects another fresh reply, retains the asking PR, and permits resume when the second slot is deleted. A live continuation inheriting that PR blocks a fresh conflicting target. Lines 323–325, 340, 511–516, 1310–1330.

### `startReplay` — checked

For an active lease with its current start recorded, same-key start replay preserves the job. It answers `not_connected` without a socket, `cancelling` during cancellation, otherwise `ok`. Lines 538–554, 591–596, 1155.

### `checkOrder` — checked

For every issued grant, read-only `decide` probes check these precedence boundaries (lines 557–598, 616–626, 802–814, 1340–1345):

1. Malformed finish content gives `bad_request` even with a due deadline.
2. A missing socket gives `not_connected` before ownership, including a wrong sender.
3. A connected wrong owner gives `no_such_execution`. Checks 1–3 neither renew nor change the job.
4. A due deadline expires a live lease or cancels a cancelling job before operation-specific checks.
5. Settled finish replays `ok` for the original key or `bad_request` for another key, before stale-lease rejection.
6. Reassigned or revoked finishes and settled renewals are stale; expired non-renewal probes are refused.
7. An invalid finish reason under an active lease gives `bad_terminal` without losing renewal or changing the job.
8. A valid failed result settles the active execution and job.

`readAccess` checks the holder's execution choices (none and G1–G4 when connected), plus foreign and disconnected probes. A claim names at most one readable execution. Authorization precedes stale/expired refusal. A live authorized read renews without modifying the job and always finds its checkpoint, so the absent answer is unreachable in this model.

`claimScope` checks what the current grant was given. A takeover names only the work it recovers, and its start is refused `bad_terminal` with renewal and no job change. Any other claim names only the execution that asked, if there is one. A failed job no longer records the recovered work, so this check skips it. Lines 546, 1080–1083.

The invariant checks these representatives in all reachable states, not a Cartesian product of every request field. Unknown grants and additional content errors are covered by tests.

### Witnesses — reached

| Observation           | Executable trace and observed state                                                                                                                                                 |
| --------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `revivedCandidate`    | `revivePriorStatusTest`: claim → expire → queued with expired lease → renew. Repeat after start, after publication begins and after its checkpoint; each restores its prior status. |
| `takeover`            | `takeoverCannotRestartTest`: A starts, publishes and uploads → expiry → B acquires the active lease for A's work.                                                                   |
| `requeuedPublication` | `uncheckpointedReassignmentTest`: A starts and publishes → expiry before the upload → queued with the stage retained → B's claim starts over.                                       |
| `cancellingStart`     | `cancelBeforeStartTest`: claim → cancel → start recorded while still cancelling → confirm cancellation.                                                                             |
| `answered`            | `oneReplyTest`: start → publish → checkpoint → ask → reply creates the second job from G1.                                                                                          |
| `resumed`             | `resumeDeletedReplyTest`: ask on a verified PR → reply → delete continuation → clear competing target → resume the retained reply.                                                  |

### Regression claims — tested

- `validationPrecedenceTest`, `renewalOnRefusalTest`, `settlementReplayTest`: unknown or mismatched execution, malformed and disconnected requests, agent refusal, due expiry, valid settlement and key-only replay return the specified answers. A different finish reason with the same key still replays. Lines 532–564, 574–626.
- `startReplayDuringCancelTest`, `cancelDeadlineTest`, `queuedCancelTest`: start → cancellation → publication can win; expiry during cancellation instead revokes permanently; cancellation after requeue prevents revival. Lines 339–358, 1148–1158.
- `earlyUploadReplayTest`: an early upload alone does not publish. Publication then enters checkpoint uploaded at once, and replaying the upload cannot rewind a push. Lines 299, 350, 363, 590–596.
- `uncheckpointedReassignmentTest`, `takeoverCannotRestartTest`, `repeatedTakeoverTest`: reassignment before the upload discards the first execution's progress, and the replacement needs its own checkpoint. A replacement in publishing cannot start or begin publication again, but can finish the recovered work. Two replacements preserve G1 work, and a fourth grant finishes the verified work. Lines 338, 369–373, 546, 1075–1091.
- `prConflictTest`, `deleteReleasesKeysTest`, `expiredIsNotUnclaimedTest`: an unfinished PR target blocks verification until it ends. Deleting a never-claimed job releases its key and reservation; expiry does not restore deletion rights. Lines 323–325, 340, 511–516, 620.
- `prConflictTest`, `oneReplyTest`, `resumeDeletedReplyTest`: a live key replays its job only on the creation method that made it, and is refused on another. A new job is the same method with or without a target PR; reply and resume are separate methods. Lines 510–515.
- `resumeArchivedReplyTest`, `resumeAfterFailureTest`, `continuationReadScopeTest`: deletion, failure or cancellation allow another resume. A continuation requeued before its checkpoint reads the asking execution again. Once taken over in publishing, it reads the recovered work and not the asking execution. A new question settles the continuation. Lines 1080–1083, 1310–1345.

## D. Dispatch

[Model](dispatch.qnt) · [Regression and witness runs](dispatch_test.qnt) · Design §§5.3, 5.4, 5.7, 5.8.

### `exclusive` — checked

For each job, at most one grant has a life other than reassigned, including a finished grant. Lines 65–68, 261, 395–401, 724–729.

### `capacityRespected` — checked

The combined weight of a worker's held and unanswered grants fits its capacity; each belongs to that worker. Lines 614–615, 716–729.

### `orderedClaims` — checked

For both workers and every role with free slots, selection fits the budget and excludes a still-held last attempt. An eligible omission must not fit after earlier picks, or follow an earlier blocker for a blocking role. Neutral and heavy cannot pick past a skipped eligible job. The ordering relation is shared with selection; the concrete order examples below test it independently. Lines 415–418, 716–749.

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

`heavyBlocksTest` selects Large first and blocks Small behind Medium. `onePendingClaimTest` rejects a concurrent claim. `reviveBeforeReassignmentTest` renews the expired grant before a rival claim. `delayedGrantTest` lets the old answer arrive after reassignment; renewal drops only the stale grant. Lines 415–418, 614–615, 724–749, 810–814.

## N. Connection

[Model](connection.qnt) · [Regression and witness runs](connection_test.qnt) · Design §§5.5–5.9, 5.14.

`children` tracks process boundaries that have not yet stopped, not session identity. Startup completes residual cleanup atomically before socket open. It preserves held slots and pending reports. The final confirmation models a fresh process for each `StartPending` or `Working` slot; cancelled and discarded slots do not restart. Session availability and retry exhaustion are separate supervision decisions.

Socket names are relative to each registration. On client disconnect or crash there are no pending renewals or stored socket IDs in messages. A remaining server socket is named `Left`, never confused with `Closed`. Its replacement is `Right`. Both current and delayed closes remain possible; only equality with the registered socket matters. This removes permutations of abandoned socket names, not delivery orders or server/client disagreement. Lines 638–645, 785–792, 907–912.

### `confirmationGate` — checked

Pending renewals are a subset of held work. Confirming requires a nonempty batch; disconnected or down clients have none. Outside connected mode the worker cannot request work, report a start or finish cancellation. Lines 638–645, 785–798, 815–823.

### `cleanup` — checked

An unstopped process cannot occupy a vacant slot. Discarded work has neither pending reports nor pending renewals. The directed tests also exercise stop-before-release, startup cleanup and delayed close. Lines 498–503, 719–721, 835, 885–895, 995–997, 1268.

### Witnesses — reached

| Observation      | Executable trace and observed state                                                                                                                                                 |
| ---------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `confirmingBoth` | `reverseConfirmationTest`: disconnect A → reopen → both renewals pending → Y answers first → reporting still blocked until X answers.                                               |
| `superseded`     | Same run: the replacement socket is Right → delayed close of Left leaves Right active → reports succeed.                                                                            |
| `cancelFanout`   | `cancelReplayTest`: notify cancellation of X → renew both X and Y → stop X → deliver a duplicate finish → settle once and release X.                                                |
| `serverDrop`     | `missingSocketTest`: server closes Left while A believes it is connected → start receives `not_connected` → reconnect, confirm, retry.                                              |
| `displaced`      | `stopBeforeReleaseTest`: X expires → B claims it → both workers have an X child.                                                                                                    |
| `stopping`       | Same run: A's stale report marks discard with the child still present → stop → destroy → only B's child remains for X. `restartDiscardTest` takes the startup cleanup path instead. |

### Regression claims — tested

- `confirmationRefusedTest`, `duplicateRenewalTest`, `expiredReportTest`: failed confirmation disconnects, a duplicate can revive the server lease before local acknowledgement, and an expired report waits for renewal. Lines 498–503, 785–792, 829–837.
- `controlRestartTest`: control restart loses sockets, not leases or worker processes. `daemonRestartTest`: one start is acknowledged, one is pending → daemon crashes → startup drains residuals but retains both slots → lost renewal keeps both stopped → a delayed close misses the replacement → only the final confirmation restarts work. Lines 599–604, 638–645, 874–880, 907–912, 1284, 1289.
- `restartDiscardTest`, `restartCancelTest`: startup stops discarded work before destruction and preserves a pending cancellation. Confirmation restarts only the other job; cancellation settles without another agent. Lines 835, 940–949, 995–997, 1168–1171.
- `noClaimBeforeReconnectTest`, `lostBatchExpiresTest`, `emptyClaimTimeoutTest`, `timeoutPreservesHeldWorkTest`: unanswered claims disconnect even for an empty batch. Granted leases survive a lost answer. Reopening confirms only known work before another claim. Lines 611–615, 728–729, 815–823.
- `staleChildBlocksCleanupTest`, `downCannotStopDiscardTest`, `downCannotStopCancelTest`, `lostNoticeTest`: no release with a process present, no daemon-issued stop while down, and a lost cancellation notice still permits discovery through a reply and revocation by expiry. Lines 673–680, 874–895, 1148–1158, 1282.

## S. Supervision

[Model](supervision.qnt) · [Regression and witness runs](supervision_test.qnt) · Design §§5.8, 5.9, 5.10, 5.11, 5.13, 5.14.

### `processSafety` — checked

Every running or stopping child retains a created workspace and a nonfree grant. A child is running exactly in `Executing` or `Steering`. No child is running while the daemon is down or restarting. Once a checkpoint is saved for publication, the current holder has no execution agent and is recovering, finishing or failing. A current holder recovers only such a publication. Lines 874–895, 907–912, 966–997, 1075–1094, 1268, 1284.

### `resumeSafety` — checked

The consecutive count never exceeds two in this graph. Positive counts require a session; steering requires a resume. Both crash phases require a session and remaining retries. A confirmed crash is online, and a crash waiting for confirmation has no running child. A lost connection invalidates crash confirmation. Lines 817–823, 829–837, 907–912, 935–952, 966–982.

### `durableOutcome` — checked

A usable result or question is finishing, an unusable outcome or unsolicited harness error is failing, and a discarded execution has no running child or retained outcome. A current finishing execution with a saved workspace is publishing, not cancelling. Lines 897–924, 940–952, 984–992, 1143–1164.

### Witnesses — reached

| Observation      | Executable trace and observed state                                                                                                                                                                                       |
| ---------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `offlineHang`    | `consecutiveHangsTest`: announce a session → disconnect → detect an idle agent offline.                                                                                                                                   |
| `offlineSteer`   | Same run: stop and resume → a tool hangs → stop and resume offline into steering.                                                                                                                                         |
| `exhausted`      | Same run: steer without progress → another hang at count two → fail rather than resume again.                                                                                                                             |
| `waiting`        | `restartExecutingTest`: daemon loss interrupts a recorded session → `CrashWaiting` with `Stopping` → startup drains residuals while still unconfirmed. `crashRequiresConfirmationTest` covers a disconnected child crash. |
| `confirmedCrash` | `disconnectInvalidatesConfirmationTest`: renew → confirmation → disconnect invalidates it → renew again → resume. `restartExecutingTest` confirms after startup, then resumes once in the same workspace.                 |
| `missingSession` | `missingSessionTest`, `restartWithoutSessionTest`: child or daemon loss before session announcement → stop in `Failing` → clean up and report failure.                                                                    |
| `durable`        | `recordedBeforeCancelTest`: record usable outcome → cancel → confirm → daemon crashes with outcome retained → restart → stop → confirm → publish without resuming.                                                        |
| `cancelRace`     | `publishBeforeExpiryTest`: confirm cancellation → result arrives during stop → usable outcome coexists with cancelling authority before publication.                                                                      |
| `displaced`      | `restartDuringDiscardTest`: A runs → expire → B claims → A still runs on the old grant.                                                                                                                                   |
| `staleStop`      | Same run: A renews → stale response requests stop → restart preserves discard → stop completes before cleanup.                                                                                                            |
| `takeover`       | `recoverPublicationTest`: A saves its checkpoint → expire → B claims → B is recovering without a child while publication stays recorded.                                                                                  |

### Regression claims — tested

- `restartRequiresStopTest`, `restartRequiresConfirmationTest`, `restartExecutingTest`: startup cannot renew before residual termination or resume before confirmation. The confirmed resume keeps the grant and session, incrementing the count from zero to one. `restartSteeringTest` stops while down instead, then confirms and resumes from count one to two without steering again. Lines 876–880, 907–912, 949, 969–980, 1284.
- `restartWithoutSessionTest`, `restartAtLimitTest`: missing session or exhausted retries lead to `Failing`, not another run. Only the case with a session saves a checkpoint before destruction and the failure report. `restartPreparingTest` preserves preparation and starts once after confirmation. Lines 907–912, 935–952, 961–970.
- `restartHungAgentTest`, `restartHungToolTest`, `restartLostRenewalTest`: the recorded stop reason survives startup; only the tool case steers. An unanswered startup renewal cannot enable offline recovery. An ordinary network outage still permits hang recovery. Lines 817–823, 926–933, 940–949, 976–982.
- `downCannotStartSessionTest`, `downCannotProgressTest`, `downCannotRecordResultTest`, `downCannotRecordFailureTest`, `downCannotResumeTest`, `downCannotDestroyTest`: a down daemon cannot announce a session, reset retries, record outcomes, resume or destroy, even though OS termination can complete. Lines 876–880, 894–912, 1268, 1284.
- `unsupportedModelTest`, `preparationFailureTest`, `unusableResultTest`: failures take the appropriate cleanup path without publishing. `progressResetsCountTest` distinguishes agent progress from steering. `lateResultCannotReplaceErrorTest` and `errorSurvivesRestartTest` preserve unsolicited errors. A result can instead win a pending hang stop in `resultDuringHangStopTest`. Lines 406–413, 867–870, 914–924, 935–952, 985.
- `restartCancellationTest`, `cancelCleanupTest`, `cancelExpiryTest`: recorded cancellation survives restart; without a usable result, cleanup or expiry releases cancellation. With a usable result, publication can win, a later expiry leaves the lease expired and renewal resumes publication. `lostReplyStillBlocksCancelTest` and `retryAfterLostPublicationReplyTest` exercise that distinction without the acknowledgement. Lines 354–358, 370–372, 940–949, 1143–1173.
- `uncheckpointedExpiryTest`: a result that expires before its checkpoint is saved leaves an ordinary claim, which prepares and starts an agent. Lines 369, 1075–1078.
- `takeoverCannotStartTest`, `takeoverBlocksCancelTest`, `recoverPublicationTest`, `recoverWithoutDiffTest`: a takeover cannot start an agent or be cancelled. It finishes the publication, or fails when nothing can be restored, and the displaced worker then discards its copy. Lines 959, 988–990, 1080–1094, 1150.
- `lostTakeoverTest`, `restartRecoveringTest`: a takeover whose claim answer is lost, or whose daemon restarts, is still a recovery and never a new run. Lines 907–912, 988–990, 1080–1083.
- `staleChildBlocksCleanupTest`, `staleStopRejectsResultTest`, `restartDuringDiscardTest`, `delayedResultAfterTwoClaimsTest`: no premature cleanup, no outcome after a stale stop, no restart of discarded work and no late result accepted from a displaced grant after another lost claim. Lines 810–814, 835, 946–949, 974–997.

### Five-resume boundary — tested

`productionResumeLimitTest` calls `canResume(count, 5)` for each count 0–4 (allowed), 5 and 6 (refused). This checks the production decision at and around exhaustion, not all interleavings with a five-resume counter. Lines 935–938.

## P. Publication

[Model](publication.qnt) · [Regression and witness runs](publication_test.qnt) · Design §§5.2, 5.10, 5.15.

### `preservedHistory` — checked

The modeled tip and its ancestors comprise exactly the set of known commits; competing pushes cannot silently remove a known commit from branch history. Lines 106, 1049–1051, 1116–1119, 1129–1131.

### `safeDeletions` — checked

Every revision with a work trailer has exactly the modeled agent deletion, not the additional publisher deletion. This is over the two symbolic files, not arbitrary file contents. Lines 1049–1059, 1113.

### `evidence` — checked

An active job that has not begun publication names no work. Publication without a checkpoint always belongs to the active holder. A pushed stage names a commit in history with the original work trailer. Uploaded and pushed stages require a nonmissing checkpoint for that work. A verified PR has the requested draft/ready state or has subsequently closed. Completed/input-required settlement needs a verified PR, or an uploaded checkpoint with an empty diff, and agrees with the selected intent. An omitted diff that was never pushed therefore cannot settle either way. Lines 299, 330–332, 1071–1094, 1133–1136.

### `continuation` — checked

A worker reaching `Begin` has restored the answered session and the asking commit. An inherited draft target has a nonmissing PR. This predicate does not require the PR to remain open forever. Lines 1312–1314, 1333–1343.

### `retryBound` — checked

Neither worker's consecutive publication retry count exceeds one in the concurrent graph. The production boundary is a separate function test. Lines 1114–1123, 1129–1131.

### Witnesses — reached

| Observation     | Executable trace and observed state                                                                                                                                                                        |
| --------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `pushedStage`   | `normalPublicationTest`: restore answered session → begin → upload changes → prepare → push → acknowledge C1 as branch pushed.                                                                             |
| `finished`      | Same run: read missing PR → open → verify → report PR → finish. The PR report alone leaves the lease active.                                                                                               |
| `takeover`      | `lostReadIsNotAbsenceTest`: checkpoint G1 → expire → B claims G1 work and inspects the branch before restoring it.                                                                                         |
| `twice`         | `twiceReplacedTest`: checkpoint G1 → B takes over → A learns displacement → B expires → A takes G3 → restore, push C3 with G1 trailer.                                                                     |
| `competing`     | `operatorMergeTest`: prepare → external push changes the tip → refused push → merge resets retries → successful push retains the external parent.                                                          |
| `collision`     | `concurrentOpenTest`: both read missing PR → displaced A opens → B still intends to open → collision → reread, update and verify the same PR.                                                              |
| `recovered`     | `recoverUnreportedPushTest`: A's push succeeds without a reply → external tip advances → B finds C1 by G1 trailer and reports it under G2.                                                                 |
| `exhausted`     | `rejectExtraDeletionTest`: extra deletion refused → retry also refused → failure without changing the branch. `closedPrTest` reaches failure on a closed PR.                                               |
| `unrecoverable` | `omittedDiffTest`: upload without a diff → expire → B finds neither a push nor a diff → failure without a retry, a branch change or a PR. `missingCheckpointTest` gets there through an absent checkpoint. |

### Regression claims — tested

- **Before the checkpoint:** `uncheckpointedExpiryTest` expires during publishing, after which B starts as a continuation and publishes its own work. `revivePublicationTest` renews before reassignment and restores publication only if the holder had begun it. `lostUploadReplyTest` retains the omitted-diff payload on retry. Lines 290–299, 343, 590–596, 810–812, 1075–1078.
- **Checkpoint uploaded:** `omittedDiffTest` and `missingCheckpointTest` report failure when neither a push nor a diff is found. `omittedDiffAfterPushTest` still recovers an unreported push. `lostReadIsNotAbsenceTest` retains the read and restores on a later answer. `emptyDiffTest` skips push and PR. `unrelatedPushTest` rejects a tip change without a work trailer. Lines 1083–1091, 1105–1109.
- **Branch pushed:** `branchTakeoverTest` inspects, verifies the PR and finishes without another push. **PR created:** `verifiedTakeoverTest` inspects and goes straight to finish. `lostPushResponseTest` looks for the trailer; `lostPushReportTest` retries the report instead of pushing again. Lines 1071–1094, 1109–1111.
- `livePublisherRaceTest`: both workers prepare → displaced A pushes → B merges and pushes → A's late report is discarded → B records C2. Both commits survive. Lines 106, 810–814, 1116–1119, 1129–1131.
- `resumeDraftWithoutPushTest`: restore the asking session and draft commit → empty diff → takeover updates the existing PR to ready without pushing. `draftCreationAndRecoveryTest`: ask with changes → open a draft but lose the answer → reread and verify → takeover finishes input-required. `questionWithoutChangesTest` creates no PR. Lines 1102–1103, 1133–1136, 1297–1300, 1333–1338.

### Three-retry boundary — tested

`productionPublicationRetriesTest` calls `canRetry(count, 3)` at 0, 1 and 2 (allowed), 3 and 4 (refused). The initial attempt is separate. Merge-success reset and exhaustion are tested on the smaller concurrent instance, not an exhaustive three-retry graph. Lines 1114–1123, 1129–1131.

## Automatic induction — cannot be checked yet

The Gate 3 fail-fast probes each stopped at the first unsupported fold dependency, before establishing the initial-state obligation. These are **encoding refusals**, not counterexamples. They are historical evidence from `2026-12-27-gate3-reset`, before the four-model audit corrections; only dispatch was unchanged by those corrections. They are not new induction results for the revised four files. No further induction probes were run after refusal. An induction result would rely on Quint's Lean embedding, Veil and its SMT solver; no solver result is relied on here.

| Module / first invariant       | Method / backend | Result                | Unsupported dependency | Wall time |
| ------------------------------ | ---------------- | --------------------- | ---------------------- | --------: |
| `control_plane.exclusivePr`    | Induction / Veil | cannot be checked yet | `with`                 |   3.557 s |
| `dispatch.exclusive`           | Induction / Veil | cannot be checked yet | `keys`                 |   2.751 s |
| `connection.confirmationGate`  | Induction / Veil | cannot be checked yet | `with`                 |   2.936 s |
| `supervision.processSafety`    | Induction / Veil | cannot be checked yet | `with`                 |   3.131 s |
| `publication.preservedHistory` | Induction / Veil | cannot be checked yet | `matchVariant`         |   3.359 s |

Exact diagnostic form: `quint_module: an uncertified fold dependency <dependency> is not supported`. The historical commands were:

```sh
quint verify .quint/specs/nirvana/control_plane.qnt --main control_plane --backend veil --inductive-invariant exclusivePr --invariants exclusivePr
quint verify .quint/specs/nirvana/dispatch.qnt --main dispatch --backend veil --inductive-invariant exclusive --invariants exclusive
quint verify .quint/specs/nirvana/connection.qnt --main connection --backend veil --inductive-invariant confirmationGate --invariants confirmationGate
quint verify .quint/specs/nirvana/supervision.qnt --main supervision --backend veil --inductive-invariant processSafety --invariants processSafety
quint verify .quint/specs/nirvana/publication.qnt --main publication --backend veil --inductive-invariant preservedHistory --invariants preservedHistory
```

## Reproduction

Run from the repository root. `mise run quint` runs every typecheck and suite, and `mise run quint:tlc <model>` adds that model's search. The commands below are the ones they wrap, plus the two test-module searches. Each named safety property uses its module's full invariant command. The default entry points are `init` and `step`. Run searches serially, each with a 120-second wall limit including translation. The listed localhost ports were free at invocation; choose another free port if needed. A timeout is not completion. Require exit 0, TLC's completion message, zero states left on queue and no violation.

```sh
timeout --kill-after=5s 120s quint verify .quint/specs/nirvana/control_plane.qnt --main control_plane --backend tlc --server-endpoint localhost:59907 --invariants exclusivePr pairedGrants lifecycle publicationEvidence continuation startReplay checkOrder
timeout --kill-after=5s 120s quint verify .quint/specs/nirvana/dispatch.qnt --main dispatch --backend tlc --server-endpoint localhost:44691 --invariants exclusive capacityRespected orderedClaims
timeout --kill-after=5s 120s quint verify .quint/specs/nirvana/connection.qnt --main connection --backend tlc --server-endpoint localhost:39419 --invariants confirmationGate cleanup
timeout --kill-after=5s 120s quint verify .quint/specs/nirvana/supervision.qnt --main supervision --backend tlc --server-endpoint localhost:49149 --invariants processSafety resumeSafety durableOutcome
timeout --kill-after=5s 120s quint verify .quint/specs/nirvana/publication.qnt --main publication --backend tlc --server-endpoint localhost:55301 --invariants preservedHistory safeDeletions evidence continuation retryBound
timeout --kill-after=5s 120s quint verify .quint/specs/nirvana/connection_test.qnt --main connection_test --backend tlc --server-endpoint localhost:50949 --invariants confirmationGate cleanup
timeout --kill-after=5s 120s quint verify .quint/specs/nirvana/supervision_test.qnt --main supervision_test --backend tlc --server-endpoint localhost:33629 --invariants processSafety resumeSafety durableOutcome
```

The test command for an instance covers all its `*Test` runs, including the observation and threshold rows. To isolate a witness, append `--match '^reverseConfirmationTest$'` to the connection command, or substitute the corresponding test name and module.

```sh
quint typecheck .quint/specs/nirvana/control_plane.qnt
quint typecheck .quint/specs/nirvana/dispatch.qnt
quint typecheck .quint/specs/nirvana/connection.qnt
quint typecheck .quint/specs/nirvana/supervision.qnt
quint typecheck .quint/specs/nirvana/publication.qnt
quint typecheck .quint/specs/nirvana/control_plane_test.qnt
quint typecheck .quint/specs/nirvana/dispatch_test.qnt
quint typecheck .quint/specs/nirvana/connection_test.qnt
quint typecheck .quint/specs/nirvana/supervision_test.qnt
quint typecheck .quint/specs/nirvana/publication_test.qnt

quint test .quint/specs/nirvana/control_plane_test.qnt --main control_plane_test
quint test .quint/specs/nirvana/dispatch_test.qnt --main dispatch_test
quint test .quint/specs/nirvana/connection_test.qnt --main connection_test
quint test .quint/specs/nirvana/supervision_test.qnt --main supervision_test
quint test .quint/specs/nirvana/publication_test.qnt --main publication_test

sha256sum .quint/specs/nirvana/*.qnt
sha256sum docs/design/v0.md
jj diff --stat docs/design/v0.md
```

The design diff reported `0 files changed, 0 insertions(+), 0 deletions(-)`. Scratch evidence for control plane, supervision and publication is under `.quint/verification/2026-12-27-forward-only/`: `typecheck-<module>.log`, `test-<module>_test.log`, `tlc-<module>.log` and `sha256.log`. The matching mise searches are in `2026-12-27-143813/` beside it. Connection evidence is in `2026-12-27-daemon-restart/`, where two preliminary searches before socket renaming timed out; neither contributes to the results. The dispatch TLC log is in `2026-12-27-gate4/`. Historical Veil refusals are in `2026-12-27-gate3-reset/induction-<module>-<invariant>.log`.

### File identity

SHA-256 identifies the design and working-copy inputs. The sync changed control plane, supervision, publication and their three suites, and is uncommitted.

```text
a8febd036633d3d695e4cee1aa5ae1b43de69b2fcb2c695714d63e752340c240  docs/design/v0.md
0f94bb47836aa7a9ca62735cc205dda080336a442d748ef7eb3206d223c56a0b  .quint/specs/nirvana/connection.qnt
fe4173f84ab088d19f7b34149be82f85baef44d24751318fcfd042898ddb6f8f  .quint/specs/nirvana/connection_test.qnt
35a1aec5ccbf9c2f21c605c4a003d2d6571bcca628d3d8d184ca955bf5b9db6f  .quint/specs/nirvana/control_plane.qnt
6431986218c6fa8ba9333e7e31069b7153387ceaf9526df82777296eda832e13  .quint/specs/nirvana/control_plane_test.qnt
43d3bb3f0a9273ea8b018d464117414f699d2eaac52477b48f2a2d8c562276fe  .quint/specs/nirvana/dispatch.qnt
8573fd95ebc6b53bf7b7d5930aab19595e6f8ec589989fab2c76d1ee6d38fd1b  .quint/specs/nirvana/dispatch_test.qnt
65be6ef6a25eff113f985af77a940fdb0365a4db76c1e22bb913448e5913f66b  .quint/specs/nirvana/publication.qnt
a4a78f7b29ef85472fe0b6c9d7c19e564bd4498d75f59f9af146cb5e7741c687  .quint/specs/nirvana/publication_test.qnt
bf239d21a3e6b35653967b3c6037e6701acb993a10040272bab5aa54010bcf90  .quint/specs/nirvana/supervision.qnt
387b4bbf8ac7e0186a20b9853c0dc1944c68482e3b78f5a8656839ac262ba25c  .quint/specs/nirvana/supervision_test.qnt
```
