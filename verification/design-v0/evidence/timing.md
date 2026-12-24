# Reproducing verification evidence

Run `mise run test:design` from the repository root. The first line of `evidence/manifest.sha256` identifies the design. Each verification run reports its own results instead of reusing committed output from an earlier revision.

- `mise run test:design quick` prints every simulation seed, sample and step bound, positive witness counts and named directed tests. A missing witness fails the run.
- `mise run test:design proofs` reports the actual Veil theorems and dependencies. The selected obligations are in `model/check`.
- `mise run test:design traces` regenerates ITF files, compares snapshots and checks the negative control. Replay does not trust previously exported traces.
- `mise run test:design conformance` reports the first divergence per scenario. It runs the control-plane, domain and daemon checks even after another group fails.

`model/measure` uses one process group per command with TERM at 118 seconds and KILL two seconds later. Wall times include startup. The GitHub Actions run log belongs to the exact checked-out revision; archived measurements for older designs are not evidence for the current one.
