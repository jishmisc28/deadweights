// Read-only detector for Cursor / Grok Build double storage.
//
// Reads ONLY chat identifiers (composerId / folder UUIDs), key names
// (composerData:*, bubbleId:*, agentKv:*), and SQLite integer length(value).
// NEVER reads, selects, prints, or stores chat titles or message text.
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { sqliteBin } from './compact.js';
import { openFiles, privateBytes } from './platform.js';
import { home, isMac, lstat } from './util.js';

const h = (...p) => path.join(home(), ...p);
const cursorGlobalDb = () => (
  isMac
    ? h('Library', 'Application Support', 'Cursor', 'User', 'globalStorage', 'state.vscdb')
    : path.join(process.env.XDG_CONFIG_HOME || h('.config'), 'Cursor', 'User', 'globalStorage', 'state.vscdb')
);
const grokSessionsDir = () => h('.grok', 'agent-host-daemon', 'sessions');

function fileUri(p, immutable = false) {
  const encoded = path.resolve(p)
    .replaceAll('%', '%25')
    .replaceAll('?', '%3F')
    .replaceAll('#', '%23');
  return `file:${encoded}?mode=ro${immutable ? '&immutable=1' : ''}`;
}

function query(db, sql, { immutable = false, timeoutMs = 4000 } = {}) {
  const r = spawnSync(sqliteBin(), ['-batch', '-noheader', '-bail', fileUri(db, immutable)], {
    input: `.timeout ${timeoutMs}\n${sql}\n`,
    encoding: 'utf8',
    maxBuffer: 128 * 1024 * 1024,
  });
  if (r.error) return { ok: false, err: r.error.message, out: '' };
  if (r.status !== 0) return { ok: false, err: (r.stderr || r.stdout || '').trim(), out: '' };
  return { ok: true, out: r.stdout.trim() };
}

/** Runs a read-only query. Never falls back to immutable=1 when a non-empty -wal file exists. */
function queryReadOnly(db, sql) {
  const wal = lstat(`${db}-wal`);
  const hasNonEmptyWal = !!(wal?.isFile() && Number(wal.size) > 0);
  if (!hasNonEmptyWal) {
    const imm = query(db, sql, { immutable: true });
    if (imm.ok) return imm;
  }
  const ro = query(db, sql, { immutable: false });
  if (ro.ok || hasNonEmptyWal) return ro;
  return query(db, sql, { immutable: true });
}

const allocWithWal = (p, st) => {
  let b = Number(st.blocks) * 512;
  const wal = lstat(`${p}-wal`);
  if (wal?.isFile()) b += Number(wal.blocks) * 512;
  return b;
};

function tablesOf(db) {
  const r = queryReadOnly(db, "SELECT name FROM sqlite_master WHERE type='table';");
  if (!r.ok) return { ok: false, err: r.err, tables: new Set() };
  return { ok: true, tables: new Set(r.out.split('\n').filter(Boolean)) };
}

/**
 * Checks whether Cursor's legacy state.vscdb and Grok Build's sessions/
 * hold duplicate copies of the same chat history.
 * Returns null if neither store exists, or a structured finding object.
 */
export function detectDoubleStorage({ cursorDbPath = cursorGlobalDb(), grokDir = grokSessionsDir(), measureKvBytes = true } = {}) {
  const cSt = lstat(cursorDbPath);
  const gSt = lstat(grokDir);
  if (!cSt?.isFile() || !gSt?.isDirectory()) return null;

  const cursorAlloc = allocWithWal(cursorDbPath, cSt);
  let sessionNames;
  try { sessionNames = fs.readdirSync(grokDir); } catch (e) {
    return { status: 'unverified', why: `could not read Grok Build sessions folder: ${e.message}` };
  }
  const grokFiles = [];
  for (const name of sessionNames) {
    const p = path.join(grokDir, name, 'session.sqlite');
    const st = lstat(p);
    if (st?.isFile()) {
      grokFiles.push({ id: name, path: p, alloc: allocWithWal(p, st), mainAlloc: Number(st.blocks) * 512, nlink: Number(st.nlink), st });
    }
  }
  if (!grokFiles.length) return null;

  const grokAlloc = grokFiles.reduce((n, f) => n + f.alloc, 0);

  // Check if APFS/btrfs clones share blocks across BOTH stores (not just a snapshot of one).
  const privMap = privateBytes([
    { path: cursorDbPath, nlink: Number(cSt.nlink), alloc: Number(cSt.blocks) * 512 },
    ...grokFiles.map((f) => ({ path: f.path, nlink: f.nlink, alloc: f.mainAlloc })),
  ]);
  const cursorPriv = privMap.get(cursorDbPath);
  const grokPriv = grokFiles.every((f) => privMap.get(f.path) != null)
    ? grokFiles.reduce((n, f) => n + privMap.get(f.path), 0)
    : null;
  const cursorShared = cursorPriv != null && cursorPriv < Number(cSt.blocks) * 512 * 0.9;
  const grokShared = grokPriv != null && grokPriv < grokFiles.reduce((n, f) => n + f.mainAlloc, 0) * 0.9;
  const sharedBlocks = cursorShared && grokShared;

  // Open-file check (best effort for reporting who holds them open).
  const open = openFiles();
  const cursorOpen = !!(open && open.holder(cursorDbPath, cSt));
  const grokOpenCount = open ? grokFiles.filter((f) => open.holder(f.path, f.st)).length : 0;

  // Verify expected Cursor schema before querying; never guess on changed formats.
  const cTabs = tablesOf(cursorDbPath);
  if (!cTabs.ok) {
    return { status: 'unverified', why: `could not read Cursor database schema: ${cTabs.err}`, cursorAlloc, grokAlloc };
  }
  if (!cTabs.tables.has('cursorDiskKV') && !cTabs.tables.has('composerHeaders')) {
    return { status: 'unverified', why: 'Cursor database schema changed (no cursorDiskKV or composerHeaders table)', cursorAlloc, grokAlloc };
  }

  // Extract chat identifiers ONLY (never titles or message bodies).
  const cursorIds = new Set();
  if (cTabs.tables.has('composerHeaders')) {
    const r = queryReadOnly(cursorDbPath, 'SELECT composerId FROM composerHeaders;');
    if (!r.ok) return { status: 'unverified', why: `could not read Cursor composerHeaders: ${r.err}`, cursorAlloc, grokAlloc };
    for (const id of r.out.split('\n')) if (id) cursorIds.add(id);
  }
  let cursorAgentKv = new Set();
  if (cTabs.tables.has('cursorDiskKV')) {
    const r1 = queryReadOnly(cursorDbPath, "SELECT substr(key, 14) FROM cursorDiskKV WHERE key >= 'composerData:' AND key < 'composerData;';");
    if (!r1.ok) return { status: 'unverified', why: `could not read Cursor composerData keys: ${r1.err}`, cursorAlloc, grokAlloc };
    for (const id of r1.out.split('\n')) if (id) cursorIds.add(id);

    const r2 = queryReadOnly(cursorDbPath, "SELECT DISTINCT substr(key, 10, instr(substr(key, 10), ':') - 1) FROM cursorDiskKV WHERE key >= 'bubbleId:' AND key < 'bubbleId;' AND instr(substr(key, 10), ':') > 1;");
    if (!r2.ok) return { status: 'unverified', why: `could not read Cursor bubbleId keys: ${r2.err}`, cursorAlloc, grokAlloc };
    for (const id of r2.out.split('\n')) if (id) cursorIds.add(id);

    if (measureKvBytes) {
      const r3 = queryReadOnly(cursorDbPath, "SELECT key FROM cursorDiskKV WHERE key >= 'agentKv:' AND key < 'agentKv;';");
      if (!r3.ok) return { status: 'unverified', why: `could not read Cursor agentKv keys: ${r3.err}`, cursorAlloc, grokAlloc };
      cursorAgentKv = new Set(r3.out.split('\n').filter(Boolean));
    }
  }

  let inBoth = 0;
  let onlyInNew = 0;
  let emptyInNew = 0;
  let unreadableNew = 0;
  let changedFormatNew = 0;
  let duplicateSessionBytes = 0;
  let onlyNewSessionBytes = 0;
  let duplicateKvKeys = 0;
  let duplicateKvBytes = 0;
  let totalGrokKvKeys = 0;

  const seenDupKv = new Set();
  for (const f of grokFiles) {
    const inOld = cursorIds.has(f.id);
    // Single sqlite3 invocation per session DB: check cursorDiskKV existence and count/measure keys.
    const sql = measureKvBytes
      ? "SELECT '__TABLE__' FROM sqlite_master WHERE type='table' AND name='cursorDiskKV';\nSELECT COUNT(*) FROM cursorDiskKV;\nSELECT key, length(CAST(value AS BLOB)) FROM cursorDiskKV WHERE key >= 'agentKv:' AND key < 'agentKv;';"
      : "SELECT '__TABLE__' FROM sqlite_master WHERE type='table' AND name='cursorDiskKV';\nSELECT COUNT(*) FROM cursorDiskKV;";
    const r = queryReadOnly(f.path, sql);
    if (!r.ok) {
      if (/no such table:\s*cursorDiskKV/i.test(r.err)) changedFormatNew++;
      else unreadableNew++;
      continue;
    }
    const lines = r.out.split('\n').filter(Boolean);
    if (lines[0] !== '__TABLE__') { changedFormatNew++; continue; }
    const totalRows = Number(lines[1]) || 0;
    const kvLines = measureKvBytes ? lines.slice(2) : [];

    if (measureKvBytes) {
      for (const line of kvLines) {
        totalGrokKvKeys++;
        const sep = line.lastIndexOf('|');
        const k = line.slice(0, sep);
        const len = Number(line.slice(sep + 1)) || 0;
        if (inOld && cursorAgentKv.has(k) && !seenDupKv.has(k)) {
          seenDupKv.add(k);
          duplicateKvKeys++;
          duplicateKvBytes += len;
        }
      }
    }

    if (totalRows === 0) {
      if (inOld) emptyInNew++;
      continue;
    }
    if (inOld) {
      inBoth++;
      duplicateSessionBytes += f.alloc;
    } else {
      onlyInNew++;
      onlyNewSessionBytes += f.alloc;
    }
  }

  if (changedFormatNew > 0 && inBoth === 0 && onlyInNew === 0 && emptyInNew === 0) {
    return { status: 'unverified', why: 'Grok Build session database format changed (no cursorDiskKV table)', cursorAlloc, grokAlloc };
  }
  if (unreadableNew === grokFiles.length) {
    return { status: 'unverified', why: 'could not read Grok Build session databases', cursorAlloc, grokAlloc };
  }

  const onlyInOld = Math.max(0, cursorIds.size - inBoth);
  // Cap reported duplicated bytes by the legacy store size so post-migration growth cannot overstate duplication.
  const cappedDuplicateBytes = Math.min(duplicateSessionBytes, cursorAlloc);
  let state = 'none';
  if (emptyInNew > 0 && inBoth === 0 && cursorIds.size > 0) state = 'unfinished';
  else if (inBoth > 0 && onlyInOld === 0 && emptyInNew === 0 && unreadableNew === 0 && changedFormatNew === 0) state = 'complete';
  else if (inBoth > 0) state = 'partial';

  return {
    status: 'verified',
    state,
    sharedBlocks,
    cursorAlloc,
    cursorPriv,
    grokAlloc,
    grokPriv,
    cursorOpen,
    grokOpenCount,
    totalOldChats: cursorIds.size,
    totalNewSessions: grokFiles.length,
    inBoth,
    onlyInOld,
    onlyInNew,
    emptyInNew,
    unreadableNew,
    changedFormatNew,
    duplicateSessionBytes: cappedDuplicateBytes,
    onlyNewSessionBytes,
    cursorAgentKvKeys: cursorAgentKv.size,
    totalGrokKvKeys,
    duplicateKvKeys,
    duplicateKvBytes,
  };
}
