// Read-only detector for Cursor / Grok Build double storage.
//
// Opens SQLite databases read-only and reads ONLY chat identifiers
// (composerId / folder UUIDs), key names (composerData:*, bubbleId:*,
// agentKv:*), row counts, isSubagent flags, and integer length(value).
// NEVER selects, prints, or stores chat titles or message text.
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { sqliteBin } from './compact.js';
import { openFiles, privateBytes } from './platform.js';
import { allocBytes, home, isMac, isWin, lstat } from './util.js';

/**
 * Threshold above which a composerData:<id> row with no bubbleId rows is
 * marked "unclear" instead of "empty". Measured on real Cursor databases:
 * empty draft JSON shells cluster in 1..3,500 bytes and drop to near zero
 * by 4,096 bytes, while chats with inline messages exceed 4,096 bytes.
 */
export const COMPOSER_DATA_UNCLEAR_BYTES = 4096;

const UUID_RE = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi;
const h = (...p) => path.join(home(), ...p);
const cursorGlobalDb = () => (
  isMac
    ? h('Library', 'Application Support', 'Cursor', 'User', 'globalStorage', 'state.vscdb')
    : isWin
      ? path.join(process.env.APPDATA || h('AppData', 'Roaming'), 'Cursor', 'User', 'globalStorage', 'state.vscdb')
      : path.join(process.env.XDG_CONFIG_HOME || h('.config'), 'Cursor', 'User', 'globalStorage', 'state.vscdb')
);
const grokSessionsDir = () => h('.grok', 'agent-host-daemon', 'sessions');
const cursorProjectsDir = () => h('.cursor', 'projects');

function fileUri(p, immutable = false) {
  let resolved = path.resolve(p).replaceAll('\\', '/');
  if (/^[A-Za-z]:\//.test(resolved)) resolved = `/${resolved}`;
  const encoded = resolved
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
  let b = allocBytes(st);
  const wal = lstat(`${p}-wal`);
  if (wal?.isFile()) b += allocBytes(wal);
  return b;
};

function tablesOf(db) {
  const r = queryReadOnly(db, "SELECT name FROM sqlite_master WHERE type='table';");
  if (!r.ok) return { ok: false, err: r.err, tables: new Set() };
  return { ok: true, tables: new Set(r.out.split('\n').filter(Boolean)) };
}

/** Collects UUIDs appearing in ~/.cursor/projects/<proj>/agent-transcripts filenames only (never opens files). */
function transcriptNameIds(projectsRoot) {
  const ids = new Set();
  let projects;
  try { projects = fs.readdirSync(projectsRoot); } catch { return ids; }
  const walkNames = (dir, depth) => {
    if (depth > 3) return;
    let ents;
    try { ents = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const e of ents) {
      const m = e.name.match(UUID_RE);
      if (m) for (const id of m) ids.add(id.toLowerCase());
      if (e.isDirectory() && !e.isSymbolicLink()) walkNames(path.join(dir, e.name), depth + 1);
    }
  };
  for (const proj of projects) {
    const tr = path.join(projectsRoot, proj, 'agent-transcripts');
    if (lstat(tr)?.isDirectory()) walkNames(tr, 0);
  }
  return ids;
}

function emptyGroup() {
  return { withMessages: 0, unclear: 0, empty: 0, subagents: 0, subagentsWithMessages: 0, subagentsUnclear: 0, subagentsEmpty: 0, total: 0 };
}

function addToGroup(g, kind, isSub) {
  g.total++;
  if (kind === 'withMessages') {
    g.withMessages++;
    if (isSub) { g.subagents++; g.subagentsWithMessages++; }
  } else if (kind === 'unclear') {
    g.unclear++;
    if (isSub) { g.subagents++; g.subagentsUnclear++; }
  } else {
    g.empty++;
    if (isSub) { g.subagents++; g.subagentsEmpty++; }
  }
}

/**
 * Checks whether Cursor's legacy state.vscdb and Grok Build's sessions/
 * hold duplicate copies of the same chat history.
 * Returns null if neither store exists, or a structured finding object.
 */
export function detectDoubleStorage({
  cursorDbPath = cursorGlobalDb(),
  grokDir = grokSessionsDir(),
  projectsDir = cursorProjectsDir(),
  measureKvBytes = true,
} = {}) {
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
      grokFiles.push({ id: name, path: p, alloc: allocWithWal(p, st), mainAlloc: allocBytes(st), nlink: Number(st.nlink), st });
    }
  }
  if (!grokFiles.length) return null;

  const grokAlloc = grokFiles.reduce((n, f) => n + f.alloc, 0);

  // Check if APFS/btrfs clones share blocks across BOTH stores (not just a snapshot of one).
  const privMap = privateBytes([
    { path: cursorDbPath, nlink: Number(cSt.nlink), alloc: allocBytes(cSt) },
    ...grokFiles.map((f) => ({ path: f.path, nlink: f.nlink, alloc: f.mainAlloc })),
  ]);
  const cursorPriv = privMap.get(cursorDbPath);
  const grokPriv = grokFiles.every((f) => privMap.get(f.path) != null)
    ? grokFiles.reduce((n, f) => n + privMap.get(f.path), 0)
    : null;
  const cursorShared = cursorPriv != null && cursorPriv < allocBytes(cSt) * 0.9;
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

  // Extract chat identifiers, row counts, byte lengths, and isSubagent flags ONLY.
  const cursorIds = new Set();
  const subagentIds = new Set();
  const composerDataLen = new Map();
  const oldBubbleCounts = new Map();
  const cursorAgentKvLen = new Map();

  if (cTabs.tables.has('composerHeaders')) {
    const colInfo = queryReadOnly(cursorDbPath, 'PRAGMA table_info(composerHeaders);');
    const hasSubCol = colInfo.ok && colInfo.out.split('\n').some((l) => l.split('|')[1] === 'isSubagent');
    const r = queryReadOnly(
      cursorDbPath,
      hasSubCol
        ? 'SELECT composerId, COALESCE(isSubagent, 0) FROM composerHeaders;'
        : 'SELECT composerId, 0 FROM composerHeaders;',
    );
    if (!r.ok) return { status: 'unverified', why: `could not read Cursor composerHeaders: ${r.err}`, cursorAlloc, grokAlloc };
    for (const line of r.out.split('\n')) {
      if (!line) continue;
      const sep = line.lastIndexOf('|');
      const id = sep > 0 ? line.slice(0, sep) : line;
      const isSub = sep > 0 && Number(line.slice(sep + 1)) === 1;
      if (id) {
        cursorIds.add(id);
        if (isSub) subagentIds.add(id);
      }
    }
  }

  if (cTabs.tables.has('cursorDiskKV')) {
    const r1 = queryReadOnly(
      cursorDbPath,
      "SELECT substr(key, 14), length(CAST(value AS BLOB)) FROM cursorDiskKV WHERE key >= 'composerData:' AND key < 'composerData;';",
    );
    if (!r1.ok) return { status: 'unverified', why: `could not read Cursor composerData keys: ${r1.err}`, cursorAlloc, grokAlloc };
    for (const line of r1.out.split('\n')) {
      if (!line) continue;
      const sep = line.lastIndexOf('|');
      const id = sep > 0 ? line.slice(0, sep) : line;
      const len = sep > 0 ? (Number(line.slice(sep + 1)) || 0) : 0;
      if (id) {
        cursorIds.add(id);
        composerDataLen.set(id, len);
      }
    }

    const r2 = queryReadOnly(
      cursorDbPath,
      "SELECT substr(key, 10, instr(substr(key, 10), ':') - 1) AS cid, COUNT(*) FROM cursorDiskKV WHERE key >= 'bubbleId:' AND key < 'bubbleId;' AND instr(substr(key, 10), ':') > 1 GROUP BY cid;",
    );
    if (!r2.ok) return { status: 'unverified', why: `could not read Cursor bubbleId keys: ${r2.err}`, cursorAlloc, grokAlloc };
    for (const line of r2.out.split('\n')) {
      if (!line) continue;
      const sep = line.lastIndexOf('|');
      const id = sep > 0 ? line.slice(0, sep) : '';
      const cnt = sep > 0 ? (Number(line.slice(sep + 1)) || 0) : 0;
      if (id && cnt > 0) {
        cursorIds.add(id);
        oldBubbleCounts.set(id, cnt);
      }
    }

    if (measureKvBytes) {
      const r3 = queryReadOnly(
        cursorDbPath,
        "SELECT key, length(CAST(value AS BLOB)) FROM cursorDiskKV WHERE key >= 'agentKv:' AND key < 'agentKv;';",
      );
      if (!r3.ok) return { status: 'unverified', why: `could not read Cursor agentKv keys: ${r3.err}`, cursorAlloc, grokAlloc };
      for (const line of r3.out.split('\n')) {
        if (!line) continue;
        const sep = line.lastIndexOf('|');
        if (sep <= 0) continue;
        cursorAgentKvLen.set(line.slice(0, sep), Number(line.slice(sep + 1)) || 0);
      }
    }
  }

  const transcriptIds = transcriptNameIds(projectsDir);

  const classifyId = (id) => {
    if ((oldBubbleCounts.get(id) || 0) > 0) return 'withMessages';
    if ((composerDataLen.get(id) || 0) > COMPOSER_DATA_UNCLEAR_BYTES || transcriptIds.has(id.toLowerCase())) return 'unclear';
    return 'empty';
  };

  const newNonEmptyIds = new Set();
  const newBubbleCounts = new Map();
  const unreadableIds = new Set();
  let onlyInNew = 0;
  let emptyInNew = 0;
  let unreadableNew = 0;
  let changedFormatNew = 0;
  let duplicateSessionBytes = 0;
  let onlyNewSessionBytes = 0;
  let duplicateKvKeys = 0;
  let duplicateKvBytes = 0;
  let mismatchedKvKeys = 0;
  let totalGrokKvKeys = 0;
  let totalNewBubbleRows = 0;

  const seenDupKv = new Set();
  for (const f of grokFiles) {
    const inOld = cursorIds.has(f.id);
    const sql = measureKvBytes
      ? "SELECT '__TABLE__' FROM sqlite_master WHERE type='table' AND name='cursorDiskKV';\nSELECT COUNT(*) FROM cursorDiskKV;\nSELECT COUNT(*) FROM cursorDiskKV WHERE key >= 'bubbleId:' AND key < 'bubbleId;';\nSELECT key, length(CAST(value AS BLOB)) FROM cursorDiskKV WHERE key >= 'agentKv:' AND key < 'agentKv;';"
      : "SELECT '__TABLE__' FROM sqlite_master WHERE type='table' AND name='cursorDiskKV';\nSELECT COUNT(*) FROM cursorDiskKV;\nSELECT COUNT(*) FROM cursorDiskKV WHERE key >= 'bubbleId:' AND key < 'bubbleId;';";
    const r = queryReadOnly(f.path, sql);
    if (!r.ok) {
      if (/no such table:\s*cursorDiskKV/i.test(r.err)) changedFormatNew++;
      else unreadableNew++;
      unreadableIds.add(f.id);
      continue;
    }
    const lines = r.out.split('\n').filter(Boolean);
    if (lines[0] !== '__TABLE__') {
      changedFormatNew++;
      unreadableIds.add(f.id);
      continue;
    }
    const totalRows = Number(lines[1]) || 0;
    const newBubbles = Number(lines[2]) || 0;
    totalNewBubbleRows += newBubbles;
    const kvLines = measureKvBytes ? lines.slice(3) : [];

    if (measureKvBytes) {
      for (const line of kvLines) {
        totalGrokKvKeys++;
        const sep = line.lastIndexOf('|');
        const k = line.slice(0, sep);
        const newLen = Number(line.slice(sep + 1)) || 0;
        if (inOld && cursorAgentKvLen.has(k) && !seenDupKv.has(k)) {
          seenDupKv.add(k);
          const oldLen = cursorAgentKvLen.get(k);
          if (oldLen === newLen) {
            duplicateKvKeys++;
            duplicateKvBytes += newLen;
          } else {
            mismatchedKvKeys++;
          }
        }
      }
    }

    if (totalRows === 0) {
      if (inOld) emptyInNew++;
      continue;
    }
    if (inOld) {
      newNonEmptyIds.add(f.id);
      newBubbleCounts.set(f.id, newBubbles);
      duplicateSessionBytes += f.alloc;
    } else {
      onlyInNew++;
      onlyNewSessionBytes += f.alloc;
    }
  }

  if (changedFormatNew > 0 && newNonEmptyIds.size === 0 && onlyInNew === 0 && emptyInNew === 0) {
    return { status: 'unverified', why: 'Grok Build session database format changed (no cursorDiskKV table)', cursorAlloc, grokAlloc };
  }
  if (unreadableNew === grokFiles.length) {
    return { status: 'unverified', why: 'could not read Grok Build session databases', cursorAlloc, grokAlloc };
  }

  const oldChats = emptyGroup();
  const inBoth = emptyGroup();
  const onlyInOld = emptyGroup();
  const unverifiedInNew = emptyGroup();
  const bubbleCompare = { match: 0, fewerInNew: 0, moreInNew: 0, cannotCompare: 0, newStoreUsesBubbleId: totalNewBubbleRows > 0 };

  for (const id of cursorIds) {
    const kind = classifyId(id);
    const isSub = subagentIds.has(id);
    addToGroup(oldChats, kind, isSub);

    if (newNonEmptyIds.has(id)) {
      addToGroup(inBoth, kind, isSub);
      const ob = oldBubbleCounts.get(id) || 0;
      const nb = newBubbleCounts.get(id) || 0;
      if (!bubbleCompare.newStoreUsesBubbleId || (ob === 0 && nb === 0)) {
        bubbleCompare.cannotCompare++;
      } else if (nb === ob) {
        bubbleCompare.match++;
      } else if (nb < ob) {
        bubbleCompare.fewerInNew++;
      } else {
        bubbleCompare.moreInNew++;
      }
    } else if (unreadableIds.has(id)) {
      // Unreadable or changed-format session DBs are never counted as "exist only in old".
      addToGroup(unverifiedInNew, kind, isSub);
    } else {
      addToGroup(onlyInOld, kind, isSub);
    }
  }

  const cappedDuplicateBytes = Math.min(duplicateSessionBytes, cursorAlloc);
  let state = 'none';
  if (emptyInNew > 0 && inBoth.total === 0 && (oldChats.withMessages + oldChats.unclear) > 0) state = 'unfinished';
  else if (
    inBoth.total > 0
    && onlyInOld.withMessages === 0
    && onlyInOld.unclear === 0
    && emptyInNew === 0
    && unreadableNew === 0
    && changedFormatNew === 0
    && bubbleCompare.fewerInNew === 0
  ) state = 'complete';
  else if (inBoth.total > 0) state = 'partial';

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
    composerDataUnclearBytes: COMPOSER_DATA_UNCLEAR_BYTES,
    oldChats,
    inBoth,
    onlyInOld,
    unverifiedInNew,
    bubbleCompare,
    totalNewSessions: grokFiles.length,
    onlyInNew,
    emptyInNew,
    unreadableNew,
    changedFormatNew,
    duplicateSessionBytes: cappedDuplicateBytes,
    onlyNewSessionBytes,
    cursorAgentKvKeys: cursorAgentKvLen.size,
    totalGrokKvKeys,
    duplicateKvKeys,
    duplicateKvBytes,
    mismatchedKvKeys,
  };
}
