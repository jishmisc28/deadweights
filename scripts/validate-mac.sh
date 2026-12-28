#!/bin/bash
# Checks deadweights on a real Mac.
#
# Destructive tests run only inside a temporary APFS disk image that this script
# creates and deletes. Your own files are scanned read-only, and only if you
# pass --scan-home. Writes mac-validation-<date>.txt next to where you run it.
#
#   bash scripts/validate-mac.sh [--scan-home]
set -u
[ "$(uname)" = Darwin ] || { echo "This script is for macOS."; exit 2; }
ROOT=$(cd "$(dirname "$0")/.." && pwd)
OUT="$PWD/mac-validation-$(date +%Y%m%d-%H%M%S).txt"
VOL="dwtest$$"; IMG=$(mktemp -d)/dw.sparseimage; MNT="/Volumes/$VOL"
FAILED=0
say() { echo "$@" | tee -a "$OUT"; }
check() { local name=$1; shift; if "$@" >"$IMG.log" 2>&1; then say "PASS  $name"; else say "FAIL  $name"; sed 's/^/      /' "$IMG.log" | tail -n 40 | tee -a "$OUT"; FAILED=$((FAILED + 1)); fi; }
cleanup() { hdiutil detach "$MNT" -force >/dev/null 2>&1; rm -rf "$(dirname "$IMG")"; }
trap cleanup EXIT

say "deadweights Mac validation, $(date)"
say "macOS $(sw_vers -productVersion) $(uname -m)"
command -v node >/dev/null || { say "FAIL  Node.js is not installed. Get version 20 or newer from https://nodejs.org"; exit 1; }
say "node $(node -v), $(/usr/bin/perl -e 'print "perl $^V"')"
node -e 'process.exit(parseInt(process.versions.node)>=20?0:1)' || { say "FAIL  Node 20 or newer is needed"; exit 1; }

hdiutil create -size 6g -type SPARSE -fs APFS -volname "$VOL" "$IMG" >/dev/null && hdiutil attach "$IMG" -nobrowse >/dev/null || { say "FAIL  could not create the test disk image"; exit 1; }
[ -d "$MNT" ] || { say "FAIL  the test disk image did not mount"; exit 1; }

cat > "$IMG.sh" <<'T'
set -eu
P="$ROOT/helper/fsprobe.pl"; cd "$MNT"
dd if=/dev/urandom of=a bs=1m count=64 2>/dev/null; sync
/usr/bin/perl "$P" clone "$MNT/a" "$MNT/b"
cmp a b
printf '%s\0' "$MNT/a" "$MNT/b" | /usr/bin/perl "$P" private | tee p; [ "$(grep -c '^ok 0 ' p)" = 2 ]
cp a c 2>/dev/null; cat a > d; sync
printf '%s\0' "$MNT/d" | /usr/bin/perl "$P" private | tee q; n=$(awk '{print $2}' q); [ "$n" -ge 67108864 ]
xattr -w com.example.test hello a; /usr/bin/perl "$P" xattrs "$MNT/a" "$MNT/d"; [ "$(xattr -p com.example.test d)" = hello ]
rm -f a b c d p q
T
export ROOT MNT
check "clonefile, private sizes and extended attributes through the helper" bash "$IMG.sh"
check "full test suite on APFS" env DW_TEST_DIR="$MNT" node --test --test-timeout=600000 "$ROOT"/test/reclaim.test.js "$ROOT"/test/unit.test.js "$ROOT"/test/shrink.test.js
check "25 randomised apply and undo round trips on APFS" env DW_TEST_DIR="$MNT" node "$ROOT/test/fuzz.js" 25
check "25 randomised shrink and undo round trips on APFS" env DW_TEST_DIR="$MNT" node "$ROOT/test/shrink-fuzz.js" 25
# Sparse images do not return freed blocks to the host until removed; recreate a clean image for the benchmark.
hdiutil detach "$MNT" -force >/dev/null 2>&1 || true
rm -f "$IMG"
hdiutil create -size 6g -type SPARSE -fs APFS -volname "$VOL" "$IMG" >/dev/null && hdiutil attach "$IMG" -nobrowse >/dev/null || { say "FAIL  could not recreate the test disk image for benchmark"; exit 1; }
SCALE=6
AVAIL_MB=$(df -m "$MNT" | awk 'NR==2 {print $4}')
if [ "${AVAIL_MB:-0}" -lt 3400 ]; then SCALE=4; fi
if [ "${AVAIL_MB:-0}" -lt 2300 ]; then SCALE=2; fi
if node "$ROOT/scripts/bench.js" "$MNT" --scale "$SCALE" >"$IMG.bench" 2>&1; then
  tee -a "$OUT" < "$IMG.bench"
  check "predicted savings within 3% of what the disk reports" node -e 'const b=JSON.parse(require("fs").readFileSync(process.argv[1]));process.exit(Math.abs(b.predictedFreed-b.measuredFreed)<=0.03*b.predictedFreed?0:1)' "$IMG.bench"
else say "FAIL  benchmark"; tail -n 20 "$IMG.bench" | tee -a "$OUT"; FAILED=$((FAILED + 1)); fi
if [ "${1:-}" = --scan-home ]; then
  say ""; say "Read-only scan of this Mac (nothing is changed):"
  for run in first second; do s=$(date +%s); node "$ROOT/bin/deadweights.js" --json >"$IMG.scan"; say "  $run scan took $(( $(date +%s) - s )) s"; done
  node -e 'const r=JSON.parse(require("fs").readFileSync(process.argv[1]));console.log(JSON.stringify({totals:r.totals,reclaimable:r.reclaimable,duplicateSets:r.duplicates.length,warnings:r.warnings.length},null,2))' "$IMG.scan" | tee -a "$OUT"
fi
say ""
[ $FAILED = 0 ] && say "All checks passed." || say "$FAILED check(s) failed. Please attach this file to an issue; it holds no file names from your home folder."
say "Saved to $OUT"
exit $FAILED
