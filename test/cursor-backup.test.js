import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { run, snapshot, tempHome } from './helpers.js';
import { inspectCursorBackup } from '../src/cursor-backup.js';
import { sqliteBin } from '../src/compact.js';

const CANARY_TITLE = 'SECRET-BACKUP-TITLE-7733';
const CANARY_TEXT = 'SECRET-BACKUP-MESSAGE-6644';
const appBase = (name) => (process.platform === 'darwin' ? `Library/Application Support/${name}` : `.config/${name}`);
const cursorGs = (home) => path.join(home, appBase('Cursor'), 'User', 'globalStorage');

const sql = (db, stmt) => {
  fs.mkdirSync(path.dirname(db), { recursive: true });
  const r = spawnSync(sqliteBin(), ['-batch', '-bail', db], { input: `${stmt}\n`, encoding: 'utf8' });
  if (r.status !== 0) throw new Error(`sqlite3 failed: ${r.stderr}`);
};

function makeDb(dbPath, { chats = ['c1'], extraSql = '', padBytes = 0 } = {}) {
  sql(dbPath, `
    CREATE TABLE ItemTable (key TEXT UNIQUE ON CONFLICT REPLACE, value BLOB);
    CREATE TABLE composerHeaders (composerId TEXT PRIMARY KEY, value TEXT);
    CREATE TABLE cursorDiskKV (key TEXT UNIQUE ON CONFLICT REPLACE, value BLOB);
    ${chats.map((id) => `INSERT INTO composerHeaders VALUES ('${id}', '{"title":"${CANARY_TITLE}"}');`).join('\n')}
    ${chats.map((id) => `INSERT INTO cursorDiskKV VALUES ('composerData:${id}', '{"msg":"${CANARY_TEXT}"}');`).join('\n')}
    ${chats.map((id) => `INSERT INTO cursorDiskKV VALUES ('bubbleId:${id}:b1', '{"msg":"${CANARY_TEXT}"}');`).join('\n')}
    ${padBytes > 0 ? `INSERT INTO cursorDiskKV VALUES ('agentKv:blob:pad', zeroblob(${padBytes}));` : ''}
    ${extraSql}
  `);
  return dbPath;
}

function makeOlder(p, deltaSec = 3600) {
  const d = new Date(Date.now() - deltaSec * 1000);
  fs.utimesSync(p, d, d);
}

const noOpen = { holder: () => null };
const noRunning = new Set();

test('cursor backup: safe backup is verified, reclaimed with undo, purged, and leaks no chat text or WAL files', (t) => {
  const home = tempHome();
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const gs = cursorGs(home);
  const live = makeDb(path.join(gs, 'state.vscdb'), { chats: ['c1', 'c2'], padBytes: 200000 });
  const backup = makeDb(path.join(gs, 'state.vscdb.backup'), { chats: ['c1'], padBytes: 200000 });
  makeOlder(backup, 7200);

  const info = inspectCursorBackup({ globalStorageDir: gs, running: noRunning, open: noOpen });
  assert.equal(info.safe, true, info.why);
  assert.equal(info.backupChatsWithMessages, 1);
  assert.equal(info.onlyInBackupWithMessages, 0);
  assert.equal(fs.existsSync(`${live}-wal`), false);
  assert.equal(fs.existsSync(`${live}-shm`), false);
  assert.equal(fs.existsSync(`${backup}-wal`), false);
  assert.equal(fs.existsSync(`${backup}-shm`), false);

  // Full CLI scan -> reclaim -> undo -> reclaim -> purge (when Cursor is not running on this machine, test via direct scan/reclaim if Cursor is closed, or verify report rendering)
  const before = snapshot(home);
  const scanRes = run(home, ['--json']);
  assert.equal(scanRes.status, 0, scanRes.stderr);
  assert.ok(!scanRes.stdout.includes(CANARY_TITLE));
  assert.ok(!scanRes.stdout.includes(CANARY_TEXT));
  const report = JSON.parse(scanRes.stdout);
  const entry = report.agents.find((a) => a.kind === 'backup');
  assert.ok(entry, 'backup entry present in scan');

  // If Cursor happens to be closed on this host, also exercise full reclaim -> undo -> purge CLI round trip.
  if (!entry.blocked) {
    const firstScreen = run(home, []).stdout;
    assert.match(firstScreen, /Cursor: old database backup \(state\.vscdb\.backup\)/);
    assert.match(firstScreen, /deadweights reclaim/);

    const rec = run(home, ['reclaim', '--select', entry.id, '--yes', '--json']);
    assert.equal(rec.status, 0, rec.stdout + rec.stderr);
    const txId = JSON.parse(rec.stdout).id;
    assert.equal(fs.existsSync(backup), false, 'backup moved to quarantine');
    assert.equal(fs.existsSync(live), true, 'live state.vscdb untouched');

    const und = run(home, ['undo', '--yes']);
    assert.equal(und.status, 0, und.stdout + und.stderr);
    assert.deepEqual(snapshot(home), before, 'undo restored backup byte for byte');

    const rec2 = run(home, ['reclaim', '--select', entry.id, '--yes', '--json']);
    const tx2 = JSON.parse(rec2.stdout).id;
    const pur = run(home, ['purge', tx2, '--yes']);
    assert.equal(pur.status, 0, pur.stdout + pur.stderr);
    assert.equal(fs.existsSync(backup), false, 'backup deleted after purge');
    assert.equal(fs.existsSync(live), true, 'live state.vscdb still intact after purge');
    assert.ok(txId && tx2);
  }
});

test('cursor backup: refuses when Cursor is running, process list unavailable, open handle, or openFiles fails', (t) => {
  const home = tempHome();
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const gs = cursorGs(home);
  makeDb(path.join(gs, 'state.vscdb'), { chats: ['c1'], padBytes: 100000 });
  const backup = makeDb(path.join(gs, 'state.vscdb.backup'), { chats: ['c1'], padBytes: 100000 });
  makeOlder(backup, 3600);

  assert.equal(inspectCursorBackup({ globalStorageDir: gs, running: new Set(['cursor']), open: noOpen }).safe, false);
  assert.match(inspectCursorBackup({ globalStorageDir: gs, running: new Set(['cursor']), open: noOpen }).why, /Cursor is running/);
  assert.equal(inspectCursorBackup({ globalStorageDir: gs, running: null, open: noOpen }).safe, false);
  assert.equal(inspectCursorBackup({ globalStorageDir: gs, running: noRunning, open: null }).safe, false);
  assert.equal(inspectCursorBackup({ globalStorageDir: gs, running: noRunning, open: { holder: (p) => (p.endsWith('state.vscdb') ? { pid: 99 } : null) } }).safe, false);
  assert.equal(inspectCursorBackup({ globalStorageDir: gs, running: noRunning, uses: () => true, open: noOpen }).safe, false);
});

test('cursor backup: refuses when live DB is missing, corrupt, has leftover WAL, or backup is newer', (t) => {
  // 1. Live missing
  const h1 = tempHome();
  t.after(() => fs.rmSync(h1, { recursive: true, force: true }));
  makeDb(path.join(cursorGs(h1), 'state.vscdb.backup'), { chats: ['c1'], padBytes: 100000 });
  const r1 = inspectCursorBackup({ globalStorageDir: cursorGs(h1), running: noRunning, open: noOpen });
  assert.equal(r1.safe, false);
  assert.match(r1.why, /missing/);

  // 2. Live corrupt
  const h2 = tempHome();
  t.after(() => fs.rmSync(h2, { recursive: true, force: true }));
  const live2 = path.join(cursorGs(h2), 'state.vscdb');
  const b2 = makeDb(path.join(cursorGs(h2), 'state.vscdb.backup'), { chats: ['c1'], padBytes: 100000 });
  fs.writeFileSync(live2, 'not a sqlite file at all');
  makeOlder(b2, 3600);
  const r2 = inspectCursorBackup({ globalStorageDir: cursorGs(h2), running: noRunning, open: noOpen });
  assert.equal(r2.safe, false);
  assert.match(r2.why, /integrity_check/);

  // 3. Leftover non-empty WAL beside live state.vscdb
  const h3 = tempHome();
  t.after(() => fs.rmSync(h3, { recursive: true, force: true }));
  const live3 = makeDb(path.join(cursorGs(h3), 'state.vscdb'), { chats: ['c1'], padBytes: 100000 });
  const b3 = makeDb(path.join(cursorGs(h3), 'state.vscdb.backup'), { chats: ['c1'], padBytes: 100000 });
  makeOlder(b3, 3600);
  fs.writeFileSync(`${live3}-wal`, Buffer.alloc(4096, 1));
  const r3 = inspectCursorBackup({ globalStorageDir: cursorGs(h3), running: noRunning, open: noOpen });
  assert.equal(r3.safe, false);
  assert.match(r3.why, /leftover state\.vscdb-wal/);

  // 4. Backup newer than live
  const h4 = tempHome();
  t.after(() => fs.rmSync(h4, { recursive: true, force: true }));
  const live4 = makeDb(path.join(cursorGs(h4), 'state.vscdb'), { chats: ['c1'], padBytes: 100000 });
  makeDb(path.join(cursorGs(h4), 'state.vscdb.backup'), { chats: ['c1'], padBytes: 100000 });
  makeOlder(live4, 7200);
  const r4 = inspectCursorBackup({ globalStorageDir: cursorGs(h4), running: noRunning, open: noOpen });
  assert.equal(r4.safe, false);
  assert.match(r4.why, /newer than live/);
});

test('cursor backup: refuses when backup has unique chat, missing message row, shorter message, unclear inline chat, or extra table', (t) => {
  // 1. Chat with messages only in backup
  const h1 = tempHome();
  t.after(() => fs.rmSync(h1, { recursive: true, force: true }));
  makeDb(path.join(cursorGs(h1), 'state.vscdb'), { chats: ['c1'], padBytes: 100000 });
  const b1 = makeDb(path.join(cursorGs(h1), 'state.vscdb.backup'), { chats: ['c1', 'c-only-backup'], padBytes: 100000 });
  makeOlder(b1, 3600);
  const r1 = inspectCursorBackup({ globalStorageDir: cursorGs(h1), running: noRunning, open: noOpen });
  assert.equal(r1.safe, false);
  assert.equal(r1.onlyInBackupWithMessages, 1);
  assert.equal(r1.missingBubbleKeys, 1);

  // 2. Shared chat has shorter bubbleId value in live (truncated message)
  const h2 = tempHome();
  t.after(() => fs.rmSync(h2, { recursive: true, force: true }));
  makeDb(path.join(cursorGs(h2), 'state.vscdb'), {
    chats: ['c1'],
    padBytes: 100000,
    extraSql: "INSERT INTO cursorDiskKV VALUES ('bubbleId:c1:b2', zeroblob(50));",
  });
  const b2 = makeDb(path.join(cursorGs(h2), 'state.vscdb.backup'), {
    chats: ['c1'],
    padBytes: 100000,
    extraSql: "INSERT INTO cursorDiskKV VALUES ('bubbleId:c1:b2', zeroblob(500));",
  });
  makeOlder(b2, 3600);
  const r2 = inspectCursorBackup({ globalStorageDir: cursorGs(h2), running: noRunning, open: noOpen });
  assert.equal(r2.safe, false);
  assert.equal(r2.shorterBubbleKeys, 1);

  // 3. Unclear inline composerData (> 4096 B) only in backup
  const h3 = tempHome();
  t.after(() => fs.rmSync(h3, { recursive: true, force: true }));
  makeDb(path.join(cursorGs(h3), 'state.vscdb'), { chats: ['c1'], padBytes: 100000 });
  const b3 = makeDb(path.join(cursorGs(h3), 'state.vscdb.backup'), {
    chats: ['c1'],
    padBytes: 100000,
    extraSql: "INSERT INTO cursorDiskKV VALUES ('composerData:inline-old', zeroblob(8000));",
  });
  makeOlder(b3, 3600);
  const r3 = inspectCursorBackup({ globalStorageDir: cursorGs(h3), running: noRunning, open: noOpen });
  assert.equal(r3.safe, false);
  assert.equal(r3.missingComposerData, 1);

  // 4. Extra non-empty table only in backup
  const h4 = tempHome();
  t.after(() => fs.rmSync(h4, { recursive: true, force: true }));
  makeDb(path.join(cursorGs(h4), 'state.vscdb'), { chats: ['c1'], padBytes: 100000 });
  const b4 = makeDb(path.join(cursorGs(h4), 'state.vscdb.backup'), {
    chats: ['c1'],
    padBytes: 100000,
    extraSql: 'CREATE TABLE legacyChats (id TEXT); INSERT INTO legacyChats VALUES ("x");',
  });
  makeOlder(b4, 3600);
  const r4 = inspectCursorBackup({ globalStorageDir: cursorGs(h4), running: noRunning, open: noOpen });
  assert.equal(r4.safe, false);
  assert.match(r4.why, /extra|missing from live/i);
});

test('cursor backup: refuses symlinks/hard links, never offers .corrupted files, and ignores VS Code/Windsurf backups', (t) => {
  // 1. Hard link (same inode as live)
  const h1 = tempHome();
  t.after(() => fs.rmSync(h1, { recursive: true, force: true }));
  const live1 = makeDb(path.join(cursorGs(h1), 'state.vscdb'), { chats: ['c1'], padBytes: 100000 });
  fs.linkSync(live1, path.join(cursorGs(h1), 'state.vscdb.backup'));
  const r1 = inspectCursorBackup({ globalStorageDir: cursorGs(h1), running: noRunning, open: noOpen });
  assert.equal(r1.safe, false);
  assert.match(r1.why, /same file|multiple hard links/);

  // 2. Symlink
  const h2 = tempHome();
  t.after(() => fs.rmSync(h2, { recursive: true, force: true }));
  const live2 = makeDb(path.join(cursorGs(h2), 'state.vscdb'), { chats: ['c1'], padBytes: 100000 });
  fs.symlinkSync(live2, path.join(cursorGs(h2), 'state.vscdb.backup'));
  const r2 = inspectCursorBackup({ globalStorageDir: cursorGs(h2), running: noRunning, open: noOpen });
  assert.equal(r2.safe, false);
  assert.match(r2.why, /symlink/);

  // 3. .corrupted files and VS Code / Windsurf state.vscdb.backup are NEVER offered
  const h3 = tempHome();
  t.after(() => fs.rmSync(h3, { recursive: true, force: true }));
  const gs3 = cursorGs(h3);
  makeDb(path.join(gs3, 'state.vscdb'), { chats: ['c1'], padBytes: 100000 });
  const corr1 = makeDb(path.join(gs3, 'state.vscdb.corrupted'), { chats: ['c1'], padBytes: 200000 });
  const corr2 = makeDb(path.join(gs3, 'state.vscdb.corrupted.1735000000'), { chats: ['c1'], padBytes: 200000 });
  makeOlder(corr1, 7200);
  makeOlder(corr2, 7200);
  const vsGs = path.join(h3, appBase('Code'), 'User', 'globalStorage');
  makeDb(path.join(vsGs, 'state.vscdb'), { chats: ['c1'], padBytes: 100000 });
  const vsBak = makeDb(path.join(vsGs, 'state.vscdb.backup'), { chats: ['c1'], padBytes: 200000 });
  makeOlder(vsBak, 7200);

  const dry = JSON.parse(run(h3, ['reclaim', '--dry-run', '--json']).stdout);
  assert.equal(dry.some((x) => x.paths.some((p) => p.includes('.corrupted'))), false, 'never offers .corrupted files');
  assert.equal(dry.some((x) => x.paths.some((p) => p.includes('Code') && p.endsWith('state.vscdb.backup'))), false, 'never offers VS Code state.vscdb.backup');
});

test('cursor backup adversarial regressions: ItemTable chats, composerHeaders, short composerData, missing index, non-alnum table, newline key, empty live DB, Grok running, shm sidecar', (t) => {
  const mkPair = (liveOpts, bakOpts) => {
    const h = tempHome();
    t.after(() => fs.rmSync(h, { recursive: true, force: true }));
    const gs = cursorGs(h);
    makeDb(path.join(gs, 'state.vscdb'), liveOpts);
    const b = makeDb(path.join(gs, 'state.vscdb.backup'), bakOpts);
    makeOlder(b, 3600);
    return gs;
  };

  // 1. ItemTable legacy chat/prompt only in backup (even when live has empty ItemTable)
  const gs1 = mkPair(
    { chats: ['c1'], padBytes: 100000 },
    { chats: ['c1'], padBytes: 100000, extraSql: "INSERT INTO ItemTable VALUES ('workbench.panel.aichat.view.aichat.chatdata', zeroblob(500));" },
  );
  assert.equal(inspectCursorBackup({ globalStorageDir: gs1, running: noRunning, open: noOpen }).safe, false);

  // 2. composerHeaders-only chat in backup
  const gs2 = mkPair(
    { chats: ['c1'], padBytes: 100000 },
    { chats: ['c1'], padBytes: 100000, extraSql: "INSERT INTO composerHeaders VALUES ('hdr-only', '{}');" },
  );
  assert.equal(inspectCursorBackup({ globalStorageDir: gs2, running: noRunning, open: noOpen }).safe, false);

  // 3. Short inline composerData (<= 4096 B) only in backup
  const gs3 = mkPair(
    { chats: ['c1'], padBytes: 100000 },
    { chats: ['c1'], padBytes: 100000, extraSql: "INSERT INTO cursorDiskKV VALUES ('composerData:short-chat', zeroblob(800));" },
  );
  assert.equal(inspectCursorBackup({ globalStorageDir: gs3, running: noRunning, open: noOpen }).safe, false);

  // 4. Live has bubbles for c1 but lost composerData:c1 index row
  const gs4 = mkPair(
    { chats: ['c1'], padBytes: 100000, extraSql: "DELETE FROM cursorDiskKV WHERE key = 'composerData:c1';" },
    { chats: ['c1'], padBytes: 100000 },
  );
  assert.equal(inspectCursorBackup({ globalStorageDir: gs4, running: noRunning, open: noOpen }).safe, false);

  // 5. Non-alphanumeric table name in backup missing from live
  const gs5 = mkPair(
    { chats: ['c1'], padBytes: 100000 },
    { chats: ['c1'], padBytes: 100000, extraSql: 'CREATE TABLE "chat-history" (id TEXT); INSERT INTO "chat-history" VALUES ("1");' },
  );
  assert.equal(inspectCursorBackup({ globalStorageDir: gs5, running: noRunning, open: noOpen }).safe, false);

  // 6. Newline inside bubbleId / composerData key in backup
  const gs6 = mkPair(
    { chats: ['c1'], padBytes: 100000 },
    { chats: ['c1'], padBytes: 100000, extraSql: "INSERT INTO cursorDiskKV VALUES ('composerData:line1' || char(10) || 'line2', zeroblob(5000));" },
  );
  assert.equal(inspectCursorBackup({ globalStorageDir: gs6, running: noRunning, open: noOpen }).safe, false);

  // 7. 0-byte live state.vscdb
  const h7 = tempHome();
  t.after(() => fs.rmSync(h7, { recursive: true, force: true }));
  const gs7 = cursorGs(h7);
  fs.mkdirSync(gs7, { recursive: true });
  fs.writeFileSync(path.join(gs7, 'state.vscdb'), '');
  const b7 = makeDb(path.join(gs7, 'state.vscdb.backup'), { chats: [], padBytes: 100000 });
  makeOlder(b7, 3600);
  assert.equal(inspectCursorBackup({ globalStorageDir: gs7, running: noRunning, open: noOpen }).safe, false);

  // 8. Grok Build running or leftover -shm sidecar blocks cleanup
  const gs8 = mkPair({ chats: ['c1'], padBytes: 100000 }, { chats: ['c1'], padBytes: 100000 });
  assert.equal(inspectCursorBackup({ globalStorageDir: gs8, running: new Set(['grok']), open: noOpen }).safe, false);
  fs.writeFileSync(path.join(gs8, 'state.vscdb.backup-shm'), '');
  assert.equal(inspectCursorBackup({ globalStorageDir: gs8, running: noRunning, open: noOpen }).safe, false);
});
