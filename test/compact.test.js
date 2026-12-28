import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { run, snapshot, strays, tempHome, useHome } from './helpers.js';
import { checkCompactSchema, checkIntegrity, compactCandidates, readPragmas, readSqliteHeader, sqliteBin } from '../src/compact.js';
import { compactPlan, undo } from '../src/apply.js';

const sql = (db, stmt) => {
  const r = spawnSync(sqliteBin(), ['-batch', '-bail', db], { input: `${stmt}\n`, encoding: 'utf8' });
  if (r.status !== 0) throw new Error(`sqlite3 failed: ${r.stderr}`);
  return r.stdout;
};

const appBase = (name) => (process.platform === 'darwin' ? `Library/Application Support/${name}` : `.config/${name}`);

/** Creates a bloated SQLite database with free pages in a supported agent history folder. */
function makeBloatedDb(home, rel = `${appBase('Code')}/User/workspaceStorage/proj-secret/state.vscdb`, opts = {}) {
  const p = path.join(home, rel);
  fs.mkdirSync(path.dirname(p), { recursive: true });
  const pageSize = opts.pageSize ?? 4096;
  const userVer = opts.userVersion ?? 11;
  const appId = opts.applicationId ?? 4242;
  const autoVacuum = opts.autoVacuum ?? 0;
  const journalMode = opts.journalMode ?? 'delete';
  const rows = opts.rows ?? 16;
  sql(p, `
    PRAGMA page_size = ${pageSize};
    PRAGMA auto_vacuum = ${autoVacuum};
    PRAGMA user_version = ${userVer};
    PRAGMA application_id = ${appId};
    PRAGMA journal_mode = ${journalMode};
    CREATE TABLE ItemTable (key TEXT UNIQUE ON CONFLICT REPLACE, value BLOB);
    ${Array.from({ length: rows }, (_, i) => `INSERT INTO ItemTable VALUES ('k${i}', zeroblob(150000));`).join('\n')}
    DELETE FROM ItemTable WHERE key NOT IN ('k0', 'k1');
  `);
  if (journalMode === 'wal') {
    sql(p, 'PRAGMA wal_checkpoint(TRUNCATE);');
    for (const s of ['-wal', '-shm']) { try { fs.unlinkSync(`${p}${s}`); } catch { /* ignore */ } }
  }
  const t = new Date(Date.now() - 20 * 86400000);
  fs.utimesSync(p, t, t);
  return p;
}

const compactDry = (home, args = []) => JSON.parse(run(home, ['compact', '--dry-run', '--json', ...args]).stdout);

test('compact measures free pages from header, compacts via VACUUM INTO, keeps original in quarantine, undoes byte for byte, and purges', (t) => {
  const home = tempHome();
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const p = makeBloatedDb(home, `${appBase('Code')}/User/workspaceStorage/proj-secret/state.vscdb`, {
    pageSize: 8192, userVersion: 17, applicationId: 9001, autoVacuum: 2,
  });
  if (process.platform === 'darwin') {
    assert.equal(spawnSync('/usr/bin/xattr', ['-w', 'com.example.dw', 'keep-db', p]).status, 0);
  }
  const before = snapshot(home);
  const hdr0 = readSqliteHeader(p);
  assert.ok(hdr0.freeBytes > 1.5e6, `expected >1.5MB free pages, got ${hdr0.freeBytes}`);
  assert.equal(hdr0.isWal, false);

  const dry = compactDry(home);
  assert.equal(dry.items.length, 1);
  assert.equal(dry.items[0].tool, 'VS Code');
  assert.equal(dry.items[0].estimate, false);
  assert.ok(!JSON.stringify(dry).includes('proj-secret'), 'workspace folder names are hidden');
  assert.deepEqual(snapshot(home), before, 'dry run changes nothing');

  const r = run(home, ['compact', '--select', dry.items[0].id, '--yes']);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /Original .* is in quarantine/);
  assert.match(r.stdout, /deadweights purge/);
  assert.ok(!r.stdout.includes('proj-secret'));

  const hdr1 = readSqliteHeader(p);
  assert.equal(hdr1.freePages, 0);
  assert.ok(hdr1.pageCount < hdr0.pageCount);
  assert.deepEqual(readPragmas(p), {
    page_size: 8192, user_version: 17, application_id: 9001, encoding: 'UTF-8', auto_vacuum: 2, journal_mode: 'delete',
  });
  assert.equal(sql(p, 'SELECT COUNT(*) FROM ItemTable;').trim(), '2');
  assert.equal(sql(p, 'PRAGMA integrity_check;').trim(), 'ok');
  if (process.platform === 'darwin') {
    assert.equal(spawnSync('/usr/bin/xattr', ['-p', 'com.example.dw', p], { encoding: 'utf8' }).stdout.trim(), 'keep-db');
  }
  assert.deepEqual(strays(snapshot(home)), []);

  const hist = JSON.parse(run(home, ['history', '--json']).stdout);
  assert.equal(hist[0].compacted, 1);

  // Byte-for-byte undo restores exact original file
  const u = run(home, ['undo', '--yes']);
  assert.equal(u.status, 0, u.stdout + u.stderr);
  assert.deepEqual(snapshot(home), before);

  // Compact again, then purge quarantined original
  const dry2 = compactDry(home);
  const r2 = JSON.parse(run(home, ['compact', '--select', dry2.items[0].id, '--yes', '--json']).stdout);
  assert.equal(r2.results[0].ok, true);
  const pg = JSON.parse(run(home, ['purge', r2.id, '--yes', '--json']).stdout);
  assert.equal(pg.results[0].ok, true);
  assert.equal(pg.results[0].bytes, r2.results[0].origBytes, 'purge reports the full quarantined original size');
  assert.equal(fs.existsSync(path.join(home, '.dw/quarantine', r2.id, '1')), false);
});

test('compact refuses virtual/FTS tables and referenced tables without INTEGER PRIMARY KEY, while allowing INTEGER PRIMARY KEY and WITHOUT ROWID', (t) => {
  const home = tempHome();
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));

  const fts = path.join(home, 'fts.db');
  sql(fts, 'CREATE VIRTUAL TABLE docs USING fts5(title, body); INSERT INTO docs VALUES ("a", "b");');
  assert.throws(() => checkCompactSchema(fts), /virtual or full-text/);

  const fkBad = path.join(home, 'fk-bad.db');
  sql(fkBad, 'CREATE TABLE parent (code TEXT UNIQUE); CREATE TABLE child (p TEXT REFERENCES parent(code));');
  assert.throws(() => checkCompactSchema(fkBad), /no INTEGER PRIMARY KEY.*foreign key/);

  const trigBad = path.join(home, 'trig-bad.db');
  sql(trigBad, 'CREATE TABLE items (name TEXT); CREATE TABLE log (msg TEXT); CREATE TRIGGER tr AFTER INSERT ON items BEGIN INSERT INTO log VALUES (NEW.rowid); END;');
  assert.throws(() => checkCompactSchema(trigBad), /no INTEGER PRIMARY KEY.*trigger/);

  const viewBad = path.join(home, 'view-bad.db');
  sql(viewBad, 'CREATE TABLE items (name TEXT); CREATE VIEW v AS SELECT rowid, name FROM items;');
  assert.throws(() => checkCompactSchema(viewBad), /no INTEGER PRIMARY KEY.*view/);

  const fkOk = path.join(home, 'fk-ok.db');
  sql(fkOk, 'CREATE TABLE parent (id INTEGER PRIMARY KEY, code TEXT UNIQUE); CREATE TABLE child (id INTEGER PRIMARY KEY, pid INTEGER REFERENCES parent(id));');
  assert.doesNotThrow(() => checkCompactSchema(fkOk));

  const withoutRowid = path.join(home, 'without-rowid.db');
  sql(withoutRowid, 'CREATE TABLE kv (k TEXT PRIMARY KEY, v BLOB) WITHOUT ROWID; CREATE VIEW v AS SELECT k FROM kv;');
  assert.doesNotThrow(() => checkCompactSchema(withoutRowid));
});

test('compact refuses leftover WAL file, corrupt database, open database/WAL/SHM, and running owning app', async (t) => {
  const home = tempHome();
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));

  const walDb = makeBloatedDb(home, `${appBase('Code')}/User/workspaceStorage/w1/wal.db`);
  fs.writeFileSync(`${walDb}-wal`, Buffer.alloc(4096, 1));

  const corruptDb = makeBloatedDb(home, `${appBase('Code')}/User/workspaceStorage/c1/corrupt.db`);
  const buf = fs.readFileSync(corruptDb);
  // Corrupt a data page past the 100-byte header so header scan sees it, then integrity_check refuses it.
  buf.fill(0xff, 4096, 8192);
  fs.writeFileSync(corruptDb, buf);

  const openDb = makeBloatedDb(home, `${appBase('Code')}/User/workspaceStorage/o1/open.db`);
  const child = spawn(process.execPath, ['-e', "require('fs').openSync(process.env.DW_OPEN_P, 'r+'); console.log('up'); setInterval(()=>{},1e3)"], {
    env: { ...process.env, DW_OPEN_P: openDb },
  });
  t.after(() => child.kill());
  await new Promise((r) => child.stdout.once('data', r));

  try {
    const dry = compactDry(home);
    const reasons = dry.skipped.map((s) => s.reason);
    assert.ok(reasons.some((r) => r.includes('leftover WAL file')), `expected WAL skip in ${reasons.join(' | ')}`);
    assert.ok(reasons.some((r) => r.includes('open in another program')), `expected open skip in ${reasons.join(' | ')}`);
    // Corrupt DB passed header check, so compacting it must refuse via integrity_check without altering it.
    const corruptItem = dry.items.find((x) => x.display.endsWith('corrupt.db'));
    assert.ok(corruptItem, 'corrupt DB with valid header shows up in dry-run');
    const corruptBefore = fs.readFileSync(corruptDb);
    const r = JSON.parse(run(home, ['compact', '--select', corruptItem.id, '--yes', '--json']).stdout);
    assert.equal(r.results[0].ok, false);
    assert.match(r.results[0].why, /corrupt|malformed|integrity_check/i);
    assert.ok(fs.readFileSync(corruptDb).equals(corruptBefore));

    // Owning app running must block compaction
    useHome(home);
    const okDb = makeBloatedDb(home, `${appBase('Code')}/User/workspaceStorage/app1/app.db`);
    const c = compactCandidates({
      open: { holder: () => null },
      running: new Set(['code']),
      uses: () => false,
    });
    assert.ok(!c.items.some((x) => x.path === okDb));
    assert.ok(c.skipped.some((x) => x.reason.includes('VS Code is running')));
  } finally {
    child.kill();
  }
});

test('compact refuses when database is edited after compaction on undo, preserving the edit', (t) => {
  const home = tempHome();
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const p = makeBloatedDb(home);
  const dry = compactDry(home);
  assert.equal(run(home, ['compact', '--select', dry.items[0].id, '--yes']).status, 0);
  sql(p, "INSERT INTO ItemTable VALUES ('new-row', X'deadbeef');");
  const edited = fs.readFileSync(p);
  const u = JSON.parse(run(home, ['undo', '--yes', '--json']).stdout);
  assert.equal(u.results[0].ok, false);
  assert.match(u.results[0].why, /modified after it was compacted/);
  assert.ok(fs.readFileSync(p).equals(edited), 'edit is preserved');
});

const compactPoints = [
  'compact:intent', 'compact:compacted', 'compact:verified', 'compact:ready',
  'compact:backup', 'compact:quarantined', 'compact:renamed', 'compact:unlinked',
];
for (const point of compactPoints) {
  test(`killed at ${point}: nothing lost, next run recovers, undo restores`, (t) => {
    const home = tempHome();
    t.after(() => fs.rmSync(home, { recursive: true, force: true }));
    const p = makeBloatedDb(home);
    const before = snapshot(home);
    const id = compactDry(home).items[0].id;
    const a = run(home, ['compact', '--select', id, '--yes'], { DEADWEIGHTS_TEST: '1', DEADWEIGHTS_FAILPOINT: point });
    assert.equal(a.signal, 'SIGKILL');
    // Immediately after crash, the DB at target must be valid SQLite with all rows intact.
    assert.equal(sql(p, 'PRAGMA integrity_check;').trim(), 'ok');
    assert.equal(sql(p, 'SELECT COUNT(*) FROM ItemTable;').trim(), '2');
    // First undo recovers the interrupted run.
    run(home, ['undo', '--yes']);
    assert.deepEqual(strays(snapshot(home)), []);
    // Second undo reverses if the swap had completed.
    run(home, ['undo', '--yes']);
    assert.deepEqual(snapshot(home), before);
  });
}

const undoCompactPoints = ['undoc:intent', 'undoc:linked', 'undoc:ready', 'undoc:backup', 'undoc:renamed', 'undoc:unlinked'];
for (const point of undoCompactPoints) {
  test(`killed at ${point} while undoing a compact: undo can be run again`, (t) => {
    const home = tempHome();
    t.after(() => fs.rmSync(home, { recursive: true, force: true }));
    const p = makeBloatedDb(home);
    const before = snapshot(home);
    const id = compactDry(home).items[0].id;
    assert.equal(run(home, ['compact', '--select', id, '--yes']).status, 0);
    const k = run(home, ['undo', '--yes'], { DEADWEIGHTS_TEST: '1', DEADWEIGHTS_FAILPOINT: point });
    assert.equal(k.signal, 'SIGKILL');
    assert.equal(sql(p, 'PRAGMA integrity_check;').trim(), 'ok');
    assert.equal(sql(p, 'SELECT COUNT(*) FROM ItemTable;').trim(), '2');
    run(home, ['undo', '--yes']); // recovers
    run(home, ['undo', '--yes']); // finishes undo if still done
    assert.deepEqual(snapshot(home), before);
    assert.deepEqual(strays(snapshot(home)), []);
  });
}

test('compact preserves WAL journal_mode and works cleanly on generated VS Code, Cursor, Grok Build and Antigravity database schemas', async (t) => {
  const home = tempHome();
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  useHome(home);
  const dbs = [
    makeBloatedDb(home, `${appBase('Code')}/User/workspaceStorage/w1/state.vscdb`, { journalMode: 'delete' }),
    makeBloatedDb(home, `${appBase('Cursor')}/User/globalStorage/state.vscdb`, { journalMode: 'wal' }),
    makeBloatedDb(home, '.grok/agent-host-daemon/sessions/s1/session.sqlite', { journalMode: 'wal' }),
    makeBloatedDb(home, '.gemini/antigravity/conversations/c1.db', { journalMode: 'wal' }),
  ];
  const fakeProcs = { available: true, running: new Set(), uses: () => false };
  const dry = compactCandidates({ open: { holder: () => null }, running: fakeProcs.running, uses: fakeProcs.uses });
  assert.equal(dry.items.length, 4);
  assert.equal(dry.items.filter((x) => x.estimate).length, 3, 'WAL databases are labeled as estimates');
  const r = await compactPlan(dry.items, { procs: fakeProcs });
  assert.equal(r.results.filter((x) => x.ok).length, 4, JSON.stringify(r.results));
  for (const db of dbs) {
    checkIntegrity(db);
    const rCount = spawnSync(sqliteBin(), ['-batch', '-noheader', `file:${db}?mode=ro&immutable=1`], { input: 'SELECT COUNT(*) FROM ItemTable;\n', encoding: 'utf8' });
    assert.equal(rCount.stdout.trim(), '2');
  }
  assert.equal(readPragmas(dbs[1]).journal_mode, 'wal');
  assert.equal(readPragmas(dbs[2]).journal_mode, 'wal');
  assert.equal(readPragmas(dbs[3]).journal_mode, 'wal');
  const u = await undo(r.id, { procs: fakeProcs });
  assert.equal(u.results.every((x) => x.ok), true);
});

test('compact refuses a database opened mid-way and refuses when the disk lacks free space', async (t) => {
  const home = tempHome();
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  useHome(home);
  const p = makeBloatedDb(home);
  const before = snapshot(home);
  const fakeProcs = { available: true, running: new Set(), uses: () => false };
  const dry = compactCandidates({ open: { holder: () => null }, running: fakeProcs.running, uses: fakeProcs.uses });
  assert.equal(dry.items.length, 1);

  // Full disk check: require more free space than exists on disk
  const full = await compactPlan(dry.items, { procs: fakeProcs, spaceMargin: 1e16 });
  assert.equal(full.results[0].ok, false);
  assert.match(full.results[0].why, /not enough free space/);
  assert.deepEqual(snapshot(home), before);

  // Opened mid-way: open the DB after dry-run discovery, before compactPlan executes
  const child = spawn(process.execPath, ['-e', "require('fs').openSync(process.env.DW_OPEN_P, 'r+'); console.log('up'); setInterval(()=>{},1e3)"], {
    env: { ...process.env, DW_OPEN_P: p },
  });
  t.after(() => child.kill());
  await new Promise((r) => child.stdout.once('data', r));
  try {
    const mid = await compactPlan(dry.items, { procs: fakeProcs });
    assert.equal(mid.results[0].ok, false);
    assert.match(mid.results[0].why, /open in another program/);
    assert.deepEqual(snapshot(home), before);
  } finally {
    child.kill();
  }
});

test('compact refuses a database with subtle index corruption where integrity_check exits 0 with non-ok output', (t) => {
  const home = tempHome();
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const p = path.join(home, 'badidx.db');
  sql(p, "CREATE TABLE t (id INTEGER PRIMARY KEY, code TEXT); CREATE INDEX idx_code ON t(code); INSERT INTO t VALUES (1, 'ALPHA12345'), (2, 'BETA12345');");
  const buf = fs.readFileSync(p);
  const needle = Buffer.from('ALPHA12345');
  const first = buf.indexOf(needle);
  const second = buf.indexOf(needle, first + 1);
  assert.ok(second > 0, 'index copy of string found');
  buf[second] = 'Z'.charCodeAt(0);
  fs.writeFileSync(p, buf);
  assert.throws(() => checkIntegrity(p), /integrity_check/);
});
