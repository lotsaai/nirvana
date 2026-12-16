#!/usr/bin/env bash
# Passes only when LeaseLockBroken violates the write invariants and LeaseLockFixed holds all.
set -uo pipefail
cd "$(dirname "$0")"
RUN_STEPS=12 RUN_SAMPLES=20000 VERIFY_STEPS=10
fail=0

# check <Broken|Fixed> <run|verify> <invariant> <expect: violated|holds>
check() {
  local mod="LeaseLock$1" tool="$2" inv="$3" want="$4" out got
  if [ "$tool" = run ]; then
    out=$(quint run "$mod.qnt" --invariant "$inv" --max-steps "$RUN_STEPS" --max-samples "$RUN_SAMPLES" 2>&1)
  else
    out=$(quint verify "$mod.qnt" --invariant "$inv" --max-steps "$VERIFY_STEPS" 2>&1)
  fi
  if grep -q '\[violation\]' <<<"$out"; then got=violated
  elif grep -q '\[ok\]' <<<"$out"; then got=holds
  else got=error; fi
  if [ "$got" = "$want" ]; then echo "PASS $mod quint $tool $inv: $got"
  else echo "FAIL $mod quint $tool $inv: wanted $want, got $got"; fail=1; fi
  # show the counterexample for the broken write invariant
  if [ "$1" = Broken ] && [ "$inv" != singleLiveHolder ] && [ "$inv" != writesWereLive ] && [ "$got" = violated ]; then sed -n "/^\[State 0\]/,\$p" <<<"$out"; fi
  [ "$got" = error ] && echo "$out"
}

for m in Broken Fixed; do quint typecheck "LeaseLock$m.qnt" >/dev/null && echo "PASS typecheck $m" || { echo "FAIL typecheck $m"; fail=1; }; done
for tool in run verify; do
  check Broken "$tool" singleLiveHolder holds
  check Broken "$tool" writesWereLive violated
  check Broken "$tool" writesInGrantOrder violated
  check Broken "$tool" noWriteAfterRelease violated
  for inv in singleLiveHolder writesWereLive writesInGrantOrder noWriteAfterRelease; do check Fixed "$tool" "$inv" holds; done
done
exit $fail
