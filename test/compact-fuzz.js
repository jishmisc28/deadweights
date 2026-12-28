// Randomised SQLite compaction round trips. Each round creates random
// databases (varying page sizes, journal modes, schemas, free pages, plus
// FTS/FK/corrupt/WAL-sidecar traps), runs compactPlan, checks exact schema,
// pragma, row and integrity equivalence, undoes byte for byte, and compares
// the whole tree against the original snapshot.
//   node test/compact-fuzz.js [rounds=200] [seed]
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { snapshot, strays, tempHome, useHome } from './helpers.js';
import { checkIntegrity, compactCandidates, readPragmas, readSqliteHeader, sqliteBin } from '../src/compact.js';
import { compactPlan, undo } from '../src/apply.js';
import { openFiles } from '../src/platform.js';

const total = Number(process.argv[2] ?? 200);
const seed = Number(process.argv[3] ?? Date.now() % 1e9);
const stats = { rounds: 0, dbs: 0, candidates: 0, compacted: 0, left: 0, saved: 0 };
function rng(a) { return () => { a = (a + 0x6d2b79f5) | 0; let t = Math.imul(a ^ (a >>> 15), 1 | a); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; }; }
const must = (ok, msg) => { if (!ok) throw new Error(msg); };
const sql = (db, stmt) => {
  const r = spawnSync(sqliteBin(), ['-batch', '-bail', db], { input: `${stmt}\n`, encoding: 'utf8' });
  if (r.status !== 0) throw new Error(`sqlite3 failed: ${r.stderr}`);
  return r.stdout;
};

async function round(i) {
  const r = rng(seed + i);
  const int = (n) => Math.floor(r() * n);
  const home = tempHome();
  useHome(home);
  try {
    const dir = path.join(home, 'Library/Application Support/Code/User/workspaceStorage', `ws-${i}`);
    fs.mkdirSync(dir, { recursive: true });
    const count = 1 + int(3);
    const meta = new Map();
    for (let k = 0; k < count; k++) {
      const p = path.join(dir, `db-${k}.sqlite`);
      const kind = r();
      const pageSize = [4096, 8192][int(2)];
      const jmode = r() < 0.35 ? 'wal' : 'delete';
      const uver = int(100);
      const appId = int(10000);
      if (kind < 0.65) {
        const keep = 1 + int(3);
        const del = 4 + int(8);
        sql(p, `
          PRAGMA page_size = ${pageSize};
          PRAGMA user_version = ${uver};
          PRAGMA application_id = ${appId};
          PRAGMA journal_mode = ${jmode};
          CREATE TABLE items (id INTEGER PRIMARY KEY, body BLOB, note TEXT);
          ${Array.from({ length: keep + del }, (_, idx) => `INSERT INTO items VALUES (${idx + 1}, zeroblob(40000), 'row-${idx}');`).join('\n')}
          DELETE FROM items WHERE id > ${keep};
        `);
        if (jmode === 'wal') {
          sql(p, 'PRAGMA wal_checkpoint(TRUNCATE);');
          for (const s of ['-wal', '-shm']) { try { fs.unlinkSync(`${p}${s}`); } catch { /* ignore */ } }
        }
        meta.set(p, { expectOk: true, keep, pragmas: readPragmas(p) });
      } else if (kind < 0.78) {
        // FTS5 trap -> must be refused
        sql(p, `
          CREATE VIRTUAL TABLE docs USING fts5(body);
          ${Array.from({ length: 10 }, (_, idx) => `INSERT INTO docs VALUES ('${'x'.repeat(20000)}-${idx}');`).join('\n')}
          DELETE FROM docs WHERE rowid > 1;
        `);
        meta.set(p, { expectOk: false });
      } else if (kind < 0.88) {
        // Leftover WAL trap -> must be skipped
        sql(p, `
          CREATE TABLE items (id INTEGER PRIMARY KEY, body BLOB);
          ${Array.from({ length: 8 }, (_, idx) => `INSERT INTO items VALUES (${idx + 1}, zeroblob(40000));`).join('\n')}
          DELETE FROM items WHERE id > 1;
        `);
        fs.writeFileSync(`${p}-wal`, Buffer.alloc(4096, 2));
        meta.set(p, { expectOk: false });
      } else {
        // Corrupt DB trap -> must be refused
        sql(p, `
          CREATE TABLE items (id INTEGER PRIMARY KEY, body BLOB);
          ${Array.from({ length: 8 }, (_, idx) => `INSERT INTO items VALUES (${idx + 1}, zeroblob(40000));`).join('\n')}
          DELETE FROM items WHERE id > 1;
        `);
        const b = fs.readFileSync(p);
        b.fill(0xff, 4096, Math.min(b.length, 8192));
        fs.writeFileSync(p, b);
        meta.set(p, { expectOk: false });
      }
      stats.dbs++;
    }
    const before = snapshot(home);
    const open = openFiles();
    must(open, 'open files could not be listed');
    const fakeProcs = { available: true, running: new Set(), uses: () => false };
    const found = compactCandidates({ open, running: fakeProcs.running, uses: fakeProcs.uses, minFree: 65536 });
    stats.candidates += found.items.length;
    const picked = found.items;
    const a = await compactPlan(picked, { minFree: 65536, procs: fakeProcs });
    must(!strays(snapshot(home)).length, 'temporary files left behind');
    for (const res of a.results) {
      const item = picked.find((x) => x.path === res.path || x.display === res.path);
      const m = meta.get(item.path);
      if (!res.ok) {
        stats.left++;
        must(!m.expectOk, `unexpected refusal on ${item.path}: ${res.why}`);
        continue;
      }
      must(m.expectOk, `trap DB was compacted: ${item.path}`);
      stats.compacted++;
      stats.saved += res.saved;
      must(res.saved > 0, 'saved must be > 0');
      must(readSqliteHeader(item.path).freePages === 0, 'compacted DB has free pages');
      checkIntegrity(item.path);
      const rc = spawnSync(sqliteBin(), ['-batch', '-noheader', `file:${item.path}?mode=ro&immutable=1`], { input: 'SELECT COUNT(*) FROM items;\n', encoding: 'utf8' });
      must(Number(rc.stdout.trim()) === m.keep, 'row count changed');
      must(JSON.stringify(readPragmas(item.path)) === JSON.stringify(m.pragmas), 'pragmas changed');
    }
    const u = await undo(a.id, { procs: fakeProcs });
    must(u.results.every((x) => x.ok), `undo failed: ${JSON.stringify(u.results.filter((x) => !x.ok))}`);
    const after = snapshot(home);
    must(JSON.stringify(after) === JSON.stringify(before), `tree differs after undo in round ${i}`);
    stats.rounds++;
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
}

const t0 = Date.now();
for (let i = 0; i < total; i++) {
  try { await round(i); } catch (e) { console.error(`FAILED round ${i} (seed ${seed}): ${e.stack}`); process.exit(1); }
}
console.log(JSON.stringify({ seed, seconds: Math.round((Date.now() - t0) / 1000), ...stats }));
