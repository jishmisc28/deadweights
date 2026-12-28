#!/bin/bash
# Full-disk and racing-writer checks. Linux, root (loop mounts). Everything happens inside temporary images.
#   sudo test/hostile.sh [path-to-mkfs.btrfs]
set -eu
cd "$(dirname "$0")/.."
W=$(mktemp -d); M="$W/mnt"; mkdir "$M"
cleanup() { umount "$M" 2>/dev/null || true; rm -rf "$W"; }
trap cleanup EXIT
MKBTRFS=${1:-$(command -v mkfs.btrfs || true)}
sums() { (cd "$1" && find . -path ./.dw -prune -o -type f -print0 | sort -z | xargs -0 sha256sum); }
D="node $PWD/bin/deadweights.js"

echo "== undo with a full disk"
if [ -n "$MKBTRFS" ]; then truncate -s 400M "$W/i"; "$MKBTRFS" -q "$W/i"; else truncate -s 200M "$W/i"; mkfs.ext4 -q "$W/i"; fi
mount -o loop "$W/i" "$M"
export HOME="$M/h" DEADWEIGHTS_HOME="$M/h/.dw"
node scripts/fixture.js "$HOME" --scale 0.2 >/dev/null; sync
sums "$HOME" > "$W/before"
ids=$($D reclaim --dry-run --json --hardlink | node -e 'console.log(JSON.parse(require("fs").readFileSync(0)).filter(i=>i.kind=="dedupe").map(i=>i.id).join())')
$D reclaim --select "$ids" --yes --hardlink | grep Freed
dd if=/dev/zero of="$M/filler" bs=1M 2>/dev/null || true; sync
set +e; $D undo --yes > "$W/out" 2>&1; code=$?; set -e
echo "exit $code: $(grep -m1 -iE 'space|full' "$W/out")"
[ $code -ne 0 ]; sums "$HOME" | diff - "$W/before" && echo "contents intact with the disk full"
echo "== reclaim with a full disk"
rm "$M/filler"; sync; $D undo --yes >/dev/null; sums "$HOME" | diff - "$W/before" && echo "undo worked once space was back"
dd if=/dev/zero of="$M/filler" bs=1M 2>/dev/null || true; dd if=/dev/zero of="$M/filler2" bs=1k 2>/dev/null || true; sync
set +e; $D reclaim --select "$ids" --yes --hardlink > "$W/out" 2>&1; echo "exit $?: $(tail -n 2 "$W/out" | tr -s '\n ' ' ' | cut -c1-140)"; set -e
sums "$HOME" | diff - "$W/before" && echo "contents intact"
rm -f "$M/filler" "$M/filler2"; sync; $D undo --yes >/dev/null || true
sums "$HOME" | diff - "$W/before" && echo "contents intact after recovery"

echo "== a program writing to the files while they are being reclaimed"
lost=0; done_=0; left=0
for i in $(seq 1 ${ROUNDS:-40}); do
  H="$M/r"; rm -rf "$H"; export HOME="$H" DEADWEIGHTS_HOME="$H/.dw"
  node scripts/fixture.js "$H" --scale 0.06 >/dev/null
  T="$H/.lmstudio/models/lmstudio-community/Qwen3-14B-GGUF/Qwen3-14B-Q4_K_M.gguf"
  id=$($D reclaim --dry-run --json --hardlink | T="$T" node -e 'console.log(JSON.parse(require("fs").readFileSync(0)).find(i=>i.paths[0]==process.env.T).id)')
  # Opens, writes a counter, closes, over and over. The last write must always survive.
  node -e 'const fs=require("fs");const p=process.argv[1];const end=Date.now()+ +process.argv[2];let n=0;const b=Buffer.alloc(8);setTimeout(()=>{const go=()=>{for(let k=0;k<1;k++){let fd;try{fd=fs.openSync(p,"r+")}catch{continue}b.writeBigUInt64LE(BigInt(++n));fs.writeSync(fd,b,0,8,4096);fs.closeSync(fd)}if(Date.now()<end)setTimeout(go,Math.random()*3);else{const r=Buffer.alloc(8);const f=fs.openSync(p,"r");fs.readSync(f,r,0,8,4096);if(n&&r.readBigUInt64LE()!==BigInt(n)){console.log("LOST",n,r.readBigUInt64LE());process.exit(9)}}};go()},+process.argv[3])' "$T" 700 $((RANDOM % 330)) > "$W/w" &
  w=$!
  $D reclaim --select "$id" --yes --hardlink > "$W/out" 2>&1 && done_=$((done_+1)) || left=$((left+1))
  wait $w || { lost=$((lost+1)); cat "$W/w"; }
done
echo "rounds ${ROUNDS:-40}: replaced $done_, left alone $left, lost writes $lost"
[ $lost -eq 0 ]
