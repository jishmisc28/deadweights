#!/usr/bin/env node
// Measures scan time and compares predicted savings with what the disk reports.
//   node scripts/bench.js <folder on the filesystem to test> [--scale 4]
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { buildFixture } from './fixture.js';
import { volume } from '../src/platform.js';

const bin = fileURLToPath(new URL('../bin/deadweights.js', import.meta.url));
const argv = process.argv.slice(2);
let scale = 4;
let baseArg = null;
for (let idx = 0; idx < argv.length; idx++) {
  if (argv[idx] === '--scale') { scale = Number(argv[++idx]); }
  else if (!baseArg) { baseArg = argv[idx]; }
}
const base = path.resolve(baseArg ?? os.tmpdir());
const home = fs.mkdtempSync(path.join(base, 'dw-bench-'));
const env = { PATH: process.env.PATH, HOME: home, DEADWEIGHTS_HOME: path.join(home, '.dw') };
const dw = (...a) => { const t = process.hrtime.bigint(); const r = spawnSync(process.execPath, [bin, ...a], { env, encoding: 'utf8' }); return { ms: Number(process.hrtime.bigint() - t) / 1e6, ...r }; };
class BenchError extends Error {}
const fail = (msg) => { throw new BenchError(msg); };
const must = (name, r) => {
  if (r.error) fail(`${name} failed to start: ${r.error.message}`);
  if (r.status !== 0) fail(`${name} exited with ${r.status}${r.stderr?.trim() ? `: ${r.stderr.trim()}` : r.stdout?.trim() ? `: ${r.stdout.trim()}` : ''}`);
  return r;
};
const used = () => {
  for (let k = 0; k < 3; k++) {
    spawnSync('sync');
    if (process.platform === 'linux') spawnSync('sync', ['-f', home]);
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1500);
  }
  if (process.platform === 'darwin') {
    // On macOS APFS sparse images, statfs.bfree is capped by host free space,
    // which does not grow when blocks are freed inside the image. df -k reads
    // the volume's own used blocks (ATTR_VOL_SPACEUSED).
    const r = spawnSync('df', ['-k', home], { encoding: 'utf8' });
    if (r.status !== 0) fail(`df -k failed: ${r.stderr?.trim() || r.status}`);
    const cols = r.stdout.trim().split('\n').at(-1).trim().split(/\s+/);
    const usedK = Number(cols[2]);
    if (!Number.isFinite(usedK)) fail(`could not parse df -k output: ${r.stdout.trim()}`);
    return usedK * 1024;
  }
  const s = fs.statfsSync(home);
  return (s.blocks - s.bfree) * s.bsize;
};
try {
  // Fixture at scale S writes ~380 MB * S; on sparse images, reclaim does not
  // shrink the backing file before undo writes ~122 MB * S + 64 MB headroom.
  const needBytes = Math.ceil((scale * 510 + 128) * 1000 * 1000);
  const availBytes = fs.statfsSync(base).bavail * fs.statfsSync(base).bsize;
  if (availBytes < needBytes) {
    fail(`not enough free space on ${base}: need about ${Math.ceil(needBytes / 1e6)} MB for --scale ${scale}, only ${Math.floor(availBytes / 1e6)} MB available`);
  }
  const fx = buildFixture(home, { scale });
  const cold = must('cold scan', dw('--json'));
  const warm = [1, 2, 3, 4, 5].map(() => must('warm scan', dw('--json')).ms).sort((a, b) => a - b)[2];
  const r = JSON.parse(cold.stdout);
  const dry = must('reclaim --dry-run', dw('reclaim', '--dry-run', '--json', '--hardlink'));
  const items = JSON.parse(dry.stdout).filter((x) => x.kind === 'dedupe');
  if (!items.length) fail('reclaim --dry-run found no duplicate items to test');
  const u0 = used();
  const t = must('reclaim', dw('reclaim', '--select', items.map((x) => x.id).join(','), '--yes', '--hardlink', '--json'));
  const rec = JSON.parse(t.stdout);
  const recOk = (rec.results ?? []).filter((x) => x.ok);
  if (recOk.length !== items.length) {
    const why = (rec.results ?? []).filter((x) => !x.ok).map((x) => `${x.path}: ${x.why}`).join('; ');
    fail(`reclaim replaced ${recOk.length} of ${items.length} planned files${why ? ` (${why})` : ''}`);
  }
  const u1 = used();
  const u = must('undo', dw('undo', '--yes', '--json'));
  const und = JSON.parse(u.stdout);
  const undOk = (und.results ?? []).filter((x) => x.ok);
  if (undOk.length !== items.length) {
    const why = (und.results ?? []).filter((x) => !x.ok).map((x) => `${x.path}: ${x.why}`).join('; ');
    fail(`undo restored ${undOk.length} of ${items.length} planned files${why ? ` (${why})` : ''}`);
  }
  const u2 = used();
  console.log(JSON.stringify({
    date: new Date().toISOString(), platform: `${os.platform()} ${os.release()} ${os.arch()}`, cpus: os.cpus().length, node: process.version, filesystem: volume(home).type,
    modelBytes: r.totals.logical, firstScanMs: Math.round(cold.ms), warmScanMedianMs: Math.round(warm), plantedDuplicateBytes: fx.duplicateBytes,
    predictedFreed: items.reduce((n, x) => n + x.frees, 0), measuredFreed: u0 - u1, reclaimMs: Math.round(t.ms), measuredReturnedByUndo: u2 - u1,
  }, null, 2));
} catch (e) {
  console.error(e instanceof BenchError ? `bench: ${e.message}` : e.stack || e.message);
  process.exitCode = 1;
} finally { fs.rmSync(home, { recursive: true, force: true }); }
