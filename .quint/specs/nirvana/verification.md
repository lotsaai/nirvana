# Nirvana v0 — Gate 4 verification

2026-12-27 · [Design](../../../docs/design/v0.md) · Five independent, finite Quint models

TLC exhausted the five finite state graphs. All **20 safety invariants** were **checked** with no violation. The five regression suites passed **110 named tests**, including witnesses that **reached all 36 declared observations**. All ten Quint files typechecked with exit 0 and no diagnostics.

The daemon-restart update rechecked connection and supervision with TLC, both directly and through their test modules. Control plane, dispatch and publication retain the original Gate 4 TLC results for identical SHA-256 inputs. All typechecks and regression timings below are from the restart update.

## Scope and evidence

| Instance | States generated | Distinct states | Search depth | Queued | Violations | TLC wall time | Tests | Suite wall time |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| [Control plane](control_plane.qnt) | 24,639,263 | 5,675,888 | 30 | 0 | 0 | 80.336 s | 20 | 2.988 s |
| [Dispatch](dispatch.qnt) | 137,242 | 26,561 | 16 | 0 | 0 | 8.913 s | 9 | 0.967 s |
| [Connection](connection.qnt) | 229,212,443 | 15,247,842 | 38 | 0 | 0 | 99.732 s | 19 | 1.676 s |
| [Supervision](supervision.qnt) | 9,964,691 | 1,131,880 | 39 | 0 | 0 | 14.149 s | 39 | 7.375 s |
| [Publication](publication.qnt) | 18,230,230 | 3,088,091 | 38 | 0 | 0 | 21.572 s | 23 | 2.313 s |

The 25,170,262 distinct states are a **sum**, not a combined system state space. Depth is TLC's reported search depth, not a cutoff. The models have no open `const` parameters. Each result applies only to the instance below and the file hashes at the end of this report. No result establishes arbitrary-size safety, cross-model interactions, implementation conformance, fairness, eventual completion, starvation freedom, or timing guarantees.

TLC also checked the imported `init`, `step` and invariants through `connection_test` (100.196 s, depth 39) and `supervision_test` (14.114 s, depth 39). Both exited 0 with zero violations, zero queued and the same generated and distinct counts as their models. These searches are not added twice. `quint test`, not TLC, exercises the directed `run` sequences.

The models abstract the assumptions in `docs/design/v0.md:87–113`: atomic control-plane changes and whole checkpoints, durable worker records and resumable sessions, stoppable processes, draft-capable PRs and competing external pushes. They do not establish those assumptions. Timeouts are transitions, not elapsed time. Requests abandoned before a later report and pushes still in flight during a recovery fetch are outside the design's delivery assumptions. A displaced worker can still act before learning of reassignment.

**Process boundary (lines 686, 859–880, 892–897, 1232–1239, 1255).** One child represents the execution's entire process boundary, including surviving tool processes. `Stopping` means termination is outstanding, not that an adapter can reattach. `stopped` may occur while down (Windows Job Object termination on close) or during startup (Linux/macOS process-group cleanup). The model assumes atomic publication and verification of process identity and accurate stop completion. It does not check PID reuse, OS signaling, descendant discovery, user-home isolation or real process APIs.

### Fixed instances

- **C — control_plane:** workers A/B, two job slots, four grant identities shared between the jobs, one modeled PR, one retained reply context. Initially a new job, or a continuation from an archived question with or without a PR; the archived checkpoint consumes G1. Each grant names a lease/execution pair. Independent jobs allocate from opposite ends of the pool; only equality matters here. `Original` and `Other` identify live creation keys; `Fresh` probes a distinct admission without adding a third job. Report keys distinguish the first accepted key from a different one per execution and operation. Socket membership can change independently. No unbounded chain of continuations is explored.
- **D — dispatch:** workers A/B with capacities 4/2, three matching jobs, four grants. Small/Medium/Large have weights 1/2/3, priorities 50/100/100 and increasing ID order. All three roles are available on each claim. A batch must fit the remaining identity pool in full. Matching is fixed; tags and worker registration are not varied. Jobs have distinct weights, so equal-weight ties between different jobs are not exercised.
- **N — connection:** A/B, jobs X/Y initially assigned to A, two unit slots per worker, two socket identities per worker plus closed. The job and current holder identify a lease here. Outstanding renewals can be answered in either order. Duplicate delivery applies one copy while retaining the outstanding call; answer loss differs from a server-side socket drop. This is not an unbounded message queue. Server presence and client belief may temporarily differ.
- **S — supervision:** A/B, one job, three grants, one process boundary and workspace record per worker. A starts preparing G1. `Restarting` distinguishes unconfirmed startup from an ordinary `Offline` worker, which can still recover hangs. The concurrent instance uses `RESUME_LIMIT = 2`; the production limit of five is tested separately. Publication is represented by acceptance, checkpoint saving and release, not by forge actions.
- **P — publication:** A/B, one live continuation and one archived asking context, three grants, one PR, base or draft starting commit, at most one external commit and one successful worker push per grant. The completion or input-required intent is fixed for each run, including reruns. Checkpoint content is absent, omitted diff, empty diff or changes. `PUBLICATION_RETRIES = 1` in the graph; the production limit of three is tested separately. No socket generations or agent supervision are included.

### How to read the property results

Each row identifies the instance, method, backend, result and time. Times are shared command wall times, **not additive per property**. The named instance's bounds, method's trust surface and corresponding command below apply to every property in its section.

- **TLC / checked:** every reachable state of the stated finite instance satisfied the named invariant, starting at `init` and taking `step` without a step limit. Trust: Quint 0.35.1, Apalache 0.62.4's translation to TLA+, OpenJDK 27.0.1.1 and TLC, including state fingerprinting. The largest actual-fingerprint collision estimates reported were 1.3e-5 for the direct model searches (connection) and 5.0e-5 for the additional test-module searches (`connection_test`). No state constraints, fairness assumptions or induction hypotheses were supplied.
- **Witness / reached:** a named `quint test` run explicitly expected the observation at a particular state. This establishes existence, not inevitability. The selected actions follow the model's initial and transition alternatives; a direct function check is not counted as a reachable transition.
- **Regression / tested:** the stated inputs and schedules passed. Trust for both witnesses and regressions: Quint's frontend, Rust evaluator and the specified actions and expectations, not a solver or an implementation. Shared run prefixes select concrete inputs. The alternatives inside supervision's `cleanup` have mutually exclusive phase guards; Quint repeats some such tests under its default sampling policy, but they have a single enabled outcome. Counts are named tests, not repetitions.
- **Induction / cannot be checked yet:** the recorded Gate 3 Veil probes refused translation before establishing the initial obligation. Their separate provenance and commands are below. Hand-written Lean proofs were excluded by owner choice.

## Property results

| Instance | Property | Method / backend | Result | Time (s) |
| --- | --- | --- | --- | ---: |
| C | `exclusivePr` | Exhaustive / TLC | checked | 80.336 |
| C | `pairedGrants` | Exhaustive / TLC | checked | 80.336 |
| C | `lifecycle` | Exhaustive / TLC | checked | 80.336 |
| C | `publicationEvidence` | Exhaustive / TLC | checked | 80.336 |
| C | `continuation` | Exhaustive / TLC | checked | 80.336 |
| C | `startReplay` | Exhaustive / TLC | checked | 80.336 |
| C | `checkOrder` | Exhaustive / TLC | checked | 80.336 |
| C | `revivedCandidate` | Witness / Quint Rust | reached | 2.988 |
| C | `takeover` | Witness / Quint Rust | reached | 2.988 |
| C | `replacementUpload` | Witness / Quint Rust | reached | 2.988 |
| C | `cancellingStart` | Witness / Quint Rust | reached | 2.988 |
| C | `answered` | Witness / Quint Rust | reached | 2.988 |
| C | `resumed` | Witness / Quint Rust | reached | 2.988 |
| C | Control-plane regressions | Regression / Quint Rust | tested | 2.988 |
| D | `exclusive` | Exhaustive / TLC | checked | 8.913 |
| D | `capacityRespected` | Exhaustive / TLC | checked | 8.913 |
| D | `orderedClaims` | Exhaustive / TLC | checked | 8.913 |
| D | `batch` | Witness / Quint Rust | reached | 0.967 |
| D | `displaced` | Witness / Quint Rust | reached | 0.967 |
| D | `lost` | Witness / Quint Rust | reached | 0.967 |
| D | `blocked` | Witness / Quint Rust | reached | 0.967 |
| D | `bypass` | Witness / Quint Rust | reached | 0.967 |
| D | `oversize` | Witness / Quint Rust | reached | 0.967 |
| D | Dispatch regressions | Regression / Quint Rust | tested | 0.967 |
| N | `confirmationGate` | Exhaustive / TLC | checked | 99.732 |
| N | `cleanup` | Exhaustive / TLC | checked | 99.732 |
| N | `confirmingBoth` | Witness / Quint Rust | reached | 1.676 |
| N | `cancelFanout` | Witness / Quint Rust | reached | 1.676 |
| N | `superseded` | Witness / Quint Rust | reached | 1.676 |
| N | `serverDrop` | Witness / Quint Rust | reached | 1.676 |
| N | `displaced` | Witness / Quint Rust | reached | 1.676 |
| N | `stopping` | Witness / Quint Rust | reached | 1.676 |
| N | Connection regressions | Regression / Quint Rust | tested | 1.676 |
| S | `processSafety` | Exhaustive / TLC | checked | 14.149 |
| S | `resumeSafety` | Exhaustive / TLC | checked | 14.149 |
| S | `durableOutcome` | Exhaustive / TLC | checked | 14.149 |
| S | `offlineSteer` | Witness / Quint Rust | reached | 7.375 |
| S | `offlineHang` | Witness / Quint Rust | reached | 7.375 |
| S | `waiting` | Witness / Quint Rust | reached | 7.375 |
| S | `confirmedCrash` | Witness / Quint Rust | reached | 7.375 |
| S | `exhausted` | Witness / Quint Rust | reached | 7.375 |
| S | `missingSession` | Witness / Quint Rust | reached | 7.375 |
| S | `durable` | Witness / Quint Rust | reached | 7.375 |
| S | `cancelRace` | Witness / Quint Rust | reached | 7.375 |
| S | `displaced` | Witness / Quint Rust | reached | 7.375 |
| S | `staleStop` | Witness / Quint Rust | reached | 7.375 |
| S | Supervision regressions | Regression / Quint Rust | tested | 7.375 |
| S | Five-resume boundary | Pure inputs / Quint Rust | tested | 7.375 |
| P | `preservedHistory` | Exhaustive / TLC | checked | 21.572 |
| P | `safeDeletions` | Exhaustive / TLC | checked | 21.572 |
| P | `evidence` | Exhaustive / TLC | checked | 21.572 |
| P | `continuation` | Exhaustive / TLC | checked | 21.572 |
| P | `retryBound` | Exhaustive / TLC | checked | 21.572 |
| P | `pushedStage` | Witness / Quint Rust | reached | 2.313 |
| P | `takeover` | Witness / Quint Rust | reached | 2.313 |
| P | `twice` | Witness / Quint Rust | reached | 2.313 |
| P | `competing` | Witness / Quint Rust | reached | 2.313 |
| P | `collision` | Witness / Quint Rust | reached | 2.313 |
| P | `recovered` | Witness / Quint Rust | reached | 2.313 |
| P | `exhausted` | Witness / Quint Rust | reached | 2.313 |
| P | `finished` | Witness / Quint Rust | reached | 2.313 |
| P | Publication regressions | Regression / Quint Rust | tested | 2.313 |
| P | Three-retry boundary | Pure inputs / Quint Rust | tested | 2.313 |

## C. Control plane

[Model](control_plane.qnt) · [Regression and witness runs](control_plane_test.qnt) · Design §§5.3, 5.4, 5.8, 5.11, 5.15. Line references throughout are to `docs/design/v0.md`.

### `exclusivePr` — checked

At most one unfinished job owns the modeled PR, whether targeted, verified or inherited through a reply. Lines 81, 506–508, 608–611, 1283–1288.

### `pairedGrants` — checked

Every job with a nonempty current grant points to an issued allocation for that job. This is a forward reference check, not a requirement that historical allocations remain current. Lines 251–274, 337, 384–402.

### `lifecycle` — checked

Terminal status is equivalent to a settled or revoked lease. Expired jobs are queued or publishing; cancelling requires an active lease. Running requires the current start; publishing requires a work execution. Cancellation leaves terminal jobs unchanged, and revocation implies cancellation. Lines 318–402, 1121–1131.

### `publicationEvidence` — checked

Every publication stage has a recorded start for its work. A recorded upload, push or PR requires that work's checkpoint. Completed and input-required jobs retain the start and checkpoint and cannot be left at an unverified push. Lines 298, 329–331, 358–374, 582, 608–614.

### `continuation` — checked

A reply in the second slot refers to the first job's question. A resume requires a retained reply. Two continuations of the same answer require at least one failed or cancelled predecessor. A stored answer rejects another fresh reply, retains the asking PR, and permits resume when the second slot is deleted. A live continuation inheriting that PR blocks a fresh conflicting target. Lines 322–324, 339, 503–508, 1281–1301.

### `startReplay` — checked

For an active lease with its current start recorded, same-key start replay preserves the job. It answers `not_connected` without a socket, `cancelling` during cancellation, otherwise `ok`. Lines 530–546, 583–588, 1128.

### `checkOrder` — checked

For every issued grant, read-only `decide` probes check these precedence boundaries (lines 549–590, 607–617, 789–800, 1311–1316):

1. Malformed finish content gives `bad_request` even with a due deadline.
2. A missing socket gives `not_connected` before ownership, including a wrong sender.
3. A connected wrong owner gives `no_such_execution`. Checks 1–3 neither renew nor change the job.
4. A due deadline expires a live lease or cancels a cancelling job before operation-specific checks.
5. Settled finish replays `ok` for the original key or `bad_request` for another key, before stale-lease rejection.
6. Reassigned or revoked finishes and settled renewals are stale; expired non-renewal probes are refused.
7. An invalid finish reason under an active lease gives `bad_terminal` without losing renewal or changing the job.
8. A valid failed result settles the active execution and job.

`readAccess` checks the holder's execution choices (none and G1–G4 when connected), plus foreign and disconnected probes. Only a claim's resume/recovery references qualify. Authorization precedes stale/expired refusal. A live authorized read renews without modifying the job and distinguishes available from absent data. The invariant checks these representatives in all reachable states, not a Cartesian product of every request field. Unknown grants and additional content errors are covered by tests.

### Witnesses — reached

| Observation | Executable trace and observed state |
| --- | --- |
| `revivedCandidate` | `revivePriorStatusTest`: claim → expire → queued with expired lease → renew. Repeat after start and after publication; each restores its prior status. |
| `takeover` | `replacementCannotSupplyMissingWorkTest`: A starts and publishes → expiry → B acquires the active lease for A's work. |
| `replacementUpload` | Same run: B reads absent A checkpoint → uploads its own → only B's checkpoint exists, A's stage stays publishing → finish refused. |
| `cancellingStart` | `cancelBeforeStartTest`: claim → cancel → start recorded while still cancelling → confirm cancellation. |
| `answered` | `oneReplyTest`: start → publish → checkpoint → ask → reply creates the second job from G1. |
| `resumed` | `resumeDeletedReplyTest`: ask on a verified PR → reply → delete continuation → clear competing target → resume the retained reply. |

### Regression claims — tested

- `validationPrecedenceTest`, `renewalOnRefusalTest`, `settlementReplayTest`: unknown or mismatched execution, malformed and disconnected requests, agent refusal, due expiry, valid settlement and key-only replay return the specified answers. A different finish reason with the same key still replays. Lines 524–556, 566–617.
- `startReplayDuringCancelTest`, `cancelDeadlineTest`, `queuedCancelTest`: start → cancellation → publication can win; expiry during cancellation instead revokes permanently; cancellation after requeue prevents revival. Lines 338–356, 1121–1131.
- `earlyUploadReplayTest`, `rerunNeedsOwnCheckpointTest`, `repeatedTakeoverTest`: early upload alone does not publish; its replay cannot rewind a push. A rerun needs its own checkpoint. Two replacements preserve G1 work, a push precludes rerunning the job, and a fourth grant finishes the verified work. Lines 298, 358–374, 536–542, 1050–1065.
- `prConflictTest`, `deleteReleasesKeysTest`, `expiredIsNotUnclaimedTest`: an unfinished PR target blocks verification until it ends. Deleting a never-claimed job releases its key and reservation; expiry does not restore deletion rights. Lines 322–324, 339, 503–508, 611.
- `resumeArchivedReplyTest`, `resumeAfterFailureTest`, `continuationReadScopeTest`: deletion, failure or cancellation allow another resume. A takeover of a continuation can read the asking and work checkpoints, not another execution. A new question settles the continuation. Lines 1281–1316.

## D. Dispatch

[Model](dispatch.qnt) · [Regression and witness runs](dispatch_test.qnt) · Design §§5.3, 5.4, 5.7, 5.8.

### `exclusive` — checked

For each job, at most one grant has a life other than reassigned, including a finished grant. Lines 65–68, 261, 393–399, 711–716.

### `capacityRespected` — checked

The combined weight of a worker's held and unanswered grants fits its capacity; each belongs to that worker. Lines 605–606, 703–716.

### `orderedClaims` — checked

For both workers and every role with free slots, selection fits the budget and excludes a still-held last attempt. An eligible omission must not fit after earlier picks, or follow an earlier blocker for a blocking role. Neutral and heavy cannot pick past a skipped eligible job. The ordering relation is shared with selection; the concrete order examples below test it independently. Lines 413–416, 703–736.

### Witnesses — reached

| Observation | Executable trace and observed state |
| --- | --- |
| `blocked` | `neutralBlocksTest`: initially Medium fits A, Large blocks Small → claim only Medium → finish it → Large and Small fit together. |
| `bypass` | `lightBypassesTest`: in that same initial queue Light skips Large and selects Small after Medium. |
| `batch` | Same run: a single claim leaves both grants pending before delivery. |
| `oversize` | `oversizeNeverBlocksTest`: B finishes Medium → Large exceeds total capacity → B can take Small. |
| `displaced` | `excludeHeldExecutionTest`: expire A's Medium → A cannot reclaim its held attempt → B gets Medium while A's old grant still occupies capacity. |
| `lost` | `lostBatchTest`: lose the batch answer → active leases have no held or pending local copy → expire both → reallocate together. |

### Regression claims — tested

`heavyBlocksTest` selects Large first and blocks Small behind Medium. `onePendingClaimTest` rejects a concurrent claim. `reviveBeforeReassignmentTest` renews the expired grant before a rival claim. `delayedGrantTest` lets the old answer arrive after reassignment; renewal drops only the stale grant. Lines 413–416, 605–606, 711–736, 797–800.

## N. Connection

[Model](connection.qnt) · [Regression and witness runs](connection_test.qnt) · Design §§5.5–5.9, 5.14.

`children` tracks process boundaries that have not yet stopped, not session identity. Startup completes residual cleanup atomically before socket open. It preserves held slots and pending reports. The final confirmation models a fresh process for each `StartPending` or `Working` slot; cancelled and discarded slots do not restart. Session availability and retry exhaustion are separate supervision decisions.

Socket names are relative to each registration. On client disconnect or crash there are no pending renewals or stored socket IDs in messages. A remaining server socket is named `Left`, never confused with `Closed`. Its replacement is `Right`. Both current and delayed closes remain possible; only equality with the registered socket matters. This removes permutations of abandoned socket names, not delivery orders or server/client disagreement. Lines 627–634, 772–779, 892–897.

### `confirmationGate` — checked

Pending renewals are a subset of held work. Confirming requires a nonempty batch; disconnected or down clients have none. Outside connected mode the worker cannot request work, report a start or finish cancellation. Lines 627–634, 772–785, 801–809.

### `cleanup` — checked

An unstopped process cannot occupy a vacant slot. Discarded work has neither pending reports nor pending renewals. The directed tests also exercise stop-before-release, startup cleanup and delayed close. Lines 493–498, 706–708, 820, 870–880, 980–982, 1239.

### Witnesses — reached

| Observation | Executable trace and observed state |
| --- | --- |
| `confirmingBoth` | `reverseConfirmationTest`: disconnect A → reopen → both renewals pending → Y answers first → reporting still blocked until X answers. |
| `superseded` | Same run: the replacement socket is Right → delayed close of Left leaves Right active → reports succeed. |
| `cancelFanout` | `cancelReplayTest`: notify cancellation of X → renew both X and Y → stop X → deliver a duplicate finish → settle once and release X. |
| `serverDrop` | `missingSocketTest`: server closes Left while A believes it is connected → start receives `not_connected` → reconnect, confirm, retry. |
| `displaced` | `stopBeforeReleaseTest`: X expires → B claims it → both workers have an X child. |
| `stopping` | Same run: A's stale report marks discard with the child still present → stop → destroy → only B's child remains for X. `restartDiscardTest` takes the startup cleanup path instead. |

### Regression claims — tested

- `confirmationRefusedTest`, `duplicateRenewalTest`, `expiredReportTest`: failed confirmation disconnects, a duplicate can revive the server lease before local acknowledgement, and an expired report waits for renewal. Lines 493–498, 772–779, 814–822.
- `controlRestartTest`: control restart loses sockets, not leases or worker processes. `daemonRestartTest`: one start is acknowledged, one is pending → daemon crashes → startup drains residuals but retains both slots → lost renewal keeps both stopped → a delayed close misses the replacement → only the final confirmation restarts work. Lines 591–596, 627–634, 859–865, 892–897, 1255, 1260.
- `restartDiscardTest`, `restartCancelTest`: startup stops discarded work before destruction and preserves a pending cancellation. Confirmation restarts only the other job; cancellation settles without another agent. Lines 820, 925–934, 980–982, 1141–1144.
- `noClaimBeforeReconnectTest`, `lostBatchExpiresTest`, `emptyClaimTimeoutTest`, `timeoutPreservesHeldWorkTest`: unanswered claims disconnect even for an empty batch. Granted leases survive a lost answer. Reopening confirms only known work before another claim. Lines 602–606, 715–716, 801–809.
- `staleChildBlocksCleanupTest`, `downCannotStopDiscardTest`, `downCannotStopCancelTest`, `lostNoticeTest`: no release with a process present, no daemon-issued stop while down, and a lost cancellation notice still permits discovery through a reply and revocation by expiry. Lines 661–667, 859–880, 1121–1131, 1253.

## S. Supervision

[Model](supervision.qnt) · [Regression and witness runs](supervision_test.qnt) · Design §§5.8, 5.9, 5.11, 5.13, 5.14.

### `processSafety` — checked

Every running or stopping child retains a created workspace and a nonfree grant. A child is running exactly in `Executing` or `Steering`. No child is running while the daemon is down or restarting. Lines 859–880, 892–897, 951–982, 1239, 1255.

### `resumeSafety` — checked

The consecutive count never exceeds two in this graph. Positive counts require a session; steering requires a resume. Both crash phases require a session and remaining retries. A confirmed crash is online, and a crash waiting for confirmation has no running child. A lost connection invalidates crash confirmation. Lines 803–809, 814–822, 892–897, 920–937, 951–967.

### `durableOutcome` — checked

A usable result or question is finishing, an unusable outcome or unsolicited harness error is failing, and a discarded execution has no running child or retained outcome. A current finishing execution with a saved workspace is publishing, not cancelling. Lines 882–909, 925–937, 969–977, 1116–1137.

### Witnesses — reached

| Observation | Executable trace and observed state |
| --- | --- |
| `offlineHang` | `consecutiveHangsTest`: announce a session → disconnect → detect an idle agent offline. |
| `offlineSteer` | Same run: stop and resume → a tool hangs → stop and resume offline into steering. |
| `exhausted` | Same run: steer without progress → another hang at count two → fail rather than resume again. |
| `waiting` | `restartExecutingTest`: daemon loss interrupts a recorded session → `CrashWaiting` with `Stopping` → startup drains residuals while still unconfirmed. `crashRequiresConfirmationTest` covers a disconnected child crash. |
| `confirmedCrash` | `disconnectInvalidatesConfirmationTest`: renew → confirmation → disconnect invalidates it → renew again → resume. `restartExecutingTest` confirms after startup, then resumes once in the same workspace. |
| `missingSession` | `missingSessionTest`, `restartWithoutSessionTest`: child or daemon loss before session announcement → stop in `Failing` → clean up and report failure. |
| `durable` | `recordedBeforeCancelTest`: record usable outcome → cancel → confirm → daemon crashes with outcome retained → restart → stop → confirm → publish without resuming. |
| `cancelRace` | `publishBeforeExpiryTest`: confirm cancellation → result arrives during stop → usable outcome coexists with cancelling authority before publication. |
| `displaced` | `restartDuringDiscardTest`: A runs → expire → B claims → A still runs on the old grant. |
| `staleStop` | Same run: A renews → stale response requests stop → restart preserves discard → stop completes before cleanup. |

### Regression claims — tested

- `restartRequiresStopTest`, `restartRequiresConfirmationTest`, `restartExecutingTest`: startup cannot renew before residual termination or resume before confirmation. The confirmed resume keeps the grant and session, incrementing the count from zero to one. `restartSteeringTest` stops while down instead, then confirms and resumes from count one to two without steering again. Lines 861–865, 892–897, 934, 954–965, 1255.
- `restartWithoutSessionTest`, `restartAtLimitTest`: missing session or exhausted retries lead to `Failing`, not another run. Only the case with a session saves a checkpoint before destruction and the failure report. `restartPreparingTest` preserves preparation and starts once after confirmation. Lines 892–897, 920–937, 946–955.
- `restartHungAgentTest`, `restartHungToolTest`, `restartLostRenewalTest`: the recorded stop reason survives startup; only the tool case steers. An unanswered startup renewal cannot enable offline recovery. An ordinary network outage still permits hang recovery. Lines 803–809, 911–918, 925–934, 961–967.
- `downCannotStartSessionTest`, `downCannotProgressTest`, `downCannotRecordResultTest`, `downCannotRecordFailureTest`, `downCannotResumeTest`, `downCannotDestroyTest`: a down daemon cannot announce a session, reset retries, record outcomes, resume or destroy, even though OS termination can complete. Lines 861–865, 879–897, 1239, 1255.
- `unsupportedModelTest`, `preparationFailureTest`, `unusableResultTest`: failures take the appropriate cleanup path without publishing. `progressResetsCountTest` distinguishes agent progress from steering. `lateResultCannotReplaceErrorTest` and `errorSurvivesRestartTest` preserve unsolicited errors. A result can instead win a pending hang stop in `resultDuringHangStopTest`. Lines 404–411, 852–855, 899–909, 920–937, 970.
- `restartCancellationTest`, `cancelCleanupTest`, `cancelExpiryTest`: recorded cancellation survives restart; without a usable result, cleanup or expiry releases cancellation. With a usable result, publication can win, a later expiry leaves the lease expired and renewal resumes publication. `lostReplyStillBlocksCancelTest` and `retryAfterLostPublicationReplyTest` exercise that distinction without the acknowledgement. Lines 352–356, 368–370, 925–934, 1116–1146.
- `staleChildBlocksCleanupTest`, `staleStopRejectsResultTest`, `restartDuringDiscardTest`, `delayedResultAfterTwoClaimsTest`: no premature cleanup, no outcome after a stale stop, no restart of discarded work and no late result accepted from a displaced grant after another lost claim. Lines 797–800, 820, 931–934, 959–982.

### Five-resume boundary — tested

`productionResumeLimitTest` calls `canResume(count, 5)` for each count 0–4 (allowed), 5 and 6 (refused). This checks the production decision at and around exhaustion, not all interleavings with a five-resume counter. Lines 920–923.

## P. Publication

[Model](publication.qnt) · [Regression and witness runs](publication_test.qnt) · Design §§5.2, 5.10, 5.15.

### `preservedHistory` — checked

The modeled tip and its ancestors comprise exactly the set of known commits; competing pushes cannot silently remove a known commit from branch history. Lines 106, 1028–1030, 1088–1091, 1102–1104.

### `safeDeletions` — checked

Every revision with a work trailer has exactly the modeled agent deletion, not the additional publisher deletion. This is over the two symbolic files, not arbitrary file contents. Lines 1028–1038, 1085.

### `evidence` — checked

A pushed stage names a commit in history with the original work trailer. Uploaded and pushed stages require a nonmissing checkpoint for that work. A verified PR has the requested draft/ready state or has subsequently closed. Completed/input-required settlement needs an uploaded checkpoint or verified PR and agrees with the selected intent. Lines 298, 329–331, 1043–1065, 1106–1109.

### `continuation` — checked

A worker reaching `Begin` has restored the answered session and the asking commit. An inherited draft target has a nonmissing PR. This predicate does not require the PR to remain open forever. Lines 1283–1285, 1304–1314.

### `retryBound` — checked

Neither worker's consecutive publication retry count exceeds one in the concurrent graph. The production boundary is a separate function test. Lines 1086–1095, 1102–1104.

### Witnesses — reached

| Observation | Executable trace and observed state |
| --- | --- |
| `pushedStage` | `normalPublicationTest`: restore answered session → begin → upload changes → prepare → push → acknowledge C1 as branch pushed. |
| `finished` | Same run: read missing PR → open → verify → report PR → finish. The PR report alone leaves the lease active. |
| `takeover` | `takeoverWithoutCheckpointTest`: expire during publishing → B takes over G1 work → rerun directly without a read → B's start and checkpoint establish G2 work. |
| `twice` | `twiceReplacedTest`: checkpoint G1 → B takes over → A learns displacement → B expires → A takes G3 → restore, push C3 with G1 trailer. |
| `competing` | `operatorMergeTest`: prepare → external push changes the tip → refused push → merge resets retries → successful push retains the external parent. |
| `collision` | `concurrentOpenTest`: both read missing PR → displaced A opens → B still intends to open → collision → reread, update and verify the same PR. |
| `recovered` | `recoverUnreportedPushTest`: A's push succeeds without a reply → external tip advances → B finds C1 by G1 trailer and reports it under G2. |
| `exhausted` | `rejectExtraDeletionTest`: extra deletion refused → retry also refused → failure without changing the branch. `closedPrTest` reaches failure on a closed PR. |

### Regression claims — tested

- `takeoverWithoutCheckpointTest` also evaluates `accept` directly on a hypothetical replacement upload. The job must stay unchanged; this malformed local phase is not counted as a reached state. `lostUploadReplyTest` retains the omitted-diff payload on retry. Lines 290–298, 582–588, 1058–1065.
- **Checkpoint uploaded:** `missingCheckpointTest` and `omittedDiffTest` rerun after confirmed absence or omission. `lostReadIsNotAbsenceTest` retains the read and restores on a later answer. `emptyDiffTest` skips push and PR. `unrelatedPushTest` rejects a tip change without a work trailer. Lines 1050–1065, 1077–1081.
- **Branch pushed:** `branchTakeoverTest` inspects, verifies the PR and finishes without another push. **PR created:** `verifiedTakeoverTest` inspects and goes straight to finish. `lostPushResponseTest` looks for the trailer; `lostPushReportTest` retries the report instead of pushing again. Lines 1046–1065, 1081–1083.
- `livePublisherRaceTest`: both workers prepare → displaced A pushes → B merges and pushes → A's late report is discarded → B records C2. Both commits survive. Lines 106, 797–800, 1088–1091, 1102–1104.
- `resumeDraftWithoutPushTest`: restore the asking session and draft commit → empty diff → takeover updates the existing PR to ready without pushing. `draftCreationAndRecoveryTest`: ask with changes → open a draft but lose the answer → reread and verify → takeover finishes input-required. `questionWithoutChangesTest` creates no PR. Lines 1074–1075, 1106–1109, 1268–1271, 1304–1309.

### Three-retry boundary — tested

`productionPublicationRetriesTest` calls `canRetry(count, 3)` at 0, 1 and 2 (allowed), 3 and 4 (refused). The initial attempt is separate. Merge-success reset and exhaustion are tested on the smaller concurrent instance, not an exhaustive three-retry graph. Lines 1086–1095, 1102–1104.

## Automatic induction — cannot be checked yet

The Gate 3 fail-fast probes each stopped at the first unsupported fold dependency, before establishing the initial-state obligation. These are **encoding refusals**, not counterexamples. They are historical evidence from `2026-12-27-gate3-reset`, before the four-model audit corrections; only dispatch was unchanged by those corrections. They are not new induction results for the revised four files. No further induction probes were run after refusal. An induction result would rely on Quint's Lean embedding, Veil and its SMT solver; no solver result is relied on here.

| Module / first invariant | Method / backend | Result | Unsupported dependency | Wall time |
| --- | --- | --- | --- | ---: |
| `control_plane.exclusivePr` | Induction / Veil | cannot be checked yet | `with` | 3.557 s |
| `dispatch.exclusive` | Induction / Veil | cannot be checked yet | `keys` | 2.751 s |
| `connection.confirmationGate` | Induction / Veil | cannot be checked yet | `with` | 2.936 s |
| `supervision.processSafety` | Induction / Veil | cannot be checked yet | `with` | 3.131 s |
| `publication.preservedHistory` | Induction / Veil | cannot be checked yet | `matchVariant` | 3.359 s |

Exact diagnostic form: `quint_module: an uncertified fold dependency <dependency> is not supported`. The historical commands were:

```sh
quint verify .quint/specs/nirvana/control_plane.qnt --main control_plane --backend veil --inductive-invariant exclusivePr --invariants exclusivePr
quint verify .quint/specs/nirvana/dispatch.qnt --main dispatch --backend veil --inductive-invariant exclusive --invariants exclusive
quint verify .quint/specs/nirvana/connection.qnt --main connection --backend veil --inductive-invariant confirmationGate --invariants confirmationGate
quint verify .quint/specs/nirvana/supervision.qnt --main supervision --backend veil --inductive-invariant processSafety --invariants processSafety
quint verify .quint/specs/nirvana/publication.qnt --main publication --backend veil --inductive-invariant preservedHistory --invariants preservedHistory
```

## Reproduction

Run from the repository root. Each named safety property uses its module's full invariant command. The default entry points are `init` and `step`. Run searches serially, each with a 120-second wall limit including translation. The listed localhost ports were free at invocation; choose another free port if needed. A timeout is not completion. Require exit 0, TLC's completion message, zero states left on queue and no violation.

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

The design diff reported `0 files changed, 0 insertions(+), 0 deletions(-)`. Scratch evidence under `.quint/verification/2026-12-27-daemon-restart/` includes `typecheck-<module>.log`, `test-<module>_test.log`, `tlc-<module>.log`, `sha256.log` and translator outputs. Two preliminary connection searches before socket renaming timed out; neither contributes to the results. The original TLC logs for the three unchanged models are in `.quint/verification/2026-12-27-gate4/`. Historical Veil refusals are in `.quint/verification/2026-12-27-gate3-reset/induction-<module>-<invariant>.log`.

### File identity

SHA-256 identifies the design and working-copy inputs. Only connection, supervision and their two suites changed from the original Gate 4 digests. The restart update is uncommitted.

```text
77f440dd0f1cbb36f4f0bce2107e174f4d2633bb9d4c58a1a08d52b4a3384798  docs/design/v0.md
0f94bb47836aa7a9ca62735cc205dda080336a442d748ef7eb3206d223c56a0b  .quint/specs/nirvana/connection.qnt
fe4173f84ab088d19f7b34149be82f85baef44d24751318fcfd042898ddb6f8f  .quint/specs/nirvana/connection_test.qnt
840a61632ab92d3fc5636b051126e966a5e4bb3d3ac2bb0034ca599e8732b577  .quint/specs/nirvana/control_plane.qnt
f93f674651641c03d4b9477d6f5eedb876c8740df09c5db226f2b4215da6fc16  .quint/specs/nirvana/control_plane_test.qnt
43d3bb3f0a9273ea8b018d464117414f699d2eaac52477b48f2a2d8c562276fe  .quint/specs/nirvana/dispatch.qnt
8573fd95ebc6b53bf7b7d5930aab19595e6f8ec589989fab2c76d1ee6d38fd1b  .quint/specs/nirvana/dispatch_test.qnt
cb21a72d3bbb026cd979e22d0deb51ab48862d653f4b1996ed81a9a75641cd5b  .quint/specs/nirvana/publication.qnt
319d17bc0958ac43751b6bd40b7c42e057d524d00a98d6448e5b738803d5f781  .quint/specs/nirvana/publication_test.qnt
e6cd35028d88704c3342379517afcfeab3a002404472e016358acd2e8bee0d17  .quint/specs/nirvana/supervision.qnt
94c31b619de5053b6682f6d80f51d066edd88323a62be112ddd8320f77a25340  .quint/specs/nirvana/supervision_test.qnt
```
