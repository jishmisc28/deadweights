// Randomised shrink round trips on macOS APFS. Each scenario builds a random
// old-session tree, lists candidates from metadata, shrinks a random subset,
// checks every byte is unchanged and every saving was measured, undoes it,
// and compares the whole tree with how it started.
//   node test/shrink-fuzz.js [rounds=200] [seed]
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { snapshot, strays, tempHome, useHome } from './helpers.js';
import { shrinkCandidates } from '../src/shrink.js';
import { shrinkPlan, undo } from '../src/apply.js';
import { fileFlags, isCompressedFlag, openFiles, volume } from '../src/platform.js';

const total = Number(process.argv[2] ?? 200);
const seed = Number(process.argv[3] ?? Date.now() % 1e9);
const base = process.env.DW_TEST_DIR || '/tmp';
if (process.platform !== 'darwin' || volume(base).type !== 'apfs') {
  console.error('shrink-fuzz needs macOS APFS (set DW_TEST_DIR to an APFS folder)');
  process.exit(2);
}
const stats = { rounds: 0, files: 0, candidates: 0, shrunk: 0, left: 0, saved: 0 };
function rng(a) { return () => { a = (a + 0x6d2b79f5) | 0; let t = Math.imul(a ^ (a >>> 15), 1 | a); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; }; }
const must = (ok, msg) => { if (!ok) throw new Error(msg); };
const DAY = 86400000;

async function round(i) {
  const r = rng(seed + i);
  const int = (n) => Math.floor(r() * n);
  const home = tempHome();
  useHome(home);
  try {
    const dir = path.join(home, '.claude/projects', `-tmp-shrink-${i}`);
    fs.mkdirSync(dir, { recursive: true });
    const count = 1 + int(4);
    for (let k = 0; k < count; k++) {
      const kind = r();
      let data;
      if (kind < 0.65) {
        const lines = [];
        const n = 40 + int(160);
        for (let j = 0; j < n; j++) lines.push(JSON.stringify({ type: j % 2 ? 'assistant' : 'user', uuid: crypto.randomUUID(), sessionId: `s${i}`, cwd: `/tmp/demo-${i}`, message: { role: j % 2 ? 'assistant' : 'user', content: `round ${j} repeated text repeated text repeated text ${j * 13}` } }));
        data = Buffer.from(`${lines.join('\n')}\n`);
      } else if (kind < 0.8) data = Buffer.from('x'.repeat(17000 + int(50000)));
      else data = crypto.randomBytes(17000 + int(60000));
      const p = path.join(dir, `s${k}.jsonl`);
      fs.writeFileSync(p, data);
      const days = r() < 0.2 ? 0 : 8 + int(400);
      if (days === 0) { /* recent, must be skipped */ } else { const t = new Date(Date.now() - days * DAY - int(3600) * 1000); fs.utimesSync(p, t, t); }
      if (r() < 0.1) fs.chmodSync(p, 0o444);
      if (r() < 0.1) fs.linkSync(p, path.join(dir, `link-${k}.jsonl`));
      stats.files++;
    }
    const before = snapshot(home);
    const open = openFiles();
    must(open, 'open files could not be listed');
    const found = shrinkCandidates({ open });
    stats.candidates += found.items.length;
    const picked = found.items.filter(() => r() < 0.8);
    if (!picked.length && found.items.length && r() < 0.8) picked.push(found.items[int(found.items.length)]);
    const a = await shrinkPlan(picked, {});
    must(!strays(snapshot(home)).length, 'temporary files left behind');
    for (const res of a.results) {
      if (!res.ok) { stats.left++; continue; }
      stats.shrunk++; stats.saved += res.saved;
      must(res.saved > 0, 'a successful shrink must report real saved blocks');
      const item = picked.find((x) => x.path === res.path || x.display === res.path);
      const now = fs.lstatSync(item.path, { bigint: true });
      must(isCompressedFlag(fileFlags([item.path]).get(item.path)), 'successful shrink is marked compressed');
      must(res.before === item.allocated && res.after === Number(now.blocks) * 512, 'reported blocks equal what the filesystem shows');
      must(res.saved === res.before - res.after, 'saved equals blocks before minus after');
    }
    const mid = snapshot(home);
    for (const [k, v] of Object.entries(before)) if (v.sha) must(mid[k]?.sha === v.sha, `CONTENT LOST ${k}`);
    const u = await undo(a.id);
    must(u.results.every((x) => x.ok), `undo failed: ${JSON.stringify(u.results.filter((x) => !x.ok))}`);
    const after = snapshot(home);
    must(JSON.stringify(after) === JSON.stringify(before), `tree differs after undo: ${Object.keys(before).filter((k) => JSON.stringify(before[k]) !== JSON.stringify(after[k])).map((k) => JSON.stringify([k, before[k], after[k]])).join('\n')}`);
    stats.rounds++;
  } finally { fs.rmSync(home, { recursive: true, force: true }); }
}

const t0 = Date.now();
for (let i = 0; i < total; i++) {
  try { await round(i); } catch (e) { console.error(`FAILED round ${i} (seed ${seed}): ${e.stack}`); process.exit(1); }
}
console.log(JSON.stringify({ filesystem: 'apfs', seed, seconds: Math.round((Date.now() - t0) / 1000), ...stats }));
