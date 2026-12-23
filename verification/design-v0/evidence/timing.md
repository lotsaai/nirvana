# Reproduction and measurements

Run `mise run test:design quick` or `mise run test:design proofs` at the repository root. Versions and cache details are in the [README](../README.md). [checks.log](checks.log) is the chronological invocation ledger from model construction through final checks, including unsuccessful development attempts. Each line gives UTC completion time, measured wall milliseconds, exit status and exact command in `model/`. [proofs.log](proofs.log) collects the passing Veil output and axiom audits for the reported files. [samples.log](samples.log) preserves the final walk counts, seeds and bounds. Hashes in [manifest.sha256](manifest.sha256) identify the design and model sources from the repository root.

The original first read started at 08:14:14 UTC. The first checked proof completed at 08:18:03, **3m49s elapsed**, **30.442s** in 10 check invocations including four Veil invocations. The passing invocation took **6.664s** (Quint reported 5.967s internally). It covered the initial four bounds and permanence properties, with both expiry orders and the lost-response test passing. Extending the transition set, preserving the proof across atomic batches and separating external effects remained at that checkpoint.

Through the original handoff check at 08:40:11 the elapsed time was 25m57s. The **112** incremental checks took **328.176s** total, comprising 26 typechecks, 32 simulations, 24 test invocations and 30 proof invocations (248.339s). The longest took 16.261s. None timed out. The ledger includes 21 unsuccessful development checks, including diagnostic proof loads without completed theorems, a read-only cache failure, intermediate syntax and proof errors, and an evaluator stack overflow fixed by qualifying an imported question constructor. No such exit contributes positive evidence. The clock excludes documentation after the final check, command help, version queries and source reads from check time.

## Review revision

This revision added 57 measured invocations (195.503s including 6 unsuccessful development checks). The final evidence below sums the passing commands for the current sources in runner order. The quick commands took 33.658s combined and include 80 directed tests. The proofs took 71.409s combined. These are individual wall times including startup, excluding cache preparation. Changed suites were rechecked incrementally. Storage and Poll retain their unchanged proof results. Each command in the runner was matched to a passing log entry. The timing ledger also includes intermediate versions.

The Rust simulations start after a Race typecheck (838 ms). Counts give the number of traces reaching each witness. A zero is inconclusive. The broad Pipeline walk missed retries. The focused stress walk exercises them. The publication sampler uses real transitions from init through the acknowledged record and biases later choices toward disconnects and both push completion orders. The dialogue sampler reaches a question through normal reports before scheduling arbitrary steps. These counts depend on action selection and are not estimates of production probabilities.

| Module and step       | Seed   | Samples × steps | Wall ms | Witness counts                                                                                                    |
| --------------------- | ------ | --------------- | ------- | ----------------------------------------------------------------------------------------------------------------- |
| Pair step             | 0x1002 | 160 × 24        | 914     | granted 131, expired 44, stale 40, settled 20, malformed 117, denied 139, notConnected 131, badTerminal 4, lost 9 |
| Queue step            | 0xf14  | 64 × 16         | 1325    | multi 64, missed 60, empty 42                                                                                     |
| Sockets step          | 0x5c0  | 72 × 32         | 838     | partition 47, replayed 7, claimed 70                                                                              |
| Timeouts step         | 0x506  | 36 × 22         | 503     | disconnected 31                                                                                                   |
| Uploads step          | 0xa03  | 48 × 20         | 471     | gap 7, persisted 4                                                                                                |
| Machine step          | 0x916  | 240 × 95        | 2091    | ran 32, retried 0                                                                                                 |
| Machine normal        | 0x915  | 120 × 85        | 2087    | ran 120, persisted 54, pushedOnce 12, finished 85                                                                 |
| Machine stress        | 0x917  | 120 × 80        | 2084    | ran 120, timedOut 8, retried 21                                                                                   |
| Machine publication   | 0x918  | 360 × 90        | 2715    | pushedOnce 185, recovered 124, staleBase 21, finished 8                                                           |
| Conversation step     | 0x153  | 88 × 36         | 987     | issued 1, reissued 1, answeredTwice 1, repeated 1                                                                 |
| Conversation dialogue | 0x154  | 88 × 36         | 1470    | issued 87, reissued 55, answeredTwice 80, repeated 46                                                             |
| Answer mixed          | 0xa17  | 100 × 36        | 913     | resumed 18, refused 82                                                                                            |
| Admin step            | 0x712  | 40 × 16         | 612     | duplicateUnkeyed 29                                                                                               |
| Seconds step          | 0x302  | 25 × 15         | 319     | attempted 25, blocked 25                                                                                          |

| Test module   | Seed  | Tests | Wall ms |
| ------------- | ----- | ----- | ------- |
| Race          | 0x103 | 14    | 1312    |
| SmallFleet    | 0xf13 | 9     | 1391    |
| Sockets       | 0x502 | 8     | 820     |
| Timeouts      | 0x505 | 4     | 500     |
| Uploads       | 0xa02 | 2     | 360     |
| Machine       | 0x911 | 26    | 4050    |
| TargetPR      | 0x912 | 1     | 1645    |
| PriorQuestion | 0x913 | 1     | 1677    |
| Conversation  | 0x152 | 5     | 1075    |
| Answer        | 0xa16 | 4     | 998     |
| Missing       | 0xa18 | 1     | 860     |
| Admin         | 0x711 | 3     | 475     |
| Seconds       | 0x301 | 2     | 328     |

## General proofs

26 state invariants and one conditional temporal property passed. Exact property lists are in [proofs.log](proofs.log).

| Module     | Proof file    | Results | Wall ms |
| ---------- | ------------- | ------- | ------- |
| Ledger     | Safety.lean   | 7       | 8482    |
| Dispatch   | Lift.lean     | 2       | 8228    |
| Questions  | Replies.lean  | 6       | 16368   |
| Connection | Links.lean    | 5       | 17036   |
| Storage    | Objects.lean  | 3       | 7391    |
| Registry   | PR.lean       | 1       | 8688    |
| Poll       | Periodic.lean | 3       | 5216    |
