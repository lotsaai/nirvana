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
if [ -z "$jar" ]; then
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
  states="$(grep -o '[0-9,]* distinct states found' "$out/$1.txt" | tail -1 || true)"
  echo "  $1: $(( SECONDS - start ))s, ${states:-no state count}"
}
passes() { grep -q "Model checking completed. No error has been found" "$out/$1.txt"; }
violates() { grep -q "$2" "$out/$1.txt"; }

fail=0
case "${1:-}" in
  check)
    echo "safety (properties 1-4) and liveness (property 5) must pass:"
    for c in safety safety-faults liveness; do
      run "$c"
      passes "$c" || { echo "  FAIL: $c found a violation, see below"; sed -n '/^Error:/,/^[0-9]* states generated/p' "$out/$c.txt" | head -80; fail=1; }
    done
    echo "expected finding (property 6, a result lost across a disconnect longer than the lease TTL) must FAIL:"
    run expected-fail-result-lost
    if violates expected-fail-result-lost "Temporal properties were violated"; then
      echo "  fails as documented (README: Known accepted risk)"
    else
      echo "  UNEXPECTED: property 6 now holds or the run broke; the documented risk no longer matches the model"; fail=1
    fi
    ;;
  mutants)
    echo "every broken variant must fail the property it targets:"
    while read -r name want; do
      run "mut-$name"
      if violates "mut-$name" "$want"; then echo "    caught: $want"; else echo "    NOT CAUGHT: expected '$want'"; fail=1; fi
    done <<'LIST'
deliver-no-lease-id Invariant NoStaleWrite is violated
deliver-ignores-expiry Invariant NoStaleWrite is violated
deliver-after-settle Invariant OneResult is violated
claim-no-active-check Invariant OneActiveLease is violated
sweep-no-release-no-index Invariant OneActiveLease is violated
cancel-no-terminal-check Invariant TerminalIsFinal is violated
sweep-no-release Temporal properties were violated
LIST
    ;;
  *) echo "usage: $0 check|mutants" >&2; exit 2 ;;
esac
exit "$fail"
