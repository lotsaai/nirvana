---
name: add-formal-verification
description: >-
  Mandatory workflow and rules for formal verification in Nirvana using Quint and
  exhaustive TLC. Trigger whenever you add a protocol model, edit state machines
  or contracts in docs/design/v0.md, touch .quint/specs/nirvana/*.qnt, run
  mise run quint or mise run quint:tlc, model-check a race or invariant, or
  implement and review control plane, dispatch, worker connection, supervision,
  or publication logic.
---

# Nirvana formal verification

This skill governs formal verification of Nirvana v0 protocols against [docs/design/v0.md](../../../docs/design/v0.md). It records the verified models, their coverage and bounds, the rules for authoring or updating models without state-space blowups, and the commands to rerun every check.

Delegate Quint syntax, operators, CLI flags, and structural review mechanics to [the Quint skill](../quint/SKILL.md) and [its review guide](../quint/guidelines/modeling/review.md). Do not duplicate them here.

## Sync record

- **Last committed verification sync:** `urrzxtxn` (synced to `docs/design/v0.md` change `xpnxttuk`)
- **Design working copy:** `docs/design/v0.md` SHA-256 `d90364e50655ca15bf40db578b4c5232a1663cf7b1b26c916cd36e7227eedab1`; `docs/design/wire-v0.md` SHA-256 `106d3f4134c25a318a58939a0ed57c37084f971a608341afd6d9ecc14bdb7e3c`
- **Tooling:** `quint 0.35.1` pinned in [mise.toml](../../../mise.toml) and [mise.lock](../../../mise.lock), with TLC via Apalache `0.62.4`
- **Replay coverage:** `mise exec -- bun test verification/tests/quint-*.test.ts` replays 155 named stateful cases against the libraries. The two pure retry-limit tests run only in Quint. TLC checks the models, not the implementation.

Advance the sync commit only after you verify that the changed design or code matches the models and every affected check passes.

## Coverage map and properties

Each model lives in `.quint/specs/nirvana/` with its deterministic suite `<model>_test.qnt` and full evidence in [verification.md](../../../.quint/specs/nirvana/verification.md).

| Model | Design sections | Bounded scope | Safety invariants and harm prevented |
| --- | --- | --- | --- |
| [control_plane.qnt](../../../.quint/specs/nirvana/control_plane.qnt) | §§5.2, 5.3, 5.4, 5.8, 5.10, 5.11, 5.15 | 2 workers, 2 job slots, 4 grants, 1 PR, 1 reply context | `exclusivePr` prevents two unfinished jobs from owning one PR. `pairedGrants` prevents dangling execution grants. `lifecycle` prevents illegal job and lease state combinations. `publicationEvidence` prevents publishing or settling without started work and a stored checkpoint. `continuation` prevents duplicate replies, lost PR inheritance, conflicting `target_branch`, or invalid resumes. `startReplay` guarantees same-key start retries stay idempotent. `checkOrder` enforces Check 1 to 8 refusal precedence, active-lease renewal on Check 7 refusal, atomic batch `lease_renew`, and presigned download scoping. |
| [dispatch.qnt](../../../.quint/specs/nirvana/dispatch.qnt) | §§5.3, 5.4, 5.7, 5.8 | 2 workers (capacities 4 and 2), 3 jobs (weights 1, 2, 3), 4 grants, all 3 roles | `exclusive` prevents two active or finished grants for one job. `capacityRespected` prevents over-allocating a worker including unanswered claims. `orderedClaims` enforces priority, role, blocking vs bypass, oversize pass-over, and self-reclaim exclusion. |
| [connection.qnt](../../../.quint/specs/nirvana/connection.qnt) | §§5.4 to 5.9, 5.14 | 2 workers, 2 jobs, 2 slots per worker, 2 relative socket identities | `confirmationGate` prevents claiming, starting, or cancelling before atomic batch renewal confirms all held leases on reconnect. `cleanup` prevents freeing a slot while a process boundary remains or retaining reports and renewals on discarded work. |
| [supervision.qnt](../../../.quint/specs/nirvana/supervision.qnt) | §§5.3, 5.4, 5.8 to 5.11, 5.13, 5.14 | 2 workers, 1 job, 3 grants, concurrent resume cap 2 (cap 5 tested separately) | `processSafety` prevents running processes without a workspace or grant, or while the daemon is down or restarting. `resumeSafety` enforces resume limits, session preconditions, steering preconditions, and lease confirmation after crash or restart. `durableOutcome` prevents cancellation from overwriting a recorded result, preserves harness errors, handles required vs best-effort checkpoint failures, and strips outcomes on discard. |
| [publication.qnt](../../../.quint/specs/nirvana/publication.qnt) | §§5.2, 5.4, 5.10, 5.15 | 2 workers, 1 continuation plus 1 archived asking context, 3 grants, 1 PR, concurrent retry cap 1 (cap 3 tested separately) | `preservedHistory` prevents competing pushes from dropping commits. `safeDeletions` prevents the publisher from adding deletions beyond the execution agent. `evidence` enforces immutable checkpoints, clean commits, newest-by-ancestry merge recovery, and validated PR receipts (`open`, `branch`, `base`, `draft`, normalized `body`, `head`). `continuation` guarantees restored session, commit, and PR targets before continuation work starts. `retryBound` enforces the consecutive publication retry cap. |

### Out of scope for these models

These checks establish bounded safety over each independent finite model. They do not establish unbounded N-worker proofs, cross-model product interleavings, liveness, timing guarantees, or platform implementations. Non-concurrent contracts belong in normal unit and integration tests: tag matching, pagination, settings resolution, payload size limits, wall-clock timers, HTTP and WebSocket framing, SQLite transactions, R2 I/O, OS process signaling, PID-reuse verification, and SDK adapters.

## Rules for creating and updating models

Follow these rules in addition to [the Quint modeling guide](../quint/guidelines/modeling/index.md):

1. **Preserve clean-room separation.** Derive specs strictly from [docs/design/v0.md](../../../docs/design/v0.md). Never edit `docs/design/v0.md` to make a spec pass. Keep every `.qnt` file free of implementation details (HTTP, WebSockets, SQLite, Drizzle, Cloudflare, R2, git, jj, gh, gt, Claude or Pi SDKs, PIDs, filesystem paths, and CLI flags).
2. **Keep one small model per state machine.** Map each concurrent subsystem to its own `.qnt` module aligned with the design's Mermaid `stateDiagram-v2` charts, targeting 200 to 500 lines per module. Never merge unrelated concerns into a single monolith.
3. **Keep the state space exhaustive.** Exclude CRUD, pagination, tags, free-form text, rich result envelopes, wall-clock integer counters, and transport ping or backoff loops from concurrent state. Model timeouts as nondeterministic event transitions. Represent opaque idempotency keys with minimal equality-distinct variants (`Original`, `Other`, `Fresh`). Use small concurrent bounds for retry counters and test exact production thresholds (5 resumes, 3 publication retries) with pure function runs. Apply symmetry canonicalization only when no other state variable references the canonicalized label.
4. **Enforce exhaustive TLC completion.** A safety property counts as `checked` only when TLC exits 0, prints `Model checking completed. No error has been found.`, and reports `0 states left on queue` before its timeout. The local verification budget is 120 seconds per model. CI gives the same exhaustive searches 900 seconds per model on its two-core runner. Never count a timeout as completion, never silently fall back to `quint run` random sampling, and never call a finite-model `checked` result `proved`.
5. **Fail fast on Veil automatic induction.** If you probe Veil induction, run at most one probe per module. Stop immediately on an SMT encoding refusal (`an uncertified fold dependency ... is not supported`), record `cannot be checked yet`, and rely on exhaustive TLC. Never author hand-written Lean proof files unless the user explicitly asks for them.
6. **Avoid meta-testing and file sprawl.** Keep only `<model>.qnt`, `<model>_test.qnt`, and `verification.md` under `.quint/specs/nirvana/`. Store raw run logs under `.quint/verification/<run>/`, which `.gitignore` excludes. Never add permanent mutant scripts, AST linters, regex proof-checkers, or extra scenario-wrapper `.qnt` files.
7. **Audit against the design line by line.** Structural Quint checks in [review.md](../quint/guidelines/modeling/review.md) do not detect missing design requirements. Audit every transition, refusal precedence rule, and recovery path against exact line ranges in [docs/design/v0.md](../../../docs/design/v0.md).
8. **Use `jj` through `mise`.** Never run `git`. Run Quint and Jujutsu through `mise exec --`.

## How to check a change

1. **Check whether covered files changed since the sync commit.**

	```sh
	mise exec -- jj diff --from urrzxtxn --stat docs/design/v0.md .quint/specs/nirvana/
	```

	If neither `docs/design/v0.md` nor any covered code changed in a way that affects a model's transitions, invariants, or assumptions, you do not need to edit the specs.

2. **Run typechecks and deterministic suites.**

	```sh
	mise run quint
	```

	This runs [.mise/tasks/quint/_default](../../../.mise/tasks/quint/_default), checking all 10 `.qnt` files with `quint typecheck`, running all 5 `*_test.qnt` suites (157 tests), and printing current SHA-256 digests.

3. **Run exhaustive TLC on every modified model.**

	Pass one module name (`control_plane`, `dispatch`, `connection`, `supervision`, or `publication`) or `all`:

	```sh
	mise run quint:tlc supervision
	mise run quint:tlc all
	```

	This runs [.mise/tasks/quint/tlc](../../../.mise/tasks/quint/tlc), which depends on `quint`, runs each TLC search serially with the configured timeout, verifies exit 0, verifies `Model checking completed. No error has been found.`, verifies `0 states left on queue`, and writes raw logs under `.quint/verification/`.

4. **Triage any failure before editing.**
	- Replay the counterexample trace step by step against [docs/design/v0.md](../../../docs/design/v0.md) (and against implementation code once Phase 2 exists).
	- If every step in the trace is allowed by the design or code, it is a real bug. Report the counterexample in plain English with design line numbers and the harm caused. Do not weaken the invariant or hide the transition.
	- If a step in the trace cannot happen under the design, fix the modeling error in the `.qnt` file and rerun step 2 and step 3.

5. **Prove an edited check can still fail.**
	When you modify a model or invariant, make one temporary scratch break that removes a guarded check or weakens the rule you edited. Run `mise run quint:tlc <model>` (or `mise run quint` for a regression check) and confirm it catches the violation. Revert the scratch break immediately and rerun to confirm a clean pass.

6. **Update records when an intentional change lands.**
	Update [verification.md](../../../.quint/specs/nirvana/verification.md) with new state counts, timings, line citations, and SHA-256 digests. Confirm `mise exec -- jj diff --stat docs/design/v0.md` shows no unintended design edits. Advance the sync commit at the top of this skill once the updated specs are committed.

When several commits changed covered code or `docs/design/v0.md` without rechecking, run `/maintain-formal-verification-skill` to audit drift from the sync commit forward.
