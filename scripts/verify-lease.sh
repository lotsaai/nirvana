#!/usr/bin/env bash
# Model-check the lease protocol (verification/lease). Usage: verify-lease.sh check|mutants
# Needs `java` on PATH. Uses $TLA2TOOLS (a tla2tools.jar) or downloads v1.7.4 into .tools/ (sha256 checked).
set -euo pipefail

root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
dir="$root/verification/lease"
version="1.7.4"
sha256="936a262061c914694dfd669a543be24573c45d5aa0ff20a8b96b23d01e050e88"

command -v java >/dev/null || { echo "verify-lease: java is required on PATH" >&2; exit 2; }

jar="${TLA2TOOLS:-}"
if [ -n "$jar" ]; then
  # resolve now: TLC runs from verification/lease, so a relative override would point somewhere else
  [ -f "$jar" ] || { echo "verify-lease: TLA2TOOLS=$jar is not a file" >&2; exit 2; }
  jar="$(cd "$(dirname "$jar")" && pwd)/$(basename "$jar")"
else
  jar="$root/.tools/tla2tools-$version.jar"
  if [ ! -f "$jar" ]; then
    mkdir -p "$root/.tools"
    curl -fsSL -o "$jar.part" "https://github.com/tlaplus/tlaplus/releases/download/v$version/tla2tools.jar"
    mv "$jar.part" "$jar"
  fi
fi
echo "$sha256  $jar" | sha256sum -c --status - || { echo "verify-lease: $jar does not match the pinned sha256 of tla2tools $version" >&2; exit 2; }

out="$(mktemp -d)"
trap 'rm -rf "$out"' EXIT

# run NAME: model-check verification/lease/NAME.cfg, output in $out/NAME.txt. TLC's exit code is ignored: the text decides.
run() {
  local start=$SECONDS
  (cd "$dir" && java -XX:+UseParallelGC -Xmx"${TLC_HEAP:-1g}" -cp "$jar" tlc2.TLC -config "$1.cfg" \
    -workers auto -deadlock -nowarning -metadir "$out/meta-$1" Lease.tla >"$out/$1.txt" 2>&1) || true
  # TLC prints "Starting..." once it has parsed the spec; without it nothing was checked, which is an error, not a result.
  grep -q "^Starting\.\.\." "$out/$1.txt" || { echo "verify-lease: TLC did not run on $1.cfg:" >&2; head -20 "$out/$1.txt" >&2; exit 2; }
  states="$(grep -o '[0-9,]* distinct states found' "$out/$1.txt" | tail -1 || true)"
  echo "  $1: $(( SECONDS - start ))s, ${states:-no state count}"
}
passes() { grep -q "Model checking completed. No error has been found" "$out/$1.txt"; }
violates() { grep -q "$2" "$out/$1.txt"; }

fail=0
case "${1:-}" in
  check)
    echo "properties 1-5 must hold:"
    for c in safety safety-rogue safety-faults liveness; do
      run "$c"
      passes "$c" || { echo "  FAIL: $c found a violation, see below"; sed -n '/^Error:/,/^[0-9]* states generated/p' "$out/$c.txt" | head -80; fail=1; }
    done
    echo "property 6 (a queued result whose lease expires before delivery is lost) must FAIL, and only because of the expiry:"
    run expected-fail-result-lost
    run result-loss-only-by-expiry
    if violates expected-fail-result-lost "Temporal properties were violated" && passes result-loss-only-by-expiry; then
      echo "  fails as documented (README: Known accepted risk); every loss has the lease expired first"
    else
      echo "  UNEXPECTED: property 6 now holds, or a result is lost without its lease expiring; the documented risk no longer matches the model"; fail=1
    fi
    ;;
  mutants)
    echo "every broken variant must fail the property it targets (or, marked 'passes', be redundant as documented):"
    while read -r name want; do
      run "mut-$name"
      if [ "$want" = passes ]; then
        passes "mut-$name" && echo "    passes, redundant guard (README)" || { echo "    CHANGED: no longer redundant, update the README"; fail=1; }
      elif violates "mut-$name" "$want"; then echo "    caught: $want"; else echo "    NOT CAUGHT: expected '$want'"; fail=1; fi
    done <<'LIST'
deliver-no-owner-check Invariant NoStaleWrite is violated
deliver-ignores-expiry Invariant NoStaleWrite is violated
deliver-after-settle Invariant OneResult is violated
deliver-no-lease-id passes
claim-no-active-check Invariant OneActiveLease is violated
sweep-no-release-no-index Invariant OneActiveLease is violated
cancel-no-terminal-check Invariant TerminalIsFinal is violated
sweep-no-release Temporal properties were violated
LIST
    ;;
  *) echo "usage: $0 check|mutants" >&2; exit 2 ;;
esac
exit "$fail"
