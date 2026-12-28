import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import { buildFixture } from '../scripts/fixture.js';
import { BASE, run, snapshot, strays, tempHome, useHome } from './helpers.js';
import { fileFlags, isCompressedFlag, openFiles, volume } from '../src/platform.js';
import { shrinkCandidates, shrinkBlockReason, sqliteSidecar } from '../src/shrink.js';
import { shrinkPlan, undo } from '../src/apply.js';

const apfs = process.platform === 'darwin' && volume(BASE).type === 'apfs';
const fixture = (t, scale = 0.06) => {
  const home = tempHome();
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  buildFixture(home, { scale });
  return home;
};
const shrinkDry = (home, args = []) => JSON.parse(run(home, ['shrink', '--dry-run', '--json', ...args]).stdout);
const old = (p, days = 40) => { const d = new Date(Date.now() - days * 86400000); fs.utimesSync(p, d, d); return p; };
const putOld = (p, data = 'session line repeated text repeated text\n'.repeat(2000), days = 40) => {
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, data);
  return old(p, days);
};
const claudePath = (home, rel = '-tmp-demo/a.jsonl') => path.join(home, '.claude/projects', rel);

test('shrink compresses an old session, reports real blocks saved, and undo restores it byte for byte', (t) => {
  if (!apfs) return t.skip('needs macOS APFS and ditto');
  const home = fixture(t);
  const before = snapshot(home);
  const p = claudePath(home, '-Users-me-secret-project/a.jsonl');
  assert.equal(spawnSync('/usr/bin/xattr', ['-w', 'com.example.deadweights', 'keep-me', p]).status, 0);
  const orig = fs.readFileSync(p);
  const dry = shrinkDry(home);
  assert.equal(dry.items.length, 2);
  assert.equal(dry.items[0].tool, 'Claude Code');
  assert.equal(dry.items[1].tool, 'Codex');
  assert.ok(!JSON.stringify(dry).includes('secret-project'), 'project names are hidden in paths');
  assert.deepEqual(snapshot(home), before, 'dry run changes nothing');
  const st0 = fs.lstatSync(p, { bigint: true });

  const r = run(home, ['shrink', '--select', dry.items[0].id, '--yes']);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /Saved .* real disk blocks/);
  assert.ok(!r.stdout.includes('secret-project'));
  const st1 = fs.lstatSync(p, { bigint: true });
  assert.equal(Number(st1.size), Number(st0.size));
  assert.ok(Number(st1.blocks) < Number(st0.blocks), 'the filesystem allocated fewer blocks');
  assert.ok(isCompressedFlag(fileFlags([p]).get(p)), 'the file carries the compressed flag');
  assert.ok(fs.readFileSync(p).equals(orig), 'every byte reads the same');
  assert.equal(spawnSync('/usr/bin/xattr', ['-p', 'com.example.deadweights', p], { encoding: 'utf8' }).stdout.trim(), 'keep-me', 'xattrs survive shrink');
  assert.deepEqual(strays(snapshot(home)), []);
  const hist = JSON.parse(run(home, ['history', '--json']).stdout);
  assert.equal(hist[0].shrunk, 1);
  assert.ok(!JSON.stringify(hist).includes('secret-project'));

  const u = run(home, ['undo', '--yes']);
  assert.equal(u.status, 0, u.stdout + u.stderr);
  assert.ok(!u.stdout.includes('secret-project'), 'undo output hides project names too');
  assert.deepEqual(snapshot(home), before);
  assert.ok(!isCompressedFlag(fileFlags([p]).get(p)));
  assert.equal(spawnSync('/usr/bin/xattr', ['-p', 'com.example.deadweights', p], { encoding: 'utf8' }).stdout.trim(), 'keep-me', 'xattrs survive undo');
  assert.deepEqual(strays(snapshot(home)), []);

  const tx = path.join(home, '.dw/transactions', fs.readdirSync(path.join(home, '.dw/transactions'))[0]);
  const journal = fs.readFileSync(tx, 'utf8');
  assert.ok(!journal.includes('CANARY-SECRET'), 'journal stores no transcript contents');
});

test('shrink leaves open, recent, compressed, read-only, linked, small, oversized and SQLite files alone', async (t) => {
  if (!apfs) return t.skip('needs macOS APFS and ditto');
  const home = tempHome();
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const root = path.join(home, '.claude/projects');
  const ok = putOld(path.join(root, '-demo/ok.jsonl'));
  const openP = putOld(path.join(root, '-demo/open.jsonl'));
  const recent = putOld(path.join(root, '-demo/recent.jsonl'), undefined, 0);
  const readOnly = putOld(path.join(root, '-demo/read-only.jsonl')); fs.chmodSync(readOnly, 0o444);
  const linked = putOld(path.join(root, '-demo/linked.jsonl')); fs.linkSync(linked, path.join(root, '-demo/linked2.jsonl'));
  const small = putOld(path.join(root, '-demo/small.jsonl'), 'tiny');
  const huge = path.join(root, '-demo/huge.jsonl');
  fs.closeSync(fs.openSync(huge, 'w')); fs.truncateSync(huge, 4 * 1024 ** 3 + 1); old(huge);
  const src = putOld(path.join(root, '-demo/source.jsonl'));
  const compressed = path.join(root, '-demo/compressed.jsonl');
  const d = spawnSync('/usr/bin/ditto', ['--hfsCompression', src, compressed], { encoding: 'utf8' });
  assert.equal(d.status, 0, d.stderr);
  assert.ok(isCompressedFlag(fileFlags([compressed]).get(compressed)));
  fs.rmSync(src);
  // Old Cursor state database, and a recent one that looks live.
  const dbDir = path.join(home, 'Library/Application Support/Cursor/User/globalStorage');
  fs.mkdirSync(dbDir, { recursive: true });
  const db = path.join(dbDir, 'state.vscdb');
  fs.writeFileSync(db, 'SQLite format 3\0' + 'x'.repeat(50000));
  old(db, 2);
  const stateBefore = fs.readFileSync(db);

  const child = spawn(process.execPath, ['-e', `require('fs').openSync(${JSON.stringify(openP)}, 'r+'); console.log('up'); setInterval(()=>{},1e3)`]);
  t.after(() => child.kill());
  await new Promise((r) => child.stdout.once('data', r));
  try {
    const dry = shrinkDry(home);
    assert.deepEqual(dry.items.map((x) => x.display), ['~/.claude/projects/…/ok.jsonl']);
    const reasons = dry.skipped.map((x) => x.reason);
    for (const needle of ['open in another program', 'changed in the last 7 days', 'already compressed', 'read-only', 'has other hard links', 'smaller than 16 kB', 'over 4 GiB']) {
      assert.ok(reasons.some((r) => r.includes(needle)), `missing skip reason: ${needle} in ${reasons.join(' | ')}`);
    }
    assert.ok(dry.sqlite.some((x) => x.display === '~/Library/Application Support/Cursor/User/globalStorage/state.vscdb' && x.size === stateBefore.length && x.live), 'live SQLite database size is reported');
    assert.ok(fs.readFileSync(db).equals(stateBefore), 'SQLite database was not changed');
    assert.ok(fs.readFileSync(openP).length > 0);
    assert.ok(fs.readFileSync(compressed).length > 0);
    assert.ok(fs.lstatSync(huge).size > 4n * 1024n ** 3n);
    assert.equal(run(home, ['shrink', '--dry-run', '--json']).status, 0);
    const txt = run(home, ['shrink', '--dry-run']).stdout;
    assert.match(txt, /SQLite databases left alone/);
    assert.match(txt, /vendor's own fix/);
    assert.match(txt, /Eligible old sessions by tool/);
  } finally { child.kill(); }

  // Direct skip reasons also hold for the guard used at shrink time.
  const st = fs.lstatSync(small, { bigint: true });
  assert.match(shrinkBlockReason(small, st, { open: openFiles() }), /smaller than/);
  const dbSt = fs.lstatSync(db, { bigint: true });
  assert.equal(shrinkBlockReason(db, dbSt, { open: openFiles(), allowSqlite: true }), 'changed in the last 7 days');
  const oldDb = 'x'.repeat(50000);
  const oldDbPath = path.join(dbDir, 'old.sqlite');
  fs.writeFileSync(oldDbPath, oldDb);
  old(oldDbPath, 30);
  const oldDbSt = fs.lstatSync(oldDbPath, { bigint: true });
  assert.equal(shrinkBlockReason(oldDbPath, oldDbSt, { open: openFiles() }), 'SQLite databases are left alone');
  assert.equal(shrinkBlockReason(oldDbPath, oldDbSt, { open: openFiles(), allowSqlite: true }), null);
  fs.writeFileSync(`${oldDbPath}-wal`, 'pending');
  assert.equal(sqliteSidecar(oldDbPath), true);
  assert.equal(shrinkBlockReason(oldDbPath, oldDbSt, { open: openFiles(), allowSqlite: true }), 'has unsaved database changes');
  assert.ok(ok);
  assert.ok(recent);
});

test('shrink chooses nothing for you and refuses an edited file', (t) => {
  if (!apfs) return t.skip('needs macOS APFS and ditto');
  const home = fixture(t);
  const before = snapshot(home);
  assert.equal(run(home, ['shrink', '--yes']).status, 2);
  assert.equal(run(home, ['shrink', '--select', 'ffffffff', '--yes']).status, 2);
  assert.equal(run(home, ['shrink']).status, 2);
  assert.deepEqual(snapshot(home), before);
});

test('compressible check: random data is left as it is, with no temp files', (t) => {
  if (!apfs) return t.skip('needs macOS APFS and ditto');
  const home = tempHome();
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const p = putOld(path.join(home, '.claude/projects/-demo/random.jsonl'), crypto.randomBytes(300000));
  const before = snapshot(home);
  const dry = shrinkDry(home);
  assert.equal(dry.items.length, 1);
  const r = run(home, ['shrink', '--select', dry.items[0].id, '--yes']);
  assert.equal(r.status, 3, r.stdout + r.stderr);
  assert.match(r.stdout, /not compressed|did not save any blocks/);
  assert.deepEqual(snapshot(home), before);
  assert.deepEqual(strays(snapshot(home)), []);
  assert.equal(JSON.parse(run(home, ['history', '--json']).stdout)[0]?.shrunk ?? 0, 0);
  assert.ok(fs.existsSync(p));
});

test('a file replaced while shrink reads it keeps the new file and leaves nothing behind', async (t) => {
  if (!apfs) return t.skip('needs macOS APFS and ditto');
  const home = tempHome();
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  useHome(home);
  const p = putOld(path.join(home, '.claude/projects/-demo/a.jsonl'));
  const dry = shrinkCandidates({ open: openFiles() });
  assert.equal(dry.items.length, 1);
  const replacement = Buffer.from('NEW DOWNLOAD '.repeat(5000));
  let replaced = false;
  const r = await shrinkPlan([dry.items[0]], {
    onBytes: () => {
      if (replaced) return;
      replaced = true;
      const q = `${p}.new`;
      fs.writeFileSync(q, replacement);
      fs.renameSync(q, p);
    },
  });
  assert.equal(r.results[0].ok, false);
  assert.ok(r.results[0].why);
  assert.ok(fs.readFileSync(p).equals(replacement), 'the new file kept its bytes');
  assert.deepEqual(strays(snapshot(home)), []);
  assert.equal(JSON.parse(run(home, ['history', '--json']).stdout)[0]?.shrunk ?? 0, 0);
});

const shrinkPoints = ['shrink:intent', 'shrink:copied', 'shrink:verified', 'shrink:ready', 'shrink:backup', 'shrink:renamed', 'shrink:unlinked'];
for (const point of shrinkPoints) {
  test(`killed at ${point}: nothing lost, next run recovers, undo restores`, (t) => {
    if (!apfs) return t.skip('needs macOS APFS and ditto');
    const home = fixture(t);
    const before = snapshot(home);
    const p = claudePath(home, '-Users-me-secret-project/a.jsonl');
    const orig = fs.readFileSync(p);
    const dry = shrinkDry(home);
    const a = run(home, ['shrink', '--select', dry.items[0].id, '--yes'], { DEADWEIGHTS_TEST: '1', DEADWEIGHTS_FAILPOINT: point });
    assert.equal(a.signal, 'SIGKILL');
    assert.ok(fs.readFileSync(p).equals(orig), 'bytes are intact right after the crash');
    assert.match(run(home, []).stdout, /interrupted/);
    run(home, ['undo', '--yes']);                       // recovers and stops there
    run(home, ['undo', '--yes']);                       // undoes what had completed
    const h = JSON.parse(run(home, ['history', '--json', '--all']).stdout);
    assert.ok(h.every((x) => !x.interrupted));
    assert.deepEqual(snapshot(home), before);
    assert.deepEqual(strays(snapshot(home)), []);
  });
}

const undoPoints = ['undo:intent', 'undo:copied', 'undo:ready', 'undo:backup', 'undo:renamed', 'undo:unlinked'];
for (const point of undoPoints) {
  test(`killed at ${point} while undoing a shrink: undo can be run again`, (t) => {
    if (!apfs) return t.skip('needs macOS APFS and ditto');
    const home = fixture(t);
    const before = snapshot(home);
    const dry = shrinkDry(home);
    assert.equal(run(home, ['shrink', '--select', dry.items[0].id, '--yes']).status, 0);
    assert.equal(run(home, ['undo', '--yes'], { DEADWEIGHTS_TEST: '1', DEADWEIGHTS_FAILPOINT: point }).signal, 'SIGKILL');
    run(home, ['undo', '--yes']);
    run(home, ['undo', '--yes']);
    assert.deepEqual(snapshot(home), before);
    assert.deepEqual(strays(snapshot(home)), []);
  });
}

test('an edit to a shrunk file is kept and undo refuses it', (t) => {
  if (!apfs) return t.skip('needs macOS APFS and ditto');
  const home = fixture(t);
  const p = claudePath(home, '-Users-me-secret-project/a.jsonl');
  const dry = shrinkDry(home);
  assert.equal(run(home, ['shrink', '--select', dry.items[0].id, '--yes']).status, 0);
  fs.appendFileSync(p, 'EDIT');
  const edited = fs.readFileSync(p);
  const u = run(home, ['undo', '--yes']);
  assert.equal(u.status, 3);
  assert.match(u.stdout, /modified after it was shrunk/);
  assert.ok(fs.readFileSync(p).equals(edited));
  assert.deepEqual(strays(snapshot(home)), []);
});

test('Codex plain sessions and archived sessions are candidates; zstd files and hidden project folders are not shown', (t) => {
  if (!apfs) return t.skip('needs macOS APFS and ditto');
  const home = tempHome();
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const live = putOld(path.join(home, '.codex/sessions/2026/01/rollout-old.jsonl'));
  const archived = putOld(path.join(home, '.codex/archived_sessions/rollout-older.jsonl'));
  const zst = putOld(path.join(home, '.codex/sessions/2026/01/rollout-zstd.jsonl.zst'));
  const dbDir = path.join(home, '.grok/agent-host-daemon/projects/secret-project');
  fs.mkdirSync(dbDir, { recursive: true });
  const db = path.join(dbDir, 'threads.sqlite');
  fs.writeFileSync(db, 'x'.repeat(50000));
  old(db, 40);
  const dry = shrinkDry(home);
  assert.deepEqual(dry.items.map((x) => x.display).sort(), ['~/.codex/archived_sessions/rollout-older.jsonl', '~/.codex/sessions/2026/01/rollout-old.jsonl']);
  assert.equal(dry.items.find((x) => x.tool === 'Codex').what, 'session transcripts');
  assert.ok(dry.items.some((x) => x.what === 'archived sessions'));
  assert.ok(!JSON.stringify(dry).includes('secret-project'), 'hidden project folder names stay out of JSON');
  assert.ok(dry.sqlite.some((x) => x.display === '~/.grok/agent-host-daemon/projects/…/threads.sqlite' && x.size === 50000), 'SQLite from project folders is reported with its folder hidden');
  assert.ok(!JSON.stringify(dry).includes('rollout-zstd'), 'zstd sessions are left alone');
  assert.ok(live && archived && zst);
});

test('scan and shrink dry run never open agent files; shrink opens only the chosen session to compress and hash it', async (t) => {
  if (!apfs) return t.skip('needs macOS APFS and ditto');
  const home = tempHome();
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  useHome(home);
  const chosen = putOld(claudePath(home, '-secret-project/chosen.jsonl'), 'CHOSEN CANARY-SECRET ' + 'a'.repeat(400000));
  const other = putOld(claudePath(home, '-secret-project/other.jsonl'), 'OTHER CANARY-SECRET ' + 'b'.repeat(400000));
  const dryOut = run(home, ['shrink', '--dry-run', '--json']).stdout;
  const txt = run(home, ['shrink', '--dry-run']).stdout;
  assert.ok(!dryOut.includes('CANARY-SECRET'));
  assert.ok(!txt.includes('CANARY-SECRET'));
  assert.ok(!dryOut.includes('secret-project'));
  assert.ok(!txt.includes('secret-project'));

  const opened = [];
  const realOpen = fs.openSync;
  fs.openSync = function (p, ...args) {
    if (typeof p === 'string' && p.startsWith(path.join(home, '.claude'))) opened.push(path.resolve(p));
    return realOpen.call(fs, p, ...args);
  };
  try {
    const found = shrinkCandidates({ open: openFiles() });
    assert.deepEqual(opened, [], 'listing candidates opens no agent file');
    assert.equal(found.items.length, 2);
    const item = found.items.find((x) => x.path === chosen);
    const r = await shrinkPlan([item], {});
    assert.equal(r.results[0].ok, true, r.results[0].why);
    assert.ok(opened.some((x) => x === chosen), 'the chosen session was opened');
    assert.ok(opened.every((x) => x === chosen || x === path.dirname(chosen) || x.startsWith(path.join(path.dirname(chosen), '.deadweights-'))), 'no other agent file was opened');
  } finally { fs.openSync = realOpen; }
  assert.ok(isCompressedFlag(fileFlags([chosen]).get(chosen)));
  assert.ok(!isCompressedFlag(fileFlags([other]).get(other)), 'the session not chosen was not touched');
  assert.ok(fs.readFileSync(other, 'utf8').startsWith('OTHER CANARY-SECRET'));
  const hist = run(home, ['history', '--json']).stdout;
  assert.ok(!hist.includes('CANARY-SECRET'));
  assert.ok(!hist.includes('secret-project'));
  const r = await undo([...JSON.parse(hist)].pop().id);
  assert.ok(r.results.every((x) => x.ok));
});

test('shrink and recovery errors hide project folder names', (t) => {
  if (!apfs) return t.skip('needs macOS APFS and ditto');
  if (process.getuid?.() === 0) return t.skip('root can write to a read-only folder');
  const home = tempHome();
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const dir = path.join(home, '.claude/projects/-Users-me-secret-project');
  const p = putOld(path.join(dir, 'a.jsonl'));
  const dry = shrinkDry(home);
  assert.equal(dry.items.length, 1);
  fs.chmodSync(dir, 0o555);
  t.after(() => { try { fs.chmodSync(dir, 0o755); } catch { /* gone */ } });
  const fail = run(home, ['shrink', '--select', dry.items[0].id, '--yes']);
  assert.notEqual(fail.status, 0);
  assert.ok(!(fail.stdout + fail.stderr).includes('secret-project'), 'shrink errors do not print the project folder');
  assert.deepEqual(strays(snapshot(home)), []);
  fs.chmodSync(dir, 0o755);
  const crash = run(home, ['shrink', '--select', dry.items[0].id, '--yes'], { DEADWEIGHTS_TEST: '1', DEADWEIGHTS_FAILPOINT: 'shrink:copied' });
  assert.equal(crash.signal, 'SIGKILL');
  fs.chmodSync(dir, 0o555);
  const rec = run(home, ['undo', '--yes']);
  assert.match(rec.stdout + rec.stderr, /Could not recover/);
  assert.ok(!(rec.stdout + rec.stderr).includes('secret-project'), 'recovery errors do not print the project folder');
  fs.chmodSync(dir, 0o755);
  run(home, ['undo', '--yes']);
  assert.ok(fs.readFileSync(p).length > 0);
});

test('shrink skips a session whose old blocks are held by a clone, so the saving is real', (t) => {
  if (!apfs) return t.skip('needs macOS APFS and ditto');
  const home = tempHome();
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const p = putOld(path.join(home, '.claude/projects/-demo/cloned.jsonl'), 'same session line repeated text\n'.repeat(20000));
  const clone = `${p}.clone`;
  const c = spawnSync('/bin/cp', ['-c', p, clone], { encoding: 'utf8' });
  if (c.status !== 0) return t.skip('clone copy failed');
  const before = snapshot(home);
  const dry = shrinkDry(home);
  assert.equal(dry.items.length, 1);
  const r = run(home, ['shrink', '--select', dry.items[0].id, '--yes']);
  assert.equal(r.status, 3, r.stdout + r.stderr);
  assert.match(r.stdout, /would not free any disk blocks now/);
  assert.deepEqual(snapshot(home), before);
  assert.deepEqual(strays(snapshot(home)), []);
});

test('escape sequences in session filenames are cleaned before printing', (t) => {
  if (!apfs) return t.skip('needs macOS APFS and ditto');
  const home = tempHome();
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  putOld(path.join(home, '.claude/projects/-demo/evil\x1b[31mINJECT\x1b[0m.jsonl'));
  const dry = JSON.parse(run(home, ['shrink', '--dry-run', '--json']).stdout);
  assert.equal(dry.items.length, 1);
  assert.ok(!dry.items[0].display.includes('\x1b'), 'JSON display has no raw escape');
  assert.ok(dry.items[0].display.includes('\uFFFD'), 'control characters are replaced');
  const txt = run(home, ['shrink', '--dry-run']).stdout;
  assert.ok(!txt.includes('\x1b'), 'plain output has no raw escape');
});

test('recovery keeps the old file when a writer still holds the backup inode open', async (t) => {
  if (!apfs) return t.skip('needs macOS APFS and ditto');
  const home = tempHome();
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const dir = path.join(home, '.claude/projects/-demo');
  const p = putOld(path.join(dir, 'open-backup.jsonl'));
  const dry = shrinkDry(home);
  const a = run(home, ['shrink', '--select', dry.items[0].id, '--yes'], { DEADWEIGHTS_TEST: '1', DEADWEIGHTS_FAILPOINT: 'shrink:renamed' });
  assert.equal(a.signal, 'SIGKILL');
  const backup = fs.readdirSync(dir).find((n) => n.endsWith('.orig'));
  assert.ok(backup, 'crash left the original backup');
  const backupPath = path.join(dir, backup);
  const child = spawn(process.execPath, ['-e', `
    const fs = require('fs');
    const fd = fs.openSync(process.argv[1], 'r+');
    process.stdout.write('up\\n');
    process.stdin.once('data', () => { fs.writeSync(fd, 'HELLO', 0); process.stdout.write('written\\n'); });
    setInterval(() => {}, 1000);
  `, backupPath]);
  t.after(() => child.kill());
  await new Promise((r) => child.stdout.once('data', r));
  const rec = run(home, ['undo', '--yes']);
  assert.ok(!(rec.stdout + rec.stderr).includes('.deadweights-'), 'recovery output hides internal file names');
  assert.ok(!fs.existsSync(backupPath), 'backup was restored over the new copy');
  child.stdin.write('go\n');
  await new Promise((r) => child.stdout.once('data', r));
  child.kill();
  assert.ok(fs.readFileSync(p, 'utf8').startsWith('HELLO'), 'writes through the open original reach the restored file');
});
