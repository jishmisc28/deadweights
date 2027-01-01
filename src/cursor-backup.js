// Read-only safety verifier for Cursor's state.vscdb.backup.
//
// Cursor ONLY. Never touches or offers *.corrupted* files.
// Reads ONLY SQLite integrity_check, table names, row counts, explicit chat IDs
// (composerId / remoteAgentHeaders ID column), hex-encoded key names, and
// integer length(value). NEVER selects, prints, or stores chat titles or text.
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { sqliteBin } from './compact.js';
import { openFiles, privateBytes } from './platform.js';
import { allocBytes, home, isMac, isWin, lstat, uid } from './util.js';

const h = (...p) => path.join(home(), ...p);
export const cursorGlobalStorageDir = () => (
  isMac
    ? h('Library', 'Application Support', 'Cursor', 'User', 'globalStorage')
    : isWin
      ? path.join(process.env.APPDATA || h('AppData', 'Roaming'), 'Cursor', 'User', 'globalStorage')
      : path.join(process.env.XDG_CONFIG_HOME || h('.config'), 'Cursor', 'User', 'globalStorage')
);

const KNOWN_REMOTE_ID_COLS = new Set(['id', 'composerId', 'agentId', 'uuid']);
const ITEM_TABLE_CHAT_WHERE = [
  "lower(key) LIKE 'workbench.panel.aichat%'",
  "lower(key) LIKE 'composer.%'",
  "lower(key) LIKE 'aiservice.%'",
  "lower(key) LIKE 'notepad%'",
  "lower(key) LIKE '%chat%'",
].join(' OR ');

function fileUri(p, immutable = true) {
  let resolved = path.resolve(p).replaceAll('\\', '/');
  if (/^[A-Za-z]:\//.test(resolved)) resolved = `/${resolved}`;
  const encoded = resolved
    .replaceAll('%', '%25')
    .replaceAll('?', '%3F')
    .replaceAll('#', '%23');
  return `file:${encoded}?mode=ro${immutable ? '&immutable=1' : ''}`;
}

function query(db, sql, { immutable = true, timeoutMs = 4000 } = {}) {
  const r = spawnSync(sqliteBin(), ['-batch', '-noheader', '-bail', fileUri(db, immutable)], {
    input: `.timeout ${timeoutMs}\n${sql}\n`,
    encoding: 'utf8',
    maxBuffer: 128 * 1024 * 1024,
  });
  if (r.error) return { ok: false, err: r.error.message, out: '' };
  // Never fall back to r.stdout in error messages so partial query rows can never leak.
  if (r.status !== 0) return { ok: false, err: (r.stderr || 'sqlite3 query failed').trim(), out: '' };
  return { ok: true, out: r.stdout.trim() };
}

/** Any -wal, -shm, or -journal sidecar (including 0-byte or symlink) blocks cleanup. */
function findSidecar(dbPath) {
  for (const ext of ['-wal', '-shm', '-journal']) {
    if (lstat(`${dbPath}${ext}`)) return `${path.basename(dbPath)}${ext}`;
  }
  return null;
}

const decodeHex = (hex) => Buffer.from(hex, 'hex').toString('utf8');
const quoteIdent = (name) => `"${String(name).replaceAll('"', '""')}"`;

function readHexLenRows(dbPath, sql) {
  const r = query(dbPath, sql);
  if (!r.ok) return { ok: false, err: r.err, map: new Map() };
  const map = new Map();
  for (const line of r.out.split('\n')) {
    if (!line) continue;
    const sep = line.indexOf('|');
    if (sep <= 0) return { ok: false, err: 'unexpected sqlite3 row format', map: new Map() };
    const hexKey = line.slice(0, sep);
    if (!/^[0-9A-Fa-f]*$/.test(hexKey) || hexKey.length % 2 !== 0) {
      return { ok: false, err: 'invalid hex key from sqlite3', map: new Map() };
    }
    const len = Number(line.slice(sep + 1));
    if (!Number.isFinite(len) || len < 0) return { ok: false, err: 'invalid length from sqlite3', map: new Map() };
    map.set(decodeHex(hexKey), len);
  }
  return { ok: true, map };
}

function readDbSummary(dbPath) {
  const tRes = query(dbPath, "SELECT hex(CAST(name AS BLOB)) FROM sqlite_master WHERE type='table';");
  if (!tRes.ok) return { ok: false, err: tRes.err };
  const tables = new Set();
  for (const hex of tRes.out.split('\n')) {
    if (!hex) continue;
    tables.add(decodeHex(hex));
  }

  const tableCounts = new Map();
  let totalRows = 0;
  for (const t of tables) {
    const cRes = query(dbPath, `SELECT COUNT(*) FROM ${quoteIdent(t)};`);
    if (!cRes.ok) return { ok: false, err: cRes.err };
    const cnt = Number(cRes.out);
    if (!Number.isFinite(cnt) || cnt < 0) return { ok: false, err: `could not count rows in table ${t}` };
    tableCounts.set(t, cnt);
    totalRows += cnt;
  }

  const headerIds = new Set();
  if (tables.has('composerHeaders')) {
    const r = query(dbPath, 'SELECT hex(CAST(composerId AS BLOB)) FROM composerHeaders WHERE composerId IS NOT NULL;');
    if (!r.ok) return { ok: false, err: r.err };
    for (const hex of r.out.split('\n')) if (hex) headerIds.add(decodeHex(hex));
  }

  const remoteIds = new Set();
  let remoteUnsupported = false;
  if (tables.has('remoteAgentHeaders') && (tableCounts.get('remoteAgentHeaders') || 0) > 0) {
    const colInfo = query(dbPath, 'PRAGMA table_info(remoteAgentHeaders);');
    if (!colInfo.ok) return { ok: false, err: colInfo.err };
    const cols = colInfo.out.split('\n').map((l) => l.split('|')[1]).filter(Boolean);
    const idCol = cols.find((c) => KNOWN_REMOTE_ID_COLS.has(c));
    if (!idCol) {
      remoteUnsupported = true;
    } else {
      const r = query(dbPath, `SELECT hex(CAST(${quoteIdent(idCol)} AS BLOB)) FROM remoteAgentHeaders WHERE ${quoteIdent(idCol)} IS NOT NULL;`);
      if (!r.ok) return { ok: false, err: r.err };
      for (const hex of r.out.split('\n')) if (hex) remoteIds.add(decodeHex(hex));
    }
  }

  let itemChatKeyLen = new Map();
  if (tables.has('ItemTable')) {
    const r = readHexLenRows(
      dbPath,
      `SELECT hex(CAST(key AS BLOB)), length(CAST(value AS BLOB)) FROM ItemTable WHERE ${ITEM_TABLE_CHAT_WHERE};`,
    );
    if (!r.ok) return { ok: false, err: r.err };
    itemChatKeyLen = r.map;
  }

  const composerDataLen = new Map();
  const bubbleKeyLen = new Map();
  const bubbleChatIds = new Set();
  if (tables.has('cursorDiskKV')) {
    const r1 = readHexLenRows(
      dbPath,
      "SELECT hex(CAST(substr(key, 14) AS BLOB)), length(CAST(value AS BLOB)) FROM cursorDiskKV WHERE key >= 'composerData:' AND key < 'composerData;';",
    );
    if (!r1.ok) return { ok: false, err: r1.err };
    for (const [id, len] of r1.map) if (id) composerDataLen.set(id, len);

    const r2 = readHexLenRows(
      dbPath,
      "SELECT hex(CAST(key AS BLOB)), length(CAST(value AS BLOB)) FROM cursorDiskKV WHERE key >= 'bubbleId:' AND key < 'bubbleId;';",
    );
    if (!r2.ok) return { ok: false, err: r2.err };
    for (const [key, len] of r2.map) {
      bubbleKeyLen.set(key, len);
      const rest = key.slice(9);
      const idx = rest.indexOf(':');
      if (idx > 0) bubbleChatIds.add(rest.slice(0, idx));
    }
  }

  return {
    ok: true, tables, tableCounts, totalRows, headerIds, remoteIds, remoteUnsupported,
    itemChatKeyLen, composerDataLen, bubbleKeyLen, bubbleChatIds,
  };
}

function checkIdleGuards({ globalStorageDir, livePath, backupPath, running, uses, open }) {
  if (!running) return 'running programs could not be listed';
  if (running.has('cursor')) return 'Cursor is running';
  if (running.has('grok')) return 'Grok Build is running';
  if (uses(globalStorageDir) || uses(backupPath) || uses(livePath)) return 'a running program uses Cursor globalStorage';

  const openMap = open === undefined ? openFiles() : open;
  if (!openMap) return 'could not check open files';
  for (const p of [livePath, `${livePath}-wal`, `${livePath}-shm`, backupPath, `${backupPath}-wal`, `${backupPath}-shm`]) {
    const st = lstat(p);
    if (st && openMap.holder(p, st)) return `${path.basename(p)} is open in another program`;
  }

  const liveSidecar = findSidecar(livePath);
  if (liveSidecar) return `live state.vscdb has a leftover ${liveSidecar} file (open and quit Cursor cleanly first)`;
  const backupSidecar = findSidecar(backupPath);
  if (backupSidecar) return `state.vscdb.backup has a leftover ${backupSidecar} file`;
  return null;
}

/**
 * Inspects Cursor's state.vscdb.backup against the live state.vscdb.
 * Returns null if no Cursor state.vscdb.backup exists.
 * Fails closed (safe: false) on any ambiguity, running process, open handle,
 * leftover sidecar, empty/corrupt live DB, newer backup, or missing/truncated chat data.
 */
export function inspectCursorBackup({
  globalStorageDir = cursorGlobalStorageDir(),
  running = null,
  uses = () => false,
  open = undefined,
} = {}) {
  const backupPath = path.join(globalStorageDir, 'state.vscdb.backup');
  const livePath = path.join(globalStorageDir, 'state.vscdb');
  const bSt = lstat(backupPath);
  if (!bSt) return null;

  const base = {
    path: backupPath,
    livePath,
    logical: Number(bSt.size),
    allocated: allocBytes(bSt),
    newestMs: Number(bSt.mtimeMs),
    safe: false,
    why: '',
    backupChatsWithMessages: 0,
    onlyInBackupWithMessages: 0,
    missingBubbleKeys: 0,
    shorterBubbleKeys: 0,
    missingComposerData: 0,
    shorterInlineChats: 0,
    missingHeaders: 0,
    missingItemChatKeys: 0,
    missingRemote: 0,
  };

  if (!bSt.isFile() || bSt.isSymbolicLink()) {
    return { ...base, why: 'state.vscdb.backup is a symlink or not a regular file' };
  }
  if (uid() !== 0 && Number(bSt.uid) !== uid()) {
    return { ...base, why: 'state.vscdb.backup is owned by another user' };
  }
  if (Number(bSt.nlink) > 1) {
    return { ...base, why: 'state.vscdb.backup has multiple hard links' };
  }

  const privMap = privateBytes([{ path: backupPath, nlink: Number(bSt.nlink), alloc: base.allocated }]);
  const priv = privMap.get(backupPath);
  base.frees = priv != null ? priv : base.allocated;

  if (isWin) return { ...base, why: 'Windows is read-only for now' };
  const guardErr = checkIdleGuards({ globalStorageDir, livePath, backupPath, running, uses, open });
  if (guardErr) return { ...base, why: guardErr };

  const lSt = lstat(livePath);
  if (!lSt?.isFile() || lSt.isSymbolicLink()) {
    return { ...base, why: 'live state.vscdb is missing or not a regular file' };
  }
  if (Number(lSt.size) === 0) {
    return { ...base, why: 'live state.vscdb is empty (0 bytes)' };
  }
  if (lSt.dev === bSt.dev && lSt.ino === bSt.ino) {
    return { ...base, why: 'state.vscdb.backup and live state.vscdb are the same file (hard link)' };
  }
  if (Number(bSt.mtimeMs) > Number(lSt.mtimeMs)) {
    return { ...base, why: 'state.vscdb.backup is newer than live state.vscdb' };
  }

  const integ = query(livePath, 'PRAGMA integrity_check;');
  if (!integ.ok || integ.out !== 'ok') {
    return { ...base, why: 'live state.vscdb failed SQLite integrity_check' };
  }

  const backup = readDbSummary(backupPath);
  if (!backup.ok) return { ...base, why: `could not read state.vscdb.backup: ${backup.err}` };
  const live = readDbSummary(livePath);
  if (!live.ok) return { ...base, why: `could not read live state.vscdb: ${live.err}` };

  if (live.tables.size === 0 || live.totalRows === 0) {
    return { ...base, why: 'live state.vscdb has no data rows' };
  }
  if (backup.remoteUnsupported) {
    return { ...base, why: 'backup remoteAgentHeaders schema has no recognized ID column' };
  }

  // Re-check idle/sidecar/stamp AFTER SQLite queries so a writer starting mid-scan is caught.
  const lStAfter = lstat(livePath);
  const bStAfter = lstat(backupPath);
  if (!lStAfter || !bStAfter || lStAfter.ino !== lSt.ino || lStAfter.mtimeNs !== lSt.mtimeNs || bStAfter.ino !== bSt.ino || bStAfter.mtimeNs !== bSt.mtimeNs) {
    return { ...base, why: 'Cursor database changed while checking backup' };
  }
  const guardAfter = checkIdleGuards({ globalStorageDir, livePath, backupPath, running, uses, open });
  if (guardAfter) return { ...base, why: guardAfter };

  // Refuse if backup has any non-empty table missing from live, or an unknown table with fewer rows in live.
  const KNOWN_TABLES = new Set(['ItemTable', 'cursorDiskKV', 'composerHeaders', 'remoteAgentHeaders']);
  for (const [t, cnt] of backup.tableCounts) {
    if (cnt > 0 && !live.tables.has(t)) {
      return { ...base, why: `backup has table ${t} (${cnt} rows) missing from live state.vscdb` };
    }
    if (cnt > 0 && !KNOWN_TABLES.has(t) && (live.tableCounts.get(t) || 0) < cnt) {
      return { ...base, why: `backup has more rows in table ${t} (${cnt}) than live state.vscdb (${live.tableCounts.get(t) || 0})` };
    }
  }

  // 1. Every bubbleId:* message key in backup must exist in live with length >= backup length.
  const onlyMsgIds = new Set();
  let missingBubbleKeys = 0;
  let shorterBubbleKeys = 0;
  for (const [key, bLen] of backup.bubbleKeyLen) {
    const rest = key.slice(9);
    const idx = rest.indexOf(':');
    const cid = idx > 0 ? rest.slice(0, idx) : key;
    if (!live.bubbleKeyLen.has(key)) {
      missingBubbleKeys++;
      onlyMsgIds.add(cid);
    } else if (live.bubbleKeyLen.get(key) < bLen) {
      shorterBubbleKeys++;
      onlyMsgIds.add(cid);
    }
  }

  // 2. Every composerData:<cid> in backup (including short inline chats and chat index rows)
  //    must exist in live; and inline chats (no bubbleId in backup) must not be shorter in live.
  let missingComposerData = 0;
  let shorterInlineChats = 0;
  for (const [cid, bLen] of backup.composerDataLen) {
    const lLen = live.composerDataLen.get(cid);
    if (lLen == null) {
      missingComposerData++;
    } else if (!backup.bubbleChatIds.has(cid) && lLen < bLen) {
      shorterInlineChats++;
    }
  }

  // 3. Every composerHeaders ID in backup must exist in live (in headers, composerData, or bubbles).
  let missingHeaders = 0;
  for (const cid of backup.headerIds) {
    if (!live.headerIds.has(cid) && !live.composerDataLen.has(cid) && !live.bubbleChatIds.has(cid)) {
      missingHeaders++;
    }
  }

  // 4. Every legacy chat/prompt/composer/notepad key in backup's ItemTable must exist in live with length >= backup length.
  let missingItemChatKeys = 0;
  for (const [k, bLen] of backup.itemChatKeyLen) {
    const lLen = live.itemChatKeyLen.get(k);
    if (lLen == null || lLen < bLen) missingItemChatKeys++;
  }

  // 5. Every remoteAgentHeaders ID in backup must exist in live.
  let missingRemote = 0;
  for (const rid of backup.remoteIds) {
    if (!live.remoteIds.has(rid)) missingRemote++;
  }

  const out = {
    ...base,
    backupChatsWithMessages: backup.bubbleChatIds.size,
    onlyInBackupWithMessages: onlyMsgIds.size,
    missingBubbleKeys,
    shorterBubbleKeys,
    missingComposerData,
    shorterInlineChats,
    missingHeaders,
    missingItemChatKeys,
    missingRemote,
  };

  if (onlyMsgIds.size > 0 || missingBubbleKeys > 0 || shorterBubbleKeys > 0) {
    const parts = [];
    if (missingBubbleKeys > 0) parts.push(`${missingBubbleKeys} message row(s) missing from live state.vscdb`);
    if (shorterBubbleKeys > 0) parts.push(`${shorterBubbleKeys} message row(s) shorter in live state.vscdb`);
    return { ...out, safe: false, why: `backup holds chat data not in live state.vscdb (${parts.join(', ')})` };
  }
  if (missingComposerData > 0 || shorterInlineChats > 0) {
    return { ...out, safe: false, why: `${missingComposerData + shorterInlineChats} composerData entry(s) in backup are missing or shorter in live state.vscdb` };
  }
  if (missingHeaders > 0) {
    return { ...out, safe: false, why: `${missingHeaders} composerHeaders chat ID(s) exist only in the backup` };
  }
  if (missingItemChatKeys > 0) {
    return { ...out, safe: false, why: `${missingItemChatKeys} ItemTable chat/prompt key(s) in backup are missing or shorter in live state.vscdb` };
  }
  if (missingRemote > 0) {
    return { ...out, safe: false, why: `${missingRemote} remoteAgentHeaders entry(s) exist only in the backup` };
  }
  if (out.frees < 65536 && base.allocated >= 65536) {
    return { ...out, safe: false, why: 'state.vscdb.backup already shares its disk blocks with another file' };
  }

  return { ...out, safe: true, why: '' };
}
