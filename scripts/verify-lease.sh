#!/usr/bin/env bash
# Check the lease protocol (verification/lease, Quint). Usage: verify-lease.sh check|mutants
# Needs quint 0.35.x and java on PATH. Quint downloads its own Apalache on first use. Runs happen in a temporary copy of
# the folder, so nothing is written into the repository.
set -euo pipefail

root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
src="$root/verification/lease"
command -v java >/dev/null || { echo "verify-lease: java is required on PATH" >&2; exit 2; }
command -v quint >/dev/null || { echo "verify-lease: quint is required on PATH (run it through `mise run verify:lease`)" >&2; exit 2; }
quint --version | grep -q '^0\.35\.' || { echo "verify-lease: quint 0.35.x is required, found $(quint --version)" >&2; exit 2; }

work="$(mktemp -d)"
trap '[ -n "${KEEP:-}" ] || rm -rf "$work"' EXIT
# TLC defaults to an 8 GB heap, more than a small CI runner or container has
echo "{\"maxHeap\":\"-Xmx${TLC_HEAP:-1200m}\"}" > "$work/tlc.json"
fail=0

# prep DIR: a fresh copy of the model to run in
prep() { rm -rf "$1"; mkdir -p "$1"; cp "$src"/*.qnt "$1"/; }

# run NAME DIR INSTANCE KIND:PROPERTY... : model-check one instance with TLC. Output in $work/NAME.txt, outcome in $outcome.
run() {
  local name="$1" dir="$2" inst="$3" args=() invs=() temps=() start=$SECONDS c; shift 3
  for c in "$@"; do case "$c" in I:*) invs+=("${c#I:}");; T:*) temps+=("${c#T:}");; esac; done
  [ ${#invs[@]} -gt 0 ] && args+=(--invariants "${invs[@]}")
  [ ${#temps[@]} -gt 0 ] && args+=(--temporal "$(IFS=,; echo "${temps[*]}")")
  [ ${#invs[@]} -eq 0 ] && args+=(--no-invariant)
  echo "\$ (cd $dir && quint verify $inst.qnt --main $inst --backend tlc ${args[*]})" >"$work/$name.txt"
  (cd "$dir" && quint verify "$inst.qnt" --main "$inst" --backend tlc --tlc-config "$work/tlc.json" "${args[@]}") >>"$work/$name.txt" 2>&1 </dev/null || true
  if grep -q '^\[ok\]' "$work/$name.txt"; then outcome=holds
  elif grep -q '^\[violation\]' "$work/$name.txt"; then outcome=violated
  else echo "verify-lease: $name did not run to a result; output follows" >&2; tail -40 "$work/$name.txt" >&2; exit 2; fi
  states="$(grep -o '[0-9,]* distinct states found' "$work/$name.txt" | tail -1 || true)"
  echo "  $name: $outcome in $(( SECONDS - start ))s (${states:-no state count})"
}
# prove NAME DIR INIT STEPS [INVARIANTS]: Apalache checks that the invariants (default `inductive`, comma separated) hold after
# STEPS steps from INIT. Same outcome convention as run.
prove() {
  local name="$1" dir="$2" init="$3" steps="$4" invs="${5:-inductive}" start=$SECONDS
  echo "\$ (cd $dir && quint verify LeaseProof.qnt --main LeaseProof --init $init --invariant $invs --max-steps $steps)" >"$work/$name.txt"
  (cd "$dir" && quint verify LeaseProof.qnt --main LeaseProof --init "$init" --invariant "$invs" --max-steps "$steps") >>"$work/$name.txt" 2>&1 </dev/null || true
  if grep -q '^\[ok\]' "$work/$name.txt"; then outcome=holds
  elif grep -q '^\[violation\]' "$work/$name.txt"; then outcome=violated
  else echo "verify-lease: $name did not run to a result; output follows" >&2; tail -40 "$work/$name.txt" >&2; exit 2; fi
  echo "  $name: $outcome in $(( SECONDS - start ))s (Apalache)"
}
# expect NAME holds|violated: the last run must have that outcome, otherwise name the check and show its output
expect() {
  [ "$outcome" = "$2" ] && return 0
  echo "  UNEXPECTED: $1 should be '$2' but is '$outcome'. Output:"; sed -n '/Error:/,$p' "$work/$1.txt" | head -70; fail=1
}

case "${1:-}" in
  check)
    prep "$work/c"
    echo "LeaseSpec, the abstract spec (TLC):"
    run spec "$work/c" LeaseSpecCheck I:safeTasks T:terminalIsFinal T:nothingAfterResult; expect spec holds
    echo "LeaseProtocol refines LeaseSpec, and its invariants (TLC):"
    run safety "$work/c" Lease I:abstractSafe I:oneActiveLease I:discardsJustified T:refines; expect safety holds
    echo "liveness under fairness, finitely many faults (TLC):"
    run live "$work/c" LeaseLive T:everyTaskEnds; expect live holds
    echo "inductive invariant at 3 workers, 1 task, 2 attempts, any execution length (Apalache):"
    prove proof-init "$work/c" init 0; expect proof-init holds
    prove proof-step "$work/c" indInit 1; expect proof-step holds
    prove proof-implies "$work/c" indInit 0 abstractSafe,oneActiveLease,discardsJustified; expect proof-implies holds
    echo "result loss, the accepted risk: the property that holds, and the one that must fail:"
    run results-settle "$work/c" LeaseLive T:resultStoredUnlessLeaseGone; expect results-settle holds
    run results-stored "$work/c" LeaseLive T:everyResultStored; expect results-stored violated
    ;;
  mutants)
    echo "every mutant replaces one guard of LeaseGuards.qnt and runs one check; 'caught' must violate it, 'passes' must hold (the guard is redundant):"
    name=""; inst=""; check=""; want=""; ind=""
    flush() {
      [ -z "$name" ] && return 0
      [ -n "${ONLY:-}" ] && [ "$name" != "$ONLY" ] && return 0
      run "$name" "$work/m-$name" "$inst" ${check//,/ }
      if [ "$want" = caught ]; then expect "$name" violated; else expect "$name" holds; fi
      # the induction step on the same mutant (slow, so opt in): it shows which broken guards the proof also catches
      if [ -n "${INDUCTION:-}" ]; then prove "$name-induction" "$work/m-$name" indInit 1; expect "$name-induction" "$ind"; fi
    }
    while IFS='|' read -r kind a b c d e; do
      case "$kind" in
        mutant) flush; name="$a"; inst="$b"; check="$c"; want="$d"; ind="$e"; prep "$work/m-$a" ;;
        edit) # replace the whole line that defines $c in file $b
          awk -v def="$b" -v line="$c" '(index($0, "def " def "(") > 0) || (def == "ResultsDelivered" && index($0, "ResultsDelivered = ") > 0) { print line; next } { print }' "$work/m-$name/$a" > "$work/m-$name/$a.new"
          cmp -s "$work/m-$name/$a" "$work/m-$name/$a.new" && { echo "verify-lease: mutant $name: the edit of $b in $a changed nothing" >&2; exit 2; }
          mv "$work/m-$name/$a.new" "$work/m-$name/$a" ;;
      esac
    done < <(grep -v '^#' "$src/mutants.txt")
    flush
    ;;
  *) echo "usage: $0 check|mutants" >&2; exit 2 ;;
esac
exit $fail
