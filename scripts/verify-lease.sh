#!/usr/bin/env bash
# Check the lease protocol (verification/lease, Quint). Usage: verify-lease.sh check|mutants
# Needs quint 0.35.x and java on PATH. Quint downloads its own Apalache on first use. Runs happen in a temporary copy of
# the folder, so nothing is written into the repository.
set -euo pipefail

root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
src="$root/verification/lease"
command -v java >/dev/null || { echo "verify-lease: java is required on PATH" >&2; exit 2; }
command -v quint >/dev/null || { echo "verify-lease: quint is required on PATH (run it through \`mise run verify:lease\`)" >&2; exit 2; }
quint --version | grep -q '^0\.35\.' || { echo "verify-lease: quint 0.35.x is required, found $(quint --version)" >&2; exit 2; }

work="$(mktemp -d)"
keep="${KEEP:-}"   # set when a check misbehaves, so its logs survive for the person reading the failure
trap '[ -n "$keep" ] || rm -rf "$work"' EXIT
# TLC defaults to an 8 GB heap, more than a small CI runner or container has
echo "{\"maxHeap\":\"-Xmx${TLC_HEAP:-1200m}\"}" > "$work/tlc.json"
fail=0

# A free port for one quint invocation's Apalache server, so two runs on one machine do not meet on the default 8822.
free_port() { python3 -c 'import socket; s = socket.socket(); s.bind(("127.0.0.1", 0)); print(s.getsockname()[1])'; }
command -v python3 >/dev/null || { echo "verify-lease: python3 is required (it picks a free port)" >&2; exit 2; }

# quintq DIR ARGS...: quint in DIR with its own Apalache endpoint and no colour (its output is classified by text)
quintq() { local dir="$1"; shift; (cd "$dir" && NO_COLOR=1 FORCE_COLOR=0 quint "$@" --server-endpoint "localhost:$(free_port)"); }

# classify NAME: set $outcome from the result line of $work/NAME.txt, whatever escapes quint printed; exit 2 if there is none
classify() {
  sed 's/\x1b\[[0-9;]*[A-Za-z]//g' "$work/$1.txt" > "$work/$1.clean"
  if grep -q '^\[ok\]' "$work/$1.clean"; then outcome=holds
  elif grep -q '^\[violation\]' "$work/$1.clean"; then outcome=violated
  else keep=1; echo "verify-lease: $1 did not run to a result; last 60 lines of its log (kept: $work/$1.txt):" >&2; tail -60 "$work/$1.clean" >&2; exit 2; fi
}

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
  quintq "$dir" verify "$inst.qnt" --main "$inst" --backend tlc --tlc-config "$work/tlc.json" "${args[@]}" >>"$work/$name.txt" 2>&1 </dev/null || true
  classify "$name"
  states="$(grep -o '[0-9,]* distinct states found' "$work/$name.clean" | tail -1 || true)"
  echo "  $name: $outcome in $(( SECONDS - start ))s (${states:-no state count})"
}
# prove NAME DIR INIT STEPS [INVARIANTS]: Apalache checks that the invariants (default `inductive`, comma separated) hold after
# STEPS steps from INIT. Same outcome convention as run.
prove() {
  local name="$1" dir="$2" init="$3" steps="$4" invs="${5:-inductive}" start=$SECONDS
  echo "\$ (cd $dir && quint verify LeaseProof.qnt --main LeaseProof --init $init --invariant $invs --max-steps $steps)" >"$work/$name.txt"
  quintq "$dir" verify LeaseProof.qnt --main LeaseProof --init "$init" --invariant "$invs" --max-steps "$steps" >>"$work/$name.txt" 2>&1 </dev/null || true
  classify "$name"
  echo "  $name: $outcome in $(( SECONDS - start ))s (Apalache)"
}
# expect NAME holds|violated: the last run must have that outcome, otherwise name the check and show its output
expect() {
  [ "$outcome" = "$2" ] && return 0
  keep=1; fail=1
  echo "  UNEXPECTED: $1 should be '$2' but is '$outcome'. Last 60 lines of its log (full log and trace files kept in $work, log: $work/$1.txt):"
  tail -60 "$work/$1.clean" | sed 's/^/    | /'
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
    prove proof-init "$work/c" init 0 inductive,domainClosed; expect proof-init holds
    prove proof-step "$work/c" indInit 1; expect proof-step holds
    prove proof-closed "$work/c" indInit 1 domainClosed; expect proof-closed holds
    prove proof-implies "$work/c" indInit 0 abstractSafe,oneActiveLease,discardsJustified; expect proof-implies holds
    echo "result loss, the accepted risk: the property that holds, and the one that must fail:"
    run results-settle "$work/c" LeaseLive T:resultStoredUnlessLeaseGone; expect results-settle holds
    run results-stored "$work/c" LeaseLive T:everyResultStored; expect results-stored violated
    ;;
  mutants)
    echo "every mutant replaces one guard of LeaseGuards.qnt and runs one check; 'caught' must violate it, 'passes' must hold (the guard is redundant):"
    name=""; inst=""; check=""; want=""; ind=""; cases=0; ran=0; edits=0; lineno=0
    [ -r "$src/mutants.txt" ] || { echo "verify-lease: $src/mutants.txt is missing or unreadable" >&2; exit 2; }
    flush() {
      [ -z "$name" ] && return 0
      [ "$edits" -gt 0 ] || { echo "verify-lease: mutants.txt: mutant '$name' has no edit line, so it would run the unbroken model" >&2; exit 2; }
      [ -n "${ONLY:-}" ] && [ "$name" != "$ONLY" ] && return 0
      ran=$((ran + 1))
      run "$name" "$work/m-$name" "$inst" ${check//,/ }
      if [ "$want" = caught ]; then expect "$name" violated; else expect "$name" holds; fi
      # the induction step on the same mutant (slow, so opt in): it shows which broken guards the proof also catches
      if [ -n "${INDUCTION:-}" ]; then prove "$name-induction" "$work/m-$name" indInit 1; expect "$name-induction" "$ind"; fi
    }
    while IFS='|' read -r kind a b c d e; do
      lineno=$((lineno + 1))
      case "$kind" in
        ""|"#"*) ;;
        mutant) flush; cases=$((cases + 1)); edits=0; name="$a"; inst="$b"; check="$c"; want="$d"; ind="$e"; prep "$work/m-$a" ;;
        edit) # replace the whole line that defines operator $b in file $a by $c
          [ -n "$name" ] || { echo "verify-lease: mutants.txt:$lineno: an edit before any mutant line" >&2; exit 2; }
          [ -f "$work/m-$name/$a" ] || { echo "verify-lease: mutants.txt:$lineno: mutant $name edits $a, which does not exist" >&2; exit 2; }
          awk -v def="$b" -v line="$c" 'BEGIN { n = 0 }
            (index($0, "def " def "(") > 0) || (def == "ResultsDelivered" && index($0, "ResultsDelivered = ") > 0) { print line; n++; next }
            { print }
            END { exit (n == 1 ? 0 : 3) }' "$work/m-$name/$a" > "$work/m-$name/$a.new" \
            || { echo "verify-lease: mutants.txt:$lineno: mutant $name: '$b' is not defined exactly once in $a, so the edit applied nowhere" >&2; exit 2; }
          mv "$work/m-$name/$a.new" "$work/m-$name/$a"; edits=$((edits + 1)) ;;
        *) echo "verify-lease: mutants.txt:$lineno: unknown record type '$kind' (expected mutant, edit, a comment or a blank line)" >&2; exit 2 ;;
      esac
    done < "$src/mutants.txt"
    flush
    [ -z "${ONLY:-}" ] || [ "$ran" -gt 0 ] || { echo "verify-lease: ONLY=$ONLY matched no mutant in mutants.txt, so nothing ran" >&2; exit 2; }
    [ "$cases" -gt 0 ] || { echo "verify-lease: $src/mutants.txt has no mutant lines" >&2; exit 2; }
    ;;
  *) echo "usage: $0 check|mutants" >&2; exit 2 ;;
esac
exit $fail
