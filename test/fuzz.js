// Randomised round trips. Each scenario builds a random tree of model files,
// checks every duplicate claim against an independent comparison, reclaims
// everything, checks no byte changed, undoes it, and compares the whole tree.
//   node test/fuzz.js [scenarios=2000] [seed]
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { snapshot, contents, strays, tempHome, useHome } from './helpers.js';
import { scan } from '../src/scan.js';
import { applyPlan, undo } from '../src/apply.js';
import { reclaimItems } from '../src/cli.js';
import { cloneFile, volume } from '../src/platform.js';

const total = Number(process.argv[2] ?? 2000);
const seed = Number(process.argv[3] ?? Date.now() % 1e9);
const stats = { scenarios: 0, files: 0, claims: 0, replaced: 0, quarantined: 0, skipped: 0, clones: 0, hardlinks: 0 };
function rng(a) { return () => { a = (a + 0x6d2b79f5) | 0; let t = Math.imul(a ^ (a >>> 15), 1 | a); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; }; }
const sha = (b) => crypto.createHash('sha256').update(b).digest('hex');
const must = (ok, msg) => { if (!ok) throw new Error(msg); };

async function scenario(i) {
  const r = rng(seed + i);
  const int = (n) => Math.floor(r() * n);
  const home = tempHome();
  useHome(home);
  const cow = volume(home).cow;
  const made = [];
  try {
    const pool = [];
    for (let k = 0; k < 2 + int(3); k++) {
      const b = crypto.createHash('shake256', { outputLength: 300000 + int(4) * 4096 }).update(`${seed}:${i}:${k}`).digest();
      pool.push(b);
      if (r() < 0.6) { const n = Buffer.from(b); n[100000 + int(20000)] ^= 1 << int(8); pool.push(n); }           // same size and samples, one bit apart
      if (r() < 0.3) pool.push(b.subarray(0, b.length - 1));                                                       // a truncated copy
      if (r() < 0.2) pool.push(Buffer.concat([b.subarray(0, 100000), Buffer.alloc(131072), b.subarray(100000)])); // has a hole when written sparse
    }
    const dirs = ['.lmstudio/models/a/b', '.lmstudio/models/c/d', 'ComfyUI/models/x', 'models', '.cache/llama.cpp', '.ollama/models/blobs', '.cache/huggingface/hub/models--o--m/blobs'];
    const count = 3 + int(9);
    for (let k = 0; k < count; k++) {
      const d = path.join(home, dirs[int(dirs.length)]);
      fs.mkdirSync(d, { recursive: true });
      const data = pool[int(pool.length)];
      const cas = d.endsWith('blobs');
      const name = cas ? (d.includes('.ollama') ? `sha256-${sha(data)}` : sha(data)) : `m${k} ${['x', 'é', "q'uote", '$(id)', 'new\nline'][int(5)]}.gguf`;
      const p = path.join(d, name);
      if (fs.existsSync(p)) continue;
      const src = made[int(made.length || 1)];
      const how = r();
      if (how < 0.1 && src && !cas) { fs.linkSync(src, p); continue; }
      if (how < 0.2 && src && !cas) { fs.symlinkSync(src, p); continue; }
      if (how < 0.35 && src && !cas && cow) cloneFile(src, p);
      else if (data.length > 420000) { const fd = fs.openSync(p, 'w'); for (let o = 0; o < data.length; o += 4096) { const c = data.subarray(o, o + 4096); if (c.some((x) => x)) fs.writeSync(fd, c, 0, c.length, o); } fs.ftruncateSync(fd, data.length); fs.closeSync(fd); } else fs.writeFileSync(p, data);
      fs.chmodSync(p, [0o644, 0o600, 0o640, 0o444, 0o755][int(5)]);
      const t = 1.6e9 + int(1e8) + r();
      fs.utimesSync(p, t, t);
      made.push(p); stats.files++;
    }
    if (r() < 0.4) { const d = path.join(home, '.ollama/models/blobs'); fs.mkdirSync(d, { recursive: true }); const p = path.join(d, `sha256-${'cd'.repeat(32)}-partial`); fs.writeFileSync(p, 'x'.repeat(5000)); fs.utimesSync(p, 1.6e9, 1.6e9); }
    fs.mkdirSync(path.join(home, '.ollama/models/manifests'), { recursive: true });

    const before = snapshot(home);
    const o = { minSize: 1000, hardlink: r() < 0.7, processes: false, cache: r() < 0.5 };
    const report = await scan(o);
    for (const d of report.duplicates) for (const c of d.copies) {
      must(d.status === 'verified', 'expected verified');
      must(fs.readFileSync(d.keep.path).equals(fs.readFileSync(c.path)), `FALSE DUPLICATE ${c.path}`);
      stats.claims++;
    }
    const items = reclaimItems(report).filter(() => r() < 0.85);
    if (items.length && r() < 0.15) { const v = items[int(items.length)]; const p = v.path ?? v.paths[0]; const m = fs.statSync(p).mode; fs.chmodSync(p, 0o600); fs.appendFileSync(p, '!'); fs.chmodSync(p, m); before[path.relative(home, p)] = snapshot(home)[path.relative(home, p)]; } // changes behind our back
    const a = await applyPlan(items, { recentMs: 0 });
    for (const x of a.results) { if (!x.ok) stats.skipped++; else if (x.kind === 'dedupe') stats.replaced++; else stats.quarantined++; }
    for (const it of items) if (it.kind === 'dedupe') stats[it.method === 'clone' ? 'clones' : 'hardlinks']++;
    const mid = snapshot(home);
    must(!strays(mid).length, 'temporary files left behind');
    const gone = new Set(a.results.filter((x) => x.ok && x.held).map((x) => path.relative(home, x.path)));
    for (const [k, v] of Object.entries(contents(before))) must(gone.has(k) || mid[k]?.sha === v, `CONTENT LOST ${k}`);
    const u = await undo(a.id);
    must(u.results.every((x) => x.ok), `undo failed: ${JSON.stringify(u.results.filter((x) => !x.ok))}`);
    const after = snapshot(home);
    must(JSON.stringify(after) === JSON.stringify(before), `tree differs after undo: ${Object.keys(before).filter((k) => JSON.stringify(before[k]) !== JSON.stringify(after[k])).map((k) => JSON.stringify([k, before[k], after[k]]))}`);
    stats.scenarios++;
  } finally { fs.rmSync(home, { recursive: true, force: true }); }
}

const t0 = Date.now();
for (let i = 0; i < total; i++) {
  try { await scenario(i); } catch (e) { console.error(`FAILED scenario ${i} (seed ${seed}): ${e.stack}`); process.exit(1); }
}
console.log(JSON.stringify({ filesystem: volume(process.env.DW_TEST_DIR || '/tmp').type, seed, seconds: Math.round((Date.now() - t0) / 1000), ...stats }));
